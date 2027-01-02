// The private pay link an app asks for by order id (`payLink` on a message of
// `ctx.messaging` and on `conversations.create_message`). The store decides
// whether there is one to send and makes it while the message leaves, as its
// own payment request does (./payment-request.ts): the app is told what became
// of the message, never the link, because whoever holds one sees the order.
import type { Database } from "@scalius/database/client";
import { customers, orders } from "@scalius/database/schema";
import { eq, sql } from "drizzle-orm";
import { orderPhoneDoubted } from "@scalius/core/modules/customers";
import { buyerLanguage, buyerStorefrontLink } from "@scalius/core/modules/notifications";
import { orderConversationSql } from "@scalius/core/modules/order-kernel";
import { issuePayLink, payLinksOf } from "@scalius/core/modules/orders";
import { getUnpayableOrderReason } from "@scalius/core/modules/payments";
import { orderDueMinor } from "@scalius/shared/order-due";
import { readPhoneNumber } from "@scalius/core/utils/store-country";
import { compactPhone } from "@scalius/shared/phone-input";
import { getCredentialEncryptionKey } from "../utils/encryption-key";
import type { PluginMessageRefusal } from "@scalius/shared/plugins/messaging";

/**
 * Whom the message reaches: the address it goes to, and the chat it goes into.
 * Never a customer: a record holds whatever contact somebody typed on it, and
 * the orders of whoever that contact really is are filed under it.
 */
export interface PayLinkReader {
  email?: string | null;
  /** The number an SMS goes to, or the one that writes on WhatsApp. */
  phone?: string | null;
  /** The chat thread: whoever writes there without a number is known by it alone. */
  conversationId?: string | null;
}

const E164 = /^\+[1-9]\d{6,14}$/;
/** A phone number as the senders take it (E.164), or null; one without its country code is read in the main market's only one. */
export async function phoneNumberOf(db: Database, raw: string | null | undefined): Promise<string | null> {
  const compact = typeof raw === "string" ? compactPhone(raw) : "";
  return E164.test(compact) ? compact : compact ? readPhoneNumber(db, compact) : null;
}
const mailbox = (email: string | null | undefined) => email?.trim().toLowerCase() || null;

type Refused = { refused: Extract<PluginMessageRefusal, "not_their_order" | "nothing_to_pay" | "not_payable" | "links_off"> };

/** What the link is made with: a request has it, and so has background work. */
interface PayLinkWork { db: Database; env: Env; ctx: ExecutionContext }

/** The order, when the reader may be sent a link to pay it now; else why not. Writes nothing. */
export async function readPayableOrder(work: PayLinkWork, orderId: string, reader: PayLinkReader): Promise<{ order: { presence: string | null } } | Refused> {
  const { db } = work;
  const order = await db.select({
    status: orders.status,
    paymentStatus: orders.paymentStatus,
    totalAmountMinor: orders.totalAmountMinor,
    paidAmountMinor: orders.paidAmountMinor,
    balanceDueMinor: orders.balanceDueMinor,
    deletedAt: orders.deletedAt,
    presence: orders.presence,
    email: orders.customerEmail,
    // A number that may be somebody else's shows nobody the order (`orderPhoneIs`).
    phone: sql<string | null>`CASE WHEN ${orderPhoneDoubted()} THEN NULL ELSE ${orders.customerPhone} END`,
    // What the account that owns it proved: one it only typed is a stranger's.
    provenEmail: sql<string | null>`CASE WHEN ${customers.emailVerifiedAt} IS NOT NULL THEN ${customers.email} END`,
    provenPhone: sql<string | null>`CASE WHEN ${customers.phoneVerifiedAt} IS NOT NULL THEN ${customers.phone} END`,
    conversationId: orderConversationSql(),
  }).from(orders).leftJoin(customers, eq(customers.id, orders.accountOwnerCustomerId)).where(eq(orders.id, orderId)).get();
  const email = mailbox(reader.email);
  const phone = await phoneNumberOf(db, reader.phone);
  const theirs = order && (Boolean(email && (email === mailbox(order.email) || email === mailbox(order.provenEmail)))
    || Boolean(phone && (phone === await phoneNumberOf(db, order.phone) || phone === order.provenPhone))
    || Boolean(reader.conversationId && reader.conversationId === order.conversationId));
  // An order nobody has, and one in the trash, is nobody's.
  if (!order || !theirs || order.deletedAt) return { refused: "not_their_order" };
  if (orderDueMinor(order) <= 0 || getUnpayableOrderReason(order)) return { refused: "nothing_to_pay" };
  // What the page behind the link answers: a held card, a checkout that ran out, no method that can take it.
  const { orderTakesOnlinePayment } = await import("../routes/payment/payment-session-create");
  if (!await orderTakesOnlinePayment(work, orderId)) return { refused: "not_payable" };
  return (await payLinksOf(db, orderId)).off ? { refused: "links_off" } : { order: { presence: order.presence } };
}

/** The link for the message that is leaving now, or why there is none; `messageId` names that message, and every try of it carries the same link. */
export async function makeMessagePayLink(work: PayLinkWork, orderId: string, reader: PayLinkReader, messageId: string | undefined): Promise<{ url: string } | Refused> {
  const storefrontUrl = work.env.STOREFRONT_URL;
  const found = await readPayableOrder(work, orderId, reader);
  if ("refused" in found) return found;
  // Without a Store URL no link opens anything.
  if (!buyerStorefrontLink(storefrontUrl, found.order.presence, "/")) return { refused: "not_payable" };
  const secret = getCredentialEncryptionKey(work.env as unknown as Record<string, unknown>);
  const link = await issuePayLink(work.db, { orderId, for: "message", ...(messageId && secret ? { message: { id: messageId, secret } } : {}) });
  return link ? { url: buyerStorefrontLink(storefrontUrl, found.order.presence, link.path)! } : { refused: "links_off" };
}

/** What a thread keeps where the link stood: staff see that one was sent, and nobody who reads the thread can open it. */
const PAY_LINK_SHOWN = { en: "[payment link]", bn: "[পেমেন্ট লিংক]" } as const;
export const payLinkShown = (locale: string | null | undefined): string => PAY_LINK_SHOWN[buyerLanguage(locale ?? null) === "bn" ? "bn" : "en"];
/** The same, in the language of the order it pays. */
export const payLinkShownFor = async (db: Database, orderId: string): Promise<string> =>
  payLinkShown((await db.select({ presence: orders.presence }).from(orders).where(eq(orders.id, orderId)).get())?.presence);
/** A thread's words as they leave: the link where it was kept out. */
export const withPayLinkShown = (body: string, url: string): string =>
  Object.values(PAY_LINK_SHOWN).reduce((words, shown) => words.replaceAll(shown, url), body);
