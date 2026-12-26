// The private pay link an app asks for by order id (`payLink` on a message of
// `ctx.messaging` and on `conversations.create_message`). The store decides
// whether there is one to send and makes it while the message leaves, as its
// own payment request does (./payment-request.ts): the app is told what became
// of the message, never the link, because whoever holds one sees the order.
import type { Database } from "@scalius/database/client";
import { orders } from "@scalius/database/schema";
import { eq } from "drizzle-orm";
import { buyerLanguage, buyerStorefrontLink } from "@scalius/core/modules/notifications";
import { issuePayLink, payLinksOf } from "@scalius/core/modules/orders";
import { checkoutHoldExpiredSql, getUnpayableOrderReason, isOnlinePaymentMethod, paymentHeldSql } from "@scalius/core/modules/payments";
import { paymentMethodsDocument } from "@scalius/core/modules/settings";
import { orderDueMinor } from "@scalius/shared/order-due";
import { compactPhone } from "@scalius/shared/phone-input";
import type { PluginMessageRefusal } from "@scalius/shared/plugins/messaging";

/** Whom the message reaches, as far as the store knows them. */
export interface PayLinkReader {
  /** The order the message itself is for: its own contact is that order's buyer. */
  orderId?: string;
  /** The account they are, whose own orders they may pay. */
  accountId?: string | null;
  email?: string | null;
  phone?: string | null;
  /** The customer a chat thread without a phone is filed under. */
  chatCustomerId?: string | null;
}

type Refused = { refused: Extract<PluginMessageRefusal, "not_their_order" | "nothing_to_pay" | "not_payable" | "links_off"> };

/** The order, when the reader may be sent a link to pay it now; else why not. Writes nothing. */
export async function readPayableOrder(db: Database, orderId: string, reader: PayLinkReader): Promise<{ order: { presence: string | null } } | Refused> {
  const order = await db.select({
    status: orders.status,
    paymentStatus: orders.paymentStatus,
    totalAmountMinor: orders.totalAmountMinor,
    paidAmountMinor: orders.paidAmountMinor,
    balanceDueMinor: orders.balanceDueMinor,
    paymentMethod: orders.paymentMethod,
    deletedAt: orders.deletedAt,
    presence: orders.presence,
    customerId: orders.customerId,
    accountId: orders.accountOwnerCustomerId,
    email: orders.customerEmail,
    phone: orders.customerPhone,
    held: paymentHeldSql(orderId),
    expired: checkoutHoldExpiredSql(),
  }).from(orders).where(eq(orders.id, orderId)).get();
  const theirs = order && (reader.orderId === orderId
    || Boolean(reader.accountId && reader.accountId === order.accountId)
    || Boolean(reader.email && order.email && reader.email.trim().toLowerCase() === order.email.trim().toLowerCase())
    || Boolean(reader.phone && order.phone && compactPhone(reader.phone) === compactPhone(order.phone))
    || Boolean(reader.chatCustomerId && reader.chatCustomerId === order.customerId));
  // An order nobody has, and one in the trash, is nobody's.
  if (!order || !theirs || order.deletedAt) return { refused: "not_their_order" };
  if (orderDueMinor(order) <= 0 || getUnpayableOrderReason(order)) return { refused: "nothing_to_pay" };
  if (order.held || Number(order.expired) === 1) return { refused: "not_payable" };
  const online = isOnlinePaymentMethod(order.paymentMethod)
    || ((await paymentMethodsDocument.read(db)).enabledMethods ?? []).some((method) => isOnlinePaymentMethod(method));
  if (!online) return { refused: "not_payable" };
  return (await payLinksOf(db, orderId)).off ? { refused: "links_off" } : { order: { presence: order.presence } };
}

/** A fresh link for the message that is leaving now, or why there is none. */
export async function makeMessagePayLink(db: Database, storefrontUrl: string | undefined, orderId: string, reader: PayLinkReader): Promise<{ url: string } | Refused> {
  const found = await readPayableOrder(db, orderId, reader);
  if ("refused" in found) return found;
  // Without a Store URL no link opens anything.
  if (!buyerStorefrontLink(storefrontUrl, found.order.presence, "/")) return { refused: "not_payable" };
  const link = await issuePayLink(db, { orderId, for: "message" });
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
