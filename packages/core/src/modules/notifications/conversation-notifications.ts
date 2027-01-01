import { recordStaffAlert } from "./staff-alerts";
// Thread notifications at send time (Wave A §10). The outbox row carries only
// the thread id and the message seq; this reads the line and resolves the
// recipients now:
//   conversation_reply (staff → buyer): the order's own contact for every
//     thread about an order (order, warranty claim and review threads),
//     verified account contacts for store threads. The merchant's
//     `conversation_reply` template, never the message text (a staff line
//     can hold a sign-in, which stays behind the buyer's own read, as a
//     delivery message does): a link to where the buyer reads it. While the
//     buyer has not read the thread, a burst of replies is one email per
//     15-minute window and one SMS (off by default) per hour, per recipient:
//     the delivery is keyed by thread, the buyer's read position and the
//     window (`replyReceiptKey`), so the unique receipt key lets one send
//     through even when two replies are sent at once.
//   conversation_message (buyer → staff): push ("New message about #1234", no
//     text) and, when enabled, the staff email recipients.
//   A chat-channel thread (0202) replies on its channel only: the line's
//     outbound row (`pending`, committed with the post) is sent as text, with
//     its photo when it has one (a signed address made as it leaves), through the thread's messaging app provider, keyed by the message id,
//     and moves to `sent` or `failed`; never email or SMS.
// Reads the conversation tables directly (no conversations-domain import):
// notifications sits below conversations in the domain graph.

import type { Database } from "@scalius/database/client";
import {
  conversationAttachments,
  conversationChannelContacts,
  conversationChannelMessages,
  conversationMessages,
  conversations,
  customers,
  notificationDeliveryReceipts,
  notificationOutbox,
  orders,
} from "@scalius/database/schema";
import { escapeHtml } from "@scalius/shared/html-escape";
import { conversationProductSnapshots, conversationStatusMove, REPLY_FAILURE_CODES, type ReplyFailureCode } from "@scalius/shared/conversation";
import { formatOrderNumber, orderNumberTextIn } from "@scalius/shared/order-utils";
import { readerFormat } from "@scalius/shared/reader-format";
import { isReady } from "@scalius/shared/readiness";
import { and, eq, gt, inArray, notExists, sql, type SQL } from "drizzle-orm";
import { alias } from "drizzle-orm/sqlite-core";
import { sendEmail, type EmailRuntimeContext } from "../../integrations/email";
import { mayHaveGone, resolveAppProvider, sendFailureOf, type AppProviders } from "../../integrations/provider-port";
import { MESSAGING_PHOTO_TYPE, type MessageSent, type MessagingChannel, type MessagingPhoto } from "@scalius/shared/plugins/providers";
import { notificationsDocument } from "./documents";
import { getAdminNotificationChannels, getNotificationChannels } from "./channel-settings";
import { MESSAGE_COPY, type MessageLanguage } from "./message-copy";
import { emailButtonHtml, renderEmailTemplate, renderMessageEmail, renderSmsTemplate, storeHeaderHtml, unlinked, type EmailStore, type NotificationVariableValues } from "./notification-templates";
import { getNotificationTemplates } from "./notification-templates.service";
import {
  NOTIFICATION_TURNED_OFF,
  buildDispatchResult,
  compactProviderLogDetail,
  dispatchWithReceipt,
  maskEmail,
  maskPhone,
  notReadyDelivery,
  smsNotReadyReason,
  pausedDelivery,
  recordSkippedDelivery,
  resolveDashboardLink,
  sendAdminPush,
  type DeliveryReceiptSubject,
  type OrderNotificationChannelOutcome,
  type OrderNotificationDispatchResult,
} from "./notifications.service";
import { createProviderClientReference, hashNotificationRecipient } from "./order-notification-delivery-receipts";
import { buyerMessageScope, buyerStorefrontLink, readStoreIdentity } from "./store-messages";

/** An unread burst of replies is one SMS per hour (§15 q8). */
export const CONVERSATION_SMS_COALESCE_SECONDS = 60 * 60;
/** A burst of staff replies the buyer has not read is one email per 15-minute window. */
const CONVERSATION_EMAIL_COALESCE_SECONDS = 15 * 60;

export interface ConversationNotificationClaim {
  outboxId: string;
  conversationId: string;
  notificationType: "conversation_reply" | "conversation_message";
  seq: number;
  /** The order whose private pay link the reply takes as it leaves (`conversations.create_message`). */
  payLink?: string;
}

export interface ConversationNotificationOptions {
  encryptionKey?: string;
  env: Env;
  /** The app providers a saved SMS or email choice may name. */
  appProviders?: AppProviders;
  /** The reply's words with a fresh pay link of `orderId`, made now, and what to note once they left; null when there is none to send any more. */
  withPayLink?: (input: { orderId: string; words: string; channel: string; address: string; conversationId: string }) => Promise<{ words: string; left: () => Promise<void> } | null>;
  /** The outbox row's last try: a chat reply that can't go now never will. */
  lastAttempt?: boolean;
  /** A short-lived address of a photo in a chat reply; null when the store has no https address of its own. */
  photoAddress?: (attachmentId: string) => Promise<Pick<MessagingPhoto, "url" | "expiresAt"> | null>;
}

export type ConversationNotificationResult =
  | { kind: "dispatched"; result: OrderNotificationDispatchResult }
  | { kind: "nothing_to_send"; reason: string };

interface ThreadFacts {
  id: string;
  messageId: string;
  channel: string | null;
  subjectType: string;
  orderId: string | null;
  customerId: string | null;
  /** The last line the buyer read (`conversations.customer_read_seq`): reading or answering moves it. */
  customerReadSeq: number;
  seq: number;
  kind: string;
  visibility: string;
  authorType: string;
  body: string | null;
  eventKind: string | null;
  eventData: string | null;
}

async function readThreadLine(db: Database, conversationId: string, seq: number): Promise<ThreadFacts | undefined> {
  return await db
    .select({
      id: conversations.id,
      messageId: conversationMessages.id,
      channel: conversations.channel,
      subjectType: conversations.subjectType,
      orderId: conversations.orderId,
      customerId: conversations.customerId,
      customerReadSeq: conversations.customerReadSeq,
      seq: conversationMessages.seq,
      kind: conversationMessages.kind,
      visibility: conversationMessages.visibility,
      authorType: conversationMessages.authorType,
      body: conversationMessages.body,
      eventKind: conversationMessages.eventKind,
      eventData: conversationMessages.eventData,
    })
    .from(conversationMessages)
    .innerJoin(conversations, eq(conversations.id, conversationMessages.conversationId))
    .where(and(eq(conversationMessages.conversationId, conversationId), eq(conversationMessages.seq, seq)))
    .get();
}

/** A claim status change the buyer sees (`warranty_claim_status`): announced like a reply, never held by the reply limit. */
function isBuyerStatusEvent(thread: ThreadFacts): boolean {
  return thread.kind === "event" && thread.eventKind === "warranty_claim_status" && thread.visibility === "public" && thread.authorType === "system";
}

function replyProducts(thread: ThreadFacts) {
  if (thread.kind !== "event" || thread.eventKind !== "product_reply" || thread.visibility !== "public" || thread.authorType !== "staff") return [];
  try { return conversationProductSnapshots(JSON.parse(thread.eventData ?? "null")); }
  catch { return []; }
}

/** Notification display only; a card-only message keeps its stored body null. */
function displayBody(thread: ThreadFacts, language: MessageLanguage): string | null {
  const cards = replyProducts(thread);
  if (!cards.length) return thread.body;
  const titles = cards.map((card) => `${card.title}${card.variantLabel ? ` (${card.variantLabel})` : ""}`).join("\n");
  return [thread.body?.trim(), `${MESSAGE_COPY[language].conversation.sharedProducts(cards.length)}\n${titles}`].filter(Boolean).join("\n\n");
}

/** One way to reach the buyer, and where that message links: their account inbox, or the order-proof page. */
interface BuyerReach {
  address: string;
  /** A verified contact of the account that reads this thread: the link opens their account inbox. */
  inAccount: boolean;
}

interface ThreadParty {
  /** The buyer's name, or null when none is known. */
  name: string | null;
  email: BuyerReach | null;
  phone: BuyerReach | null;
  orderNumber: string | null;
  orderNumberRaw: number | null;
  /** The storefront presence of the thread's order (`bn`): the buyer's language and links. Null otherwise. */
  presence: string | null;
}

/** An account's verified contacts, or null when the account is gone. Unverified contacts never receive account-thread messages (§4.3). */
async function readAccountContacts(db: Database, customerId: string) {
  const customer = await db
    .select({
      name: customers.name,
      email: customers.email,
      emailVerifiedAt: customers.emailVerifiedAt,
      phone: customers.phone,
      phoneVerifiedAt: customers.phoneVerifiedAt,
      deletedAt: customers.deletedAt,
    })
    .from(customers)
    .where(eq(customers.id, customerId))
    .get();
  if (!customer || customer.deletedAt) return null;
  return {
    name: customer.name?.trim() || null,
    email: customer.emailVerifiedAt ? customer.email?.trim() || null : null,
    phone: customer.phoneVerifiedAt ? customer.phone?.trim() || null : null,
  };
}

/**
 * The buyer side of a thread. A thread about an order (its order thread, a
 * warranty claim, a review) reaches, per channel, the order's account owner
 * by their verified contact, linking into their account; where the owner has
 * no verified contact for that channel, or the order has no owner, or the
 * owner account is gone, it reaches the order's own contact with the
 * order-proof link, so a reachable buyer is never left unannounced. A store
 * thread reaches its account's verified contacts.
 */
async function readThreadParty(db: Database, thread: ThreadFacts): Promise<ThreadParty | null> {
  if (thread.orderId) {
    const order = await db
      .select({
        id: orders.id,
        name: orders.customerName,
        email: orders.customerEmail,
        phone: orders.customerPhone,
        orderNumber: orders.orderNumber,
        owner: orders.accountOwnerCustomerId,
        presence: orders.presence,
      })
      .from(orders)
      .where(eq(orders.id, thread.orderId))
      .get();
    if (!order) return null;
    const facts = { orderNumber: formatOrderNumber(order.orderNumber, order.id), orderNumberRaw: order.orderNumber, presence: order.presence ?? null };
    const owner = order.owner ? await readAccountContacts(db, order.owner) : null;
    const reach = (verified: string | null | undefined, typed: string | null | undefined): BuyerReach | null => {
      if (verified) return { address: verified, inAccount: true };
      const address = typed?.trim();
      return address ? { address, inAccount: false } : null;
    };
    return {
      name: owner?.name ?? (order.name?.trim() || null),
      email: reach(owner?.email, order.email),
      phone: reach(owner?.phone, order.phone),
      ...facts,
    };
  }
  if (thread.customerId) {
    const account = await readAccountContacts(db, thread.customerId);
    if (!account) return null;
    return {
      name: account.name,
      email: account.email ? { address: account.email, inAccount: true } : null,
      phone: account.phone ? { address: account.phone, inAccount: true } : null,
      orderNumber: null,
      orderNumberRaw: null,
      presence: null,
    };
  }
  return null;
}

/** Where the buyer reads the reply. Never a tokenized URL; phone and email never go in it. */
function buyerThreadLink(storefrontUrl: unknown, thread: ThreadFacts, party: ThreadParty, reach: BuyerReach): string | null {
  const url = typeof storefrontUrl === "string" ? storefrontUrl : undefined;
  // In the presence the thread's order was placed on (`/bn/...`), as the message's language.
  if (reach.inAccount) return buyerStorefrontLink(url, party.presence, `/account/inbox/${encodeURIComponent(thread.id)}`);
  return buyerStorefrontLink(url, party.presence, `/track-order?order=${encodeURIComponent(String(party.orderNumberRaw ?? thread.orderId ?? ""))}`);
}

/** The short branded staff email about a buyer's message (never its text). Every value is escaped. */
export function renderConversationEmail(input: {
  language: MessageLanguage;
  store: EmailStore;
  subject: string;
  intro: string;
  action: { label: string; href: string } | null;
  footer: string | null;
}): { subject: string; html: string; text: string } {
  const subject = input.subject.replace(/[\r\n]+/g, " ").trim();
  const action = input.action
    ? `<p style="margin:0 0 24px;">${emailButtonHtml(input.store, input.action)}</p>`
    : "";
  const footer = input.footer ? `<p style="margin:0;color:#5f6368;font-size:14px;">${escapeHtml(input.footer)}</p>` : "";
  const html = `<!doctype html><html lang="${input.language}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(subject)}</title></head>
<body style="margin:0;background:#ffffff;">
<div role="main" style="max-width:560px;margin:0 auto;padding:24px 20px;overflow-wrap:anywhere;background:#ffffff;color:#202124;font-family:Arial,Helvetica,sans-serif;font-size:16px;line-height:1.5;">
${storeHeaderHtml(input.store)}
<p style="margin:0 0 16px;">${escapeHtml(input.intro)}</p>
${action}${footer}
</div></body></html>`;
  const text = [
    input.store.name,
    input.intro,
    input.action ? `${input.action.label}: ${input.action.href}` : null,
    input.footer,
  ].filter(Boolean).join("\n\n");
  return { subject, html, text };
}

/**
 * The receipt key of a reply alert, fixed once per outbox row: one per
 * thread, the buyer's read position, the window the row was written in,
 * channel and recipient, so replies the buyer has not read yet share one
 * delivery (the first sends, the rest find it taken) and the next reply after
 * they read or answer, or written in a later window, sends again. A row that
 * already holds a receipt for this channel and recipient (a retry, or a row
 * the previous release keyed by its own id) keeps that receipt's key, so a
 * retry never takes a new slot and an accepted send is never repeated.
 */
async function replyReceiptKey(
  db: Database,
  outboxId: string,
  thread: ThreadFacts,
  channel: "email" | "sms",
  recipient: string,
  windowSeconds: number,
): Promise<string | undefined> {
  // A claim status change is always announced: its delivery keeps its own outbox row's key.
  if (isBuyerStatusEvent(thread)) return undefined;
  const recipientHash = await hashNotificationRecipient(recipient);
  const [own, row] = await Promise.all([
    db.select({ key: notificationDeliveryReceipts.receiptKey }).from(notificationDeliveryReceipts)
      .where(and(eq(notificationDeliveryReceipts.outboxId, outboxId), eq(notificationDeliveryReceipts.channel, channel), eq(notificationDeliveryReceipts.recipientHash, recipientHash)))
      .get(),
    db.select({ createdAt: notificationOutbox.createdAt }).from(notificationOutbox).where(eq(notificationOutbox.id, outboxId)).get(),
  ]);
  if (own) return own.key;
  const writtenAt = row?.createdAt ?? Math.floor(Date.now() / 1000);
  return `conversation_reply:${thread.id}:r${thread.customerReadSeq}:w${Math.floor(writtenAt / windowSeconds)}:${channel}:${recipientHash}`;
}

export async function sendConversationNotification(
  db: Database,
  claim: ConversationNotificationClaim,
  options: ConversationNotificationOptions,
): Promise<ConversationNotificationResult> {
  if (!Number.isInteger(claim.seq) || claim.seq < 1) return { kind: "nothing_to_send", reason: "missing_seq" };
  const thread = await readThreadLine(db, claim.conversationId, claim.seq);
  if (!thread) return { kind: "nothing_to_send", reason: "message_missing" };
  if (thread.visibility !== "public" || (thread.kind !== "message" && !replyProducts(thread).length && !isBuyerStatusEvent(thread))) {
    return { kind: "nothing_to_send", reason: "not_a_public_message" };
  }
  const buyerLine = thread.authorType === "customer" || thread.authorType === "guest_receipt";
  if (claim.notificationType === "conversation_reply") {
    if (thread.authorType !== "staff" && !isBuyerStatusEvent(thread)) return { kind: "nothing_to_send", reason: "not_a_staff_reply" };
    if (thread.channel) return { kind: "dispatched", result: await sendReplyOnChannel(db, thread, options, claim.payLink) };
    // It says that something waits to be read: untrue once the buyer read it.
    if (thread.customerReadSeq >= thread.seq) return { kind: "nothing_to_send", reason: "already_read" };
    return { kind: "dispatched", result: await sendReplyToBuyer(db, claim, thread, options) };
  }
  if (!buyerLine) return { kind: "nothing_to_send", reason: "not_a_buyer_message" };
  return { kind: "dispatched", result: await sendMessageToStaff(db, { ...claim, notificationType: "conversation_message" }, thread, options) };
}

async function sendReplyToBuyer(
  db: Database,
  claim: ConversationNotificationClaim,
  thread: ThreadFacts,
  options: ConversationNotificationOptions,
): Promise<OrderNotificationDispatchResult> {
  const outcomes: OrderNotificationChannelOutcome[] = [];
  const subject: DeliveryReceiptSubject = { subjectType: "conversation", subjectId: thread.id, orderId: null };
  const base = { db, outboxId: claim.outboxId, notificationType: claim.notificationType, ...subject };

  let channels = ["email"];
  try {
    channels = (await getNotificationChannels(db)).conversation_reply ?? channels;
  } catch (error: unknown) {
    console.warn("[Notifications] Failed to read reply channels, defaulting to email:", compactProviderLogDetail(error));
  }

  const party = await readThreadParty(db, thread);
  if (!channels.includes("email") && !channels.includes("sms")) {
    outcomes.push(await recordSkippedDelivery({
      ...base,
      channel: "email",
      provider: "email",
      recipient: `conversation:${thread.id}:off`,
      recipientMasked: "turned-off",
      reason: NOTIFICATION_TURNED_OFF,
    }));
    return buildDispatchResult(outcomes);
  }

  const store = await readStoreIdentity(db);
  // The buyer's language: the presence of the thread's order, else the store's.
  const { language, reader, locale } = buyerMessageScope(store, party?.presence);
  const { templates } = await getNotificationTemplates(db, language, { locale });
  // No message text: only who replied, the order and where this contact reads it.
  const variables = (reach: BuyerReach | null | undefined): NotificationVariableValues => ({
    customer_name: party?.name ?? "",
    store_name: store.name ?? "",
    // The order number in the buyer's digits, as the storefront writes it.
    order_number: party?.orderNumber ? orderNumberTextIn(party.orderNumber, readerFormat(reader).locale) : "",
    conversation_link: (party && reach ? buyerThreadLink(options.env.STOREFRONT_URL, thread, party, reach) : null) ?? "",
  });
  const emailContext: EmailRuntimeContext = { db, env: options.env as unknown as Record<string, unknown>, encryptionKey: options.encryptionKey, appProviders: options.appProviders };

  if (channels.includes("email")) {
    const email = party?.email?.address ?? null;
    if (!email) {
      outcomes.push(await recordSkippedDelivery({
        ...base,
        channel: "email",
        provider: "email",
        recipient: `missing-email:${thread.id}`,
        recipientMasked: "missing-email",
        reason: "missing_email_recipient",
      }));
    } else {
      const target = { ...base, channel: "email" as const, provider: "email", recipient: email, recipientMasked: maskEmail(email), receiptKey: await replyReceiptKey(db, claim.outboxId, thread, "email", email, CONVERSATION_EMAIL_COALESCE_SECONDS) };
      const blocked = await pausedDelivery(target);
      outcomes.push(blocked ?? await dispatchWithReceipt({
        ...target,
        send: async (delivery) => {
          const rendered = renderMessageEmail({
            language,
            store,
            ...renderEmailTemplate("conversation_reply", language, templates.email.conversation_reply, variables(party?.email)),
          });
          return sendEmail({
            purpose: "service",
            startedBy: "staff",
            ...rendered,
            to: email,
            fromName: store.name ?? undefined,
            idempotencyKey: delivery.receiptKey,
          }, emailContext);
        },
      }));
    }
  }

  if (channels.includes("sms")) {
    outcomes.push(await sendReplySms(db, base, thread, party, renderSmsTemplate("conversation_reply", language, templates.sms.conversation_reply.body, variables(party?.phone)), options));
  }

  return buildDispatchResult(outcomes);
}

/** Why a chat reply did not go, as its line keeps it; the dashboard has its own words for each. */
export const REPLY_FAILURES = {
  no_app: "The messaging app that carries this chat is not available. Set it up, then send the reply again.",
  no_words: "The reply has no text to send.",
  pay_link: "The reply was not sent: its order can't be paid by a link any more.",
  no_photos: "The messaging app that carries this chat takes no photos.",
  no_address: "The photo was not sent: the store's API has no https address the channel could fetch it from.",
  refused: "The channel refused the reply.",
  /** It may have gone: never sent again by itself. */
  unconfirmed: "The channel may not have delivered this reply. Check with the buyer before sending it again.",
  undelivered: "The channel reported the message undelivered.",
  gave_up: "The channel could not be reached, however often the store tried.",
} as const satisfies Record<ReplyFailureCode, string>;

export function replyFailureCode(failure: string | null): ReplyFailureCode {
  return REPLY_FAILURE_CODES.find((code) => REPLY_FAILURES[code] === failure) ?? "undelivered";
}

/** How long one channel send may take before its outcome counts as unknown. */
const CHANNEL_SEND_TIMEOUT_MS = 15_000;

/**
 * Writes what became of a chat line, and moves its thread with it: the thread
 * shows its newest line with its delivery, and who follows `conversations.list`
 * hears of a change only by the thread's own time. The inbox sorts by the last
 * message, never by that time. A reply that failed waits on the buyer no
 * longer: its thread opens again for the store, unless somebody wrote after
 * it. Answers how many lines changed.
 */
export async function setChannelDelivery(db: Database, which: SQL, delivery: Partial<Pick<typeof conversationChannelMessages.$inferInsert, "status" | "failure" | "providerMessageId">>): Promise<number> {
  const { from, to } = conversationStatusMove("reopen");
  const own = alias(conversationMessages, "failed_line");
  const later = alias(conversationMessages, "later_line");
  const reopens = and(inArray(conversations.status, [...from]), notExists(db.select({ found: sql`1` }).from(conversationChannelMessages)
    .innerJoin(own, eq(own.id, conversationChannelMessages.messageId))
    .innerJoin(later, and(eq(later.conversationId, own.conversationId), gt(later.seq, own.seq), eq(later.visibility, "public")))
    .where(which)));
  const [, moved] = await db.batch([
    // First, while the line is still as `which` says; both in one write.
    db.update(conversations).set({
      updatedAt: sql`unixepoch()`,
      ...(delivery.status === "failed" ? {
        status: sql`CASE WHEN ${reopens} THEN ${to} ELSE ${conversations.status} END`,
        closedAt: sql`CASE WHEN ${reopens} THEN NULL ELSE ${conversations.closedAt} END`,
        version: sql`CASE WHEN ${reopens} THEN ${conversations.version} + 1 ELSE ${conversations.version} END`,
      } : {}),
    })
      .where(inArray(conversations.id, db.select({ id: conversationChannelMessages.conversationId }).from(conversationChannelMessages).where(which))),
    db.update(conversationChannelMessages).set({ ...delivery, updatedAt: sql`unixepoch()` }).where(which)
      .returning({ messageId: conversationChannelMessages.messageId }),
  ]);
  return moved.length;
}

/**
 * A staff reply in a chat-channel thread, words and at most one photo, through
 * the thread's messaging provider. Sent once: only a `pending` outbound row is sent, under
 * the message id as the provider's idempotency key; a send that was refused or
 * may have gone ends the line `failed` for staff to resend.
 */
async function sendReplyOnChannel(db: Database, thread: ThreadFacts, options: ConversationNotificationOptions, payLink?: string): Promise<OrderNotificationDispatchResult> {
  const row = await db
    .select({ status: conversationChannelMessages.status, providerId: conversationChannelMessages.providerId, to: conversationChannelContacts.contactKey })
    .from(conversationChannelMessages)
    .innerJoin(conversationChannelContacts, eq(conversationChannelContacts.conversationId, conversationChannelMessages.conversationId))
    .where(and(eq(conversationChannelMessages.messageId, thread.messageId), eq(conversationChannelMessages.direction, "outbound")))
    .get();
  if (!row || row.status !== "pending") return buildDispatchResult([]);
  const pending = and(eq(conversationChannelMessages.messageId, thread.messageId), eq(conversationChannelMessages.status, "pending"))!;
  const outcome = (status: OrderNotificationChannelOutcome["status"], retryable: boolean, error?: string): OrderNotificationChannelOutcome => ({
    channel: "whatsapp",
    provider: `${thread.channel}:${row.providerId}`,
    recipientMasked: maskPhone(row.to),
    status,
    retryable,
    ...(error ? { error } : {}),
  });
  const fail = async (code: ReplyFailureCode) => {
    await setChannelDelivery(db, pending, { status: "failed", failure: REPLY_FAILURES[code] });
    return buildDispatchResult([outcome("skipped", false, REPLY_FAILURES[code])]);
  };

  const choice = await resolveAppProvider(options.appProviders, "messaging", row.providerId);
  if (!choice.provider) return fail("no_app");
  const provider = choice.provider;
  const language = (await readStoreIdentity(db)).language;
  const words = displayBody(thread, language) ?? "";
  if (!words) return fail("no_words");
  // The link is in the words that leave and nowhere else: not in the thread, the outbox or a log.
  const linked = payLink ? await options.withPayLink?.({ orderId: payLink, words, channel: thread.channel!, address: row.to, conversationId: thread.id }) : { words, left: async () => {} };
  if (!linked) return fail("pay_link");
  const text = linked.words.slice(0, 4096);
  const attached = await db
    .select({ id: conversationAttachments.id, sizeBytes: conversationAttachments.sizeBytes, width: conversationAttachments.width, height: conversationAttachments.height })
    .from(conversationAttachments).where(eq(conversationAttachments.messageId, thread.messageId)).limit(1).get();
  // The app may have changed since the reply was written: never hand it an input it does not know.
  if (attached && !provider.sendsPhotos) return fail("no_photos");
  const address = attached ? await options.photoAddress?.(attached.id) : null;
  if (attached && !address) return fail("no_address");
  let sent: MessageSent;
  try {
    sent = await provider.send({
      channel: thread.channel as MessagingChannel,
      to: row.to,
      text,
      ...(attached && address ? { photo: { ...address, mediaType: MESSAGING_PHOTO_TYPE, sizeBytes: attached.sizeBytes, width: attached.width!, height: attached.height! } } : {}),
      idempotencyKey: thread.messageId,
    }, { signal: AbortSignal.timeout(CHANNEL_SEND_TIMEOUT_MS) });
  } catch (error: unknown) {
    const failure = sendFailureOf(error);
    if (failure.category === "retryable" && !failure.uncertain) {
      // Nobody tries it after this: the thread says so.
      if (options.lastAttempt) return fail("gave_up");
      return buildDispatchResult([outcome("failed", true, failure.code)]);
    }
    console.warn(JSON.stringify({ event: "conversation_channel_reply_failed", conversationId: thread.id, messageId: thread.messageId, code: failure.code }));
    return fail(mayHaveGone(failure) ? "unconfirmed" : "refused");
  }
  const markSent = (providerMessageId?: string) => setChannelDelivery(db, pending, { status: "sent", ...(providerMessageId ? { providerMessageId } : {}) });
  try {
    // A reference another line already holds: the reply went, its receipts cannot be matched.
    await markSent(sent.providerRef).catch(() => markSent());
  } catch {
    // The reply is out: a line left pending would send it again.
    return fail("unconfirmed");
  }
  await linked.left();
  return buildDispatchResult([outcome("accepted", false)]);
}

async function sendReplySms(
  db: Database,
  base: DeliveryReceiptSubject & { db: Database; outboxId: string; notificationType: ConversationNotificationClaim["notificationType"] },
  thread: ThreadFacts,
  party: ThreadParty | null,
  /** The rendered `conversation_reply` SMS template (no message text). */
  text: string,
  options: ConversationNotificationOptions,
): Promise<OrderNotificationChannelOutcome> {
  const phone = party?.phone?.address ?? null;
  if (!phone) {
    return recordSkippedDelivery({
      ...base,
      channel: "sms",
      provider: "sms",
      recipient: `missing-phone:${thread.id}`,
      recipientMasked: "missing-phone",
      reason: "missing_sms_recipient",
    });
  }
  try {
    const { getActiveSmsProvider, getSmsProviderReadiness } = await import("../../integrations/sms");
    const readiness = await getSmsProviderReadiness(db, options.encryptionKey, options.appProviders);
    const provider = isReady(readiness) ? await getActiveSmsProvider(db, options.encryptionKey, options.appProviders) : null;
    if (!provider) {
      return notReadyDelivery({
        ...base,
        channel: "sms",
        provider: readiness.activeProvider ?? "sms",
        recipient: `sms-setup:${thread.id}`,
        recipientMasked: "sms-setup",
        reason: smsNotReadyReason(readiness),
      });
    }
    const target = { ...base, channel: "sms" as const, provider: provider.id, recipient: phone, recipientMasked: maskPhone(phone), receiptKey: await replyReceiptKey(db, base.outboxId, thread, "sms", phone, CONVERSATION_SMS_COALESCE_SECONDS) };
    const blocked = await pausedDelivery(target);
    if (blocked) return blocked;
    return await dispatchWithReceipt({
      ...target,
      // The receipt's reference keys the provider's idempotency, as for every other SMS.
      send: async (delivery) => provider.send({ to: phone, text, idempotencyKey: createProviderClientReference(delivery) }, {}),
    });
  } catch (error: unknown) {
    console.error(`[Notifications] Reply SMS failed for conversation ${thread.id}: ${compactProviderLogDetail(error)}`);
    return {
      channel: "sms",
      provider: "sms",
      recipientMasked: maskPhone(phone),
      status: "failed",
      error: compactProviderLogDetail(error),
      retryable: true,
    };
  }
}

async function sendMessageToStaff(
  db: Database,
  claim: ConversationNotificationClaim & { notificationType: "conversation_message" },
  thread: ThreadFacts,
  options: ConversationNotificationOptions,
): Promise<OrderNotificationDispatchResult> {
  const outcomes: OrderNotificationChannelOutcome[] = [];
  const subject: DeliveryReceiptSubject = { subjectType: "conversation", subjectId: thread.id, orderId: null };

  let channels = ["push"];
  try {
    channels = (await getAdminNotificationChannels(db)).conversation_message ?? channels;
  } catch (error: unknown) {
    console.warn("[Notifications] Failed to read staff message channels, defaulting to push:", compactProviderLogDetail(error));
  }
  if (channels.length === 0) return buildDispatchResult(outcomes);
  await recordStaffAlert(db, { outboxId: claim.outboxId, kind: claim.notificationType }, true);

  const [party, store] = await Promise.all([readThreadParty(db, thread), readStoreIdentity(db)]);
  const copy = MESSAGE_COPY[store.language].conversation;
  const order = party?.orderNumber ? orderNumberTextIn(party.orderNumber, readerFormat(store.reader).locale) : null;
  const link = resolveDashboardLink(options.env, `/admin/inbox/${encodeURIComponent(thread.id)}`);

  if (channels.includes("push")) {
    const push = await sendAdminPush(db, options.env, {
      outboxId: claim.outboxId,
      receipt: { ...subject, notificationType: claim.notificationType },
      setupRecipient: `firebase-setup:${thread.id}:${claim.notificationType}`,
      logLabel: `conversation ${thread.id}`,
      // No message text in a push (§10).
      title: copy.staffTitle(order),
      body: copy.staffBody,
      link,
      data: { conversationId: thread.id, notificationType: claim.notificationType },
    });
    outcomes.push(...push.outcomes);
  }

  if (channels.includes("email")) {
    const recipients = (await notificationsDocument.read(db)).staffEmailRecipients;
    const customer = unlinked(party?.name ?? "Customer");
    const emailContext: EmailRuntimeContext = { db, env: options.env as unknown as Record<string, unknown>, encryptionKey: options.encryptionKey, appProviders: options.appProviders };
    for (const recipient of recipients) {
      const target = {
        db,
        outboxId: claim.outboxId,
        notificationType: claim.notificationType,
        ...subject,
        channel: "email" as const,
        provider: "email",
        recipient: `staff:${recipient}`,
        recipientMasked: `staff ${maskEmail(recipient)}`,
      };
      const blocked = await pausedDelivery(target);
      outcomes.push(blocked ?? await dispatchWithReceipt({
        ...target,
        send: async (delivery) => sendEmail({
          purpose: "staff",
          startedBy: "visitor",
          ...renderConversationEmail({
            language: store.language,
            store,
            subject: copy.staffEmailSubject(store.name, order, customer),
            intro: copy.staffEmailBody(customer, order),
            action: link ? { label: copy.staffAction, href: link } : null,
            footer: null,
          }),
          to: recipient,
          fromName: store.name ?? undefined,
          idempotencyKey: delivery.receiptKey,
        }, emailContext),
      }));
    }
  }

  return buildDispatchResult(outcomes);
}
