// Conversation threads (Wave A §4): access, posting, reading and the staff
// inbox. Posting is one batch: CAS-advance `conversations.last_seq` by one,
// insert the message with that seq, attach its images and write its
// notification outbox rows. Database triggers reject anything else, so `seq`
// stays gap-free under concurrency (C3).
//
// Never touches customers or orders contacts (C2), never mutates money,
// stock, delivery or order status (C5). Logs carry ids only.

import { chunkForD1, isDatabaseError, CONSTRAINT_KINDS, type Database } from "@scalius/database/client";
import {
  conversationAttachments,
  conversationChannelContacts,
  conversationChannelMessages,
  conversationInboxCounts,
  conversationMessages,
  conversations,
  customers,
  orders,
  user,
} from "@scalius/database/schema";
import {
  CONVERSATION_LIMITS,
  conversationProductSnapshots,
  type ConversationProductSnapshot,
  type ConversationProductReference,
  normalizeConversationBody,
  normalizeConversationSubject,
  type ConversationAuthorType,
  type ConversationMessageKind,
  type ConversationMessageVisibility,
  type ConversationStatus,
  type ConversationStatusMove,
  type ConversationSubjectType,
  CONVERSATION_MACHINE,
  conversationStatusMove,
  staffStatusMove,
} from "@scalius/shared/conversation";
import { parseOrderNumberSearch } from "@scalius/shared/order-utils";
import { and, asc, desc, eq, gt, inArray, isNotNull, isNull, lt, ne, or, sql, type SQL } from "drizzle-orm";
import { alias } from "drizzle-orm/sqlite-core";
import { staffPermissionSql } from "../../auth/rbac/helpers";
import { planConversationSearchIndex, conversationBodySearchCondition } from "./search";
import { containsText } from "../../utils/text-match";
import { staffUnreadMessageCondition } from "../../utils/conversation-unread";
import { MESSAGING_PHOTO_TYPE } from "@scalius/shared/plugins/providers";
import { nanoid } from "nanoid";
import { readChannelLines } from "./channel-photos";
import {
  AppError,
  ConflictError,
  ForbiddenError,
  NotFoundError,
  RateLimitError,
  StateConflictError,
  ValidationError,
} from "../../errors";
import { chosenConversationTopic, readConversationTopics } from "./topics";
import {
  buildNotificationOutboxInsert,
  type NotificationInput,
  type NotificationSender,
} from "../notifications";
import { listOrderSupportRequests } from "../orders";
import { projectMessagesForBuyer } from "./projection";
import type {
  BuyerConversationSummary,
  BuyerConversationThread,
  ConversationActor,
  ConversationAttachmentView,
  ConversationMessageRecord,
  StaffConversationSummary,
  StaffConversationThread,
  StaffInboxSummary,
} from "./types";

const POST_ATTEMPTS = 3;
const INBOX_PAGE_SIZE = 25;
const BUYER_LIST_PAGE_SIZE = 20;
const PREVIEW_LENGTH = 140;
const DAY_SECONDS = 24 * 60 * 60;

type BatchStatements = Parameters<Database["batch"]>[0];
type Statement = BatchStatements[number];

export type ThreadRow = typeof conversations.$inferSelect;

export function newConversationId(): string {
  return `cnv_${nanoid(20)}`;
}

function newConversationMessageId(): string {
  return `msg_${nanoid(20)}`;
}

function nowSeconds(): number {
  return Math.floor(Date.now() / 1000);
}

/** Any integrity refusal, the conversation sequence triggers' included: a concurrent post won the race. */
function isConstraintError(error: unknown): boolean {
  return isDatabaseError(error, CONSTRAINT_KINDS);
}

function isClientKeyConflict(error: unknown): boolean {
  return isDatabaseError(error, "unique", CLIENT_MESSAGE_KEY_UNIQUE);
}

/** The unique index on a post's client key, as PostgreSQL and the SQLite engines name it. */
export const CLIENT_MESSAGE_KEY_UNIQUE = [
  "conversation_messages_client_key_unique",
  "conversation_messages.conversation_id, conversation_messages.client_message_key",
] as const;

// ─────────────────────────────────────────
// Reads of one thread
// ─────────────────────────────────────────

export async function readThread(db: Database, conversationId: string): Promise<ThreadRow | undefined> {
  return await db.select().from(conversations).where(eq(conversations.id, conversationId)).get();
}

export async function readOrderThread(db: Database, orderId: string): Promise<ThreadRow | undefined> {
  return await db
    .select()
    .from(conversations)
    .where(and(eq(conversations.orderId, orderId), eq(conversations.subjectType, "order")))
    .get();
}

/** The order thread, created (empty) when missing. Creating never touches the order. */
export async function getOrCreateOrderThread(db: Database, orderId: string): Promise<ThreadRow> {
  const existing = await readOrderThread(db, orderId);
  if (existing) return existing;
  const order = await db.select({ id: orders.id }).from(orders)
    .where(and(eq(orders.id, orderId), isNull(orders.deletedAt))).get();
  if (!order) throw new NotFoundError("Order not found");
  const now = nowSeconds();
  await db.insert(conversations).values({
    id: newConversationId(),
    subjectType: "order",
    orderId,
    status: "open",
    createdAt: now,
    updatedAt: sql`unixepoch()`,
  }).onConflictDoNothing();
  const created = await readOrderThread(db, orderId);
  if (!created) throw new ConflictError("The conversation could not be started. Please try again.");
  return created;
}

// ─────────────────────────────────────────
// Buyer access (C1)
// ─────────────────────────────────────────

/** A verified account: claimed and holding at least one proven contact. */
export async function isVerifiedCustomerAccount(db: Database, customerId: string): Promise<boolean> {
  const row = await db
    .select({
      claimed: customers.accountClaimedAt,
      phone: customers.phoneVerifiedAt,
      email: customers.emailVerifiedAt,
    })
    .from(customers)
    .where(and(eq(customers.id, customerId), isNull(customers.deletedAt)))
    .get();
  return Boolean(row?.claimed && (row.phone || row.email));
}

async function ownsOrder(db: Database, customerId: string, orderId: string): Promise<boolean> {
  const row = await db
    .select({ id: orders.id })
    .from(orders)
    .where(and(
      eq(orders.id, orderId),
      eq(orders.accountOwnerCustomerId, customerId),
      isNull(orders.deletedAt),
    ))
    .get();
  return Boolean(row);
}

/**
 * Whether a buyer may use an order's thread. Account buyers must own the
 * order (verified ownership); guests present the order's receipt proof, which
 * the route validated before building the actor.
 */
export async function assertBuyerOrderAccess(
  db: Database,
  actor: ConversationActor,
  orderId: string,
): Promise<void> {
  if (actor.kind === "guest_receipt") {
    if (actor.orderId !== orderId) throw new NotFoundError("Conversation not found");
    return;
  }
  if (actor.kind === "customer" && await ownsOrder(db, actor.customerId, orderId)) return;
  throw new NotFoundError("Conversation not found");
}

/**
 * Resolves a thread the buyer may read and post to, or 404s (never 403: ids
 * are not confirmed). Store threads belong to their verified account. Every
 * other thread with an `order_id` (order, warranty_claim, review) derives
 * buyer access from that order, so one rule covers them all and a claimed
 * order carries its threads into the claiming account (a trigger moves
 * their `buyer_account_id`, which the buyer's list and counts read).
 */
export async function resolveBuyerThread(
  db: Database,
  actor: ConversationActor,
  conversationId: string,
): Promise<ThreadRow> {
  const thread = await readThread(db, conversationId);
  if (!thread) throw new NotFoundError("Conversation not found");
  if (thread.subjectType === "store") {
    // A chat-channel thread is read and answered on its channel, never on the storefront.
    if (thread.channel) throw new NotFoundError("Conversation not found");
    if (actor.kind !== "customer" || thread.customerId !== actor.customerId) throw new NotFoundError("Conversation not found");
    if (!await isVerifiedCustomerAccount(db, actor.customerId)) throw new NotFoundError("Conversation not found");
    return thread;
  }
  if (thread.orderId) {
    await assertBuyerOrderAccess(db, actor, thread.orderId);
    return thread;
  }
  throw new NotFoundError("Conversation not found");
}

// ─────────────────────────────────────────
// Posting (C3)
// ─────────────────────────────────────────

export interface ConversationLine {
  kind: ConversationMessageKind;
  visibility: ConversationMessageVisibility;
  authorType: ConversationAuthorType;
  authorCustomerId?: string | null;
  authorUserId?: string | null;
  /** The app that posted a staff line through the app API; `authorUserId` is its approver. */
  authorAppId?: string | null;
  body?: string | null;
  eventKind?: string | null;
  eventData?: Record<string, unknown> | null;
  clientMessageKey?: string | null;
  attachmentIds?: readonly string[];
  /** Customer-side acknowledgement on append. Staff acknowledge displayed lines through markStaffRead. */
  readBy?: ReadonlyArray<"customer">;
}

interface PlannedLine {
  id: string;
  seq: number;
  line: ConversationLine;
}

interface PlannedAppend {
  statements: Statement[];
  lines: PlannedLine[];
  outboxIds: string[];
}

/**
 * The status move a line makes (`CONVERSATION_MACHINE`), or null: internal notes and events move nothing, and neither
 * does an app's message. A greeting is no answer: the thread stays with the staff until one of them replies, or the
 * app that did answer says so (`conversations.update`).
 */
function statusMoveOf(line: ConversationLine): ConversationStatusMove | null {
  if ((line.kind !== "message" && line.eventKind !== "product_reply") || line.visibility !== "public") return null;
  if (line.authorType === "customer" || line.authorType === "guest_receipt") return "buyer_message";
  if (line.authorType === "staff" && !line.authorAppId) return "staff_reply";
  return null;
}

/**
 * A claim status change the buyer sees: the buyer hears of it whether or not
 * staff wrote a message with it (the message then sends nothing of its own).
 */
function isBuyerStatusEvent(line: ConversationLine): boolean {
  return line.kind === "event" && line.eventKind === "warranty_claim_status" && line.visibility === "public" && line.authorType === "system";
}

function notificationFor(threadId: string, planned: PlannedLine, statusInAppend: boolean): NotificationInput | null {
  const { line, seq } = planned;
  const reply = (): NotificationInput => ({
    subjectType: "conversation",
    subjectId: threadId,
    audience: "customer",
    notificationType: "conversation_reply",
    dedupeKey: `conversation:${threadId}:reply:${seq}`,
    source: "conversation-post",
    data: { seq },
  });
  if (isBuyerStatusEvent(line)) return reply();
  if ((line.kind !== "message" && line.eventKind !== "product_reply") || line.visibility !== "public") return null;
  if (line.authorType === "customer" || line.authorType === "guest_receipt") {
    return {
      subjectType: "conversation",
      subjectId: threadId,
      audience: "staff",
      notificationType: "conversation_message",
      dedupeKey: `conversation:${threadId}:staff:${seq}`,
      source: "conversation-post",
      data: { seq },
    };
  }
  if (line.authorType === "staff") return statusInAppend ? null : reply();
  return null;
}

/**
 * Statements appending `lines` to a thread whose last seq is `lastSeq`:
 * each line CAS-advances the sequence by one and inserts its message.
 */
export function planConversationAppend(
  db: Database,
  thread: { id: string; lastSeq: number },
  lines: readonly ConversationLine[],
  options: { notify: boolean; /** The order whose pay link the reply takes when it is sent: its id waits in the outbox, never the link. */ payLink?: string | null; /** A topic the thread takes when it has none yet (`chosenConversationTopic`). */ topic?: string | null },
): PlannedAppend {
  const statements: Statement[] = [];
  const planned: PlannedLine[] = [];
  const outboxIds: string[] = [];
  const now = nowSeconds();
  const statusInAppend = lines.some(isBuyerStatusEvent);

  lines.forEach((line, index) => {
    const seq = thread.lastSeq + index + 1;
    const id = newConversationMessageId();
    const move = statusMoveOf(line);
    const status = move ? conversationStatusMove(move) : null;
    const readBy = new Set(line.readBy ?? []);
    const internalNote = line.visibility === "internal";

    statements.push(db.update(conversations).set({
      lastSeq: seq,
      lastMessageAt: now,
      lastAuthorType: line.authorType,
      version: sql`${conversations.version} + 1`,
      updatedAt: sql`unixepoch()`,
      // The move's target, written only from its source states (a thread already there keeps its status).
      ...(status ? {
        status: sql`CASE WHEN ${inArray(conversations.status, [...status.from])} THEN ${status.to} ELSE ${conversations.status} END`,
        closedAt: null,
      } : {}),
      ...(index === 0 && options.topic ? { topic: sql`coalesce(${conversations.topic}, ${options.topic})` } : {}),
      // Posting, including a reply or note, does not prove staff saw earlier incoming lines.
      ...(readBy.has("customer")
        ? { customerReadSeq: seq }
        // A note the buyer can never see must not look unread to them.
        : internalNote
          ? { customerReadSeq: sql`CASE WHEN ${conversations.customerReadSeq} = ${seq - 1} THEN ${seq} ELSE ${conversations.customerReadSeq} END` }
          : {}),
    }).where(and(eq(conversations.id, thread.id), eq(conversations.lastSeq, seq - 1))));

    statements.push(db.insert(conversationMessages).values({
      id,
      conversationId: thread.id,
      seq,
      kind: line.kind,
      visibility: line.visibility,
      authorType: line.authorType,
      authorCustomerId: line.authorCustomerId ?? null,
      authorUserId: line.authorUserId ?? null,
      authorAppId: line.authorAppId ?? null,
      body: line.body ?? null,
      eventKind: line.eventKind ?? null,
      eventData: line.eventData ? JSON.stringify(line.eventData) : null,
      clientMessageKey: line.clientMessageKey ?? null,
      createdAt: now,
    }));

    statements.push(...planConversationSearchIndex(db, { id, conversationId: thread.id, seq, body: line.body ?? null, eventKind: line.eventKind ?? null, eventData: line.eventData ?? null }));

    if (line.attachmentIds && line.attachmentIds.length > 0) {
      statements.push(db.update(conversationAttachments).set({
        messageId: id,
        attachedAt: now,
      }).where(and(
        inArray(conversationAttachments.id, [...line.attachmentIds]),
        eq(conversationAttachments.conversationId, thread.id),
        isNull(conversationAttachments.messageId),
      )));
    }

    const entry = { id, seq, line };
    planned.push(entry);
    const notification = options.notify ? notificationFor(thread.id, entry, statusInAppend) : null;
    if (notification) {
      const insert = buildNotificationOutboxInsert(db, options.payLink ? { ...notification, data: { ...notification.data, payLink: options.payLink } } : notification);
      statements.push(insert.statement);
      outboxIds.push(insert.outboxId);
    }
  });

  return { statements, lines: planned, outboxIds };
}

/** Whether the store erased whom the thread is with (its own customer, or its order's): nothing tells where a reply would go. */
async function isBuyerErased(db: Database, thread: { customerId: string | null; orderId: string | null }): Promise<boolean> {
  const row = await db.select({ id: customers.id }).from(customers).where(and(
    eq(customers.id, sql`coalesce(${thread.customerId}, (SELECT ${orders.customerId} FROM ${orders} WHERE ${orders.id} = ${thread.orderId}))`),
    isNotNull(customers.erasedAt),
  )).get();
  return row !== undefined;
}

/** The contact (and the provider replies go out through) of a chat-channel thread, or null. */
export async function readChannelContact(db: Database, conversationId: string) {
  return await db.select().from(conversationChannelContacts)
    .where(eq(conversationChannelContacts.conversationId, conversationId)).get() ?? null;
}

/**
 * The outbound row a public reply in a chat-channel thread commits with its
 * line (`pending`): the reply notification sends it through the provider.
 */
function planChannelReply(db: Database, input: { conversationId: string; messageId: string; providerId: string }): Statement {
  const now = nowSeconds();
  return db.insert(conversationChannelMessages).values({
    messageId: input.messageId,
    conversationId: input.conversationId,
    direction: "outbound",
    providerId: input.providerId,
    status: "pending",
    createdAt: now,
    updatedAt: now,
  }) as unknown as Statement;
}

/** Hands committed outbox rows to the sender; the scheduled drain sends any it could not. */
export async function sendConversationNotifications(
  send: NotificationSender | undefined,
  outboxIds: readonly string[],
): Promise<void> {
  if (!send || outboxIds.length === 0) return;
  await send(outboxIds);
}

async function readMessageByClientKey(db: Database, conversationId: string, clientMessageKey: string) {
  return await db
    .select()
    .from(conversationMessages)
    .where(and(
      eq(conversationMessages.conversationId, conversationId),
      eq(conversationMessages.clientMessageKey, clientMessageKey),
    ))
    .get();
}

async function assertBuyerDailyCap(db: Database, conversationId: string): Promise<void> {
  const now = nowSeconds();
  const since = now - DAY_SECONDS;
  const row = await db
    .select({ count: sql<number>`count(*)`, oldest: sql<number | null>`min(${conversationMessages.createdAt})` })
    .from(conversationMessages)
    .where(and(
      eq(conversationMessages.conversationId, conversationId),
      gt(conversationMessages.createdAt, since),
      inArray(conversationMessages.authorType, ["customer", "guest_receipt"]),
      eq(conversationMessages.kind, "message"),
    ))
    .get();
  if (Number(row?.count ?? 0) >= CONVERSATION_LIMITS.buyerMessagesPerDay) {
    // The cap frees a message when the oldest one in the last day ages out of it.
    const wait = Number(row?.oldest ?? now) + DAY_SECONDS - now;
    throw new RateLimitError("You've sent a lot of messages today. Please wait for the store to reply.", wait);
  }
}

function uploaderFor(actor: ConversationActor): { type: "customer" | "guest_receipt" | "staff"; ref: string } {
  if (actor.kind === "customer") return { type: "customer", ref: actor.customerId };
  if (actor.kind === "guest_receipt") return { type: "guest_receipt", ref: actor.orderId };
  return { type: "staff", ref: actor.userId };
}

/** The attachments must be this uploader's, staged in this thread, not yet attached. */
async function assertAttachable(
  db: Database,
  conversationId: string,
  actor: ConversationActor,
  attachmentIds: readonly string[],
  /** The one type they may be of (a chat channel's), or null for any stored one. */
  mediaType: string | null,
): Promise<void> {
  if (attachmentIds.length === 0) return;
  if (attachmentIds.length > CONVERSATION_LIMITS.attachmentsPerMessage) {
    throw new ValidationError(`Attach up to ${CONVERSATION_LIMITS.attachmentsPerMessage} images per message.`);
  }
  if (new Set(attachmentIds).size !== attachmentIds.length) {
    throw new ValidationError("Each image can be attached once.");
  }
  const uploader = uploaderFor(actor);
  const rows = await db
    .select({ id: conversationAttachments.id, mediaType: conversationAttachments.mediaType })
    .from(conversationAttachments)
    .where(and(
      inArray(conversationAttachments.id, [...attachmentIds]),
      eq(conversationAttachments.conversationId, conversationId),
      isNull(conversationAttachments.messageId),
      eq(conversationAttachments.uploaderType, uploader.type),
      eq(conversationAttachments.uploaderRef, uploader.ref),
    ))
    .all();
  if (rows.length !== attachmentIds.length) {
    throw new ValidationError("An image is missing or already attached. Upload it again.");
  }
  if (mediaType && rows.some((row) => row.mediaType !== mediaType)) {
    throw new ValidationError("Chat channels take JPEG photos. Upload the photo again as a JPEG.", { reason: "photo_not_jpeg" });
  }
}

export interface PostMessageInput {
  actor: ConversationActor;
  body?: unknown;
  products?: readonly ConversationProductSnapshot[];
  visibility?: ConversationMessageVisibility;
  clientMessageKey?: string | null;
  attachmentIds?: readonly string[];
  /** A staff line an app posts through the app API (`conversations.create_message`). */
  authorAppId?: string | null;
  /** The order whose private pay link the words take as they leave on a chat channel; `body` holds a word for it. */
  payLink?: string | null;
  /** A buyer's topic for a thread that has none yet (one of the merchant's keys). */
  topic?: unknown;
  /** The thread's messaging provider takes a photo beside the words (`sendsPhotos`). */
  channelTakesPhotos?: boolean;
}

export interface PostMessageResult {
  conversationId: string;
  messageId: string;
  seq: number;
  created: boolean;
}

/**
 * Appends one message with the seq CAS, retrying a lost race up to three
 * times. A repeated `clientMessageKey` returns the message it first created.
 */
export async function postConversationMessage(
  db: Database,
  thread: ThreadRow,
  input: PostMessageInput,
  options: { send?: NotificationSender } = {},
): Promise<PostMessageResult> {
  const buyer = input.actor.kind !== "staff";
  const visibility = buyer ? "public" : (input.visibility ?? "public");
  const products = input.products?.length ? conversationProductSnapshots({ v: 1, cards: input.products }) : [];
  if (input.products?.length && (buyer || visibility !== "public" || products.length !== input.products.length)) {
    throw new ValidationError("Share up to three valid products in a public staff reply.");
  }
  const body = normalizedPostBody(input.body, products.length > 0);
  const clientMessageKey = input.clientMessageKey?.trim() || null;
  if (clientMessageKey && clientMessageKey.length > CONVERSATION_LIMITS.clientMessageKeyLength) {
    throw new ValidationError("The message key is too long.");
  }
  const attachmentIds = input.attachmentIds ?? [];
  const replay = await replayConversationPost(db, thread.id, input);
  if (replay) return replay;
  if (!buyer && visibility === "public" && await isBuyerErased(db, thread)) {
    throw new ConflictError("This customer's personal data was erased, so a reply can't reach them. Add an internal note instead.", { reason: "customer_erased" });
  }
  // A chat channel carries the reply through the thread's provider: words, and a photo where it takes one.
  const channelReply = thread.channel && !buyer && visibility === "public" ? await readChannelContact(db, thread.id) : null;
  if (thread.channel && !buyer && visibility === "public") {
    if (!channelReply) throw new ConflictError("This chat thread has no contact to reply to.");
    if (products.length) throw new ValidationError("A chat reply can't carry product cards. Remove the products, or add a link to them in your message.");
    if (attachmentIds.length && !input.channelTakesPhotos) {
      throw new ValidationError("This chat can't carry photos: its app sends words only. Remove the photo, or add it as an internal note.", { reason: "channel_takes_no_photos" });
    }
    // One line is one message there, with one delivery status.
    if (attachmentIds.length > 1) throw new ValidationError("Send one photo with each chat message.", { reason: "one_photo_per_message" });
  }
  if (buyer) await assertBuyerDailyCap(db, thread.id);
  const topic = buyer && !thread.topic && input.topic != null && input.topic !== ""
    ? chosenConversationTopic(await readConversationTopics(db), input.topic)
    : null;
  await assertAttachable(db, thread.id, input.actor, attachmentIds, channelReply ? MESSAGING_PHOTO_TYPE : null);
  const eventData = products.length ? { v: 1, cards: products } : null;
  if (eventData && JSON.stringify(eventData).length > CONVERSATION_LIMITS.eventDataLength) {
    throw new ValidationError("These product details are too long to share together.");
  }
  const line: ConversationLine = {
    kind: products.length ? "event" : "message",
    eventKind: products.length ? "product_reply" : null,
    eventData,
    visibility,
    authorType: input.actor.kind,
    authorCustomerId: input.actor.kind === "customer" ? input.actor.customerId : null,
    authorUserId: input.actor.kind === "staff" ? input.actor.userId : null,
    authorAppId: input.actor.kind === "staff" ? input.authorAppId ?? null : null,
    body,
    clientMessageKey,
    attachmentIds,
    readBy: buyer ? ["customer"] : [],
  };

  let current = thread;
  for (let attempt = 1; attempt <= POST_ATTEMPTS; attempt += 1) {
    const plan = planConversationAppend(db, current, [line], { notify: true, topic, payLink: input.payLink ?? null });
    if (channelReply) {
      plan.statements.push(planChannelReply(db, { conversationId: thread.id, messageId: plan.lines[0]!.id, providerId: channelReply.providerId }));
    }
    try {
      await db.batch(plan.statements as unknown as BatchStatements);
      await sendConversationNotifications(options.send, plan.outboxIds);
      const [posted] = plan.lines;
      return { conversationId: thread.id, messageId: posted!.id, seq: posted!.seq, created: true };
    } catch (error) {
      if (clientMessageKey && isClientKeyConflict(error)) {
        const replay = await replayConversationPost(db, thread.id, input);
        if (replay) return replay;
      }
      if (!isConstraintError(error) || attempt === POST_ATTEMPTS) {
        if (isConstraintError(error)) {
          throw new ConflictError("The conversation changed while you were sending. Please try again.");
        }
        throw error;
      }
      const fresh = await readThread(db, thread.id);
      if (!fresh) throw new NotFoundError("Conversation not found");
      current = fresh;
    }
  }
  throw new ConflictError("The conversation changed while you were sending. Please try again.");
}

function normalizedPostBody(input: unknown, hasProducts: boolean): string | null {
  const body = normalizeConversationBody(input);
  if (body.ok) return body.value;
  if (hasProducts && body.reason === "empty") return null;
  throw new ValidationError(body.reason === "too_long"
    ? `Messages can be up to ${CONVERSATION_LIMITS.bodyLength} characters.`
    : body.reason === "invalid_characters" ? "The message contains characters that can't be sent." : "Write a message first.");
}

/** Compare the original request before resolving live catalog facts, so a sold/unpublished SKU cannot break a safe retry. */
export async function replayConversationPost(
  db: Database,
  conversationId: string,
  input: Omit<PostMessageInput, "products"> & { products?: readonly ConversationProductReference[] },
): Promise<PostMessageResult | null> {
  const key = input.clientMessageKey?.trim();
  if (!key) return null;
  const existing = await readMessageByClientKey(db, conversationId, key);
  if (!existing) return null;
  const body = normalizedPostBody(input.body, Boolean(input.products?.length));
  const attachments = await db.select({ id: conversationAttachments.id }).from(conversationAttachments)
    .where(eq(conversationAttachments.messageId, existing.id)).all();
  const refs = (cards: readonly ConversationProductReference[]) => cards.map(({ productId, skuId }) => `${productId}:${skuId}`).sort();
  const storedProducts = existing.eventKind === "product_reply" ? conversationProductSnapshots(parseEventData(existing.eventData)) : [];
  const visibility = input.actor.kind === "staff" ? input.visibility ?? "public" : "public";
  const actorMatches = existing.authorType === input.actor.kind
    && (input.actor.kind !== "staff" || existing.authorUserId === input.actor.userId)
    && (existing.authorAppId ?? null) === (input.actor.kind === "staff" ? input.authorAppId ?? null : null)
    && (input.actor.kind !== "customer" || existing.authorCustomerId === input.actor.customerId);
  if (!actorMatches || existing.body !== body || existing.visibility !== visibility
    || JSON.stringify(refs(storedProducts)) !== JSON.stringify(refs(input.products ?? []))
    || JSON.stringify(attachments.map(({ id }) => id).sort()) !== JSON.stringify([...(input.attachmentIds ?? [])].sort())) {
    throw new AppError(422, "idempotency_key_reused", "This message request was already used for different content. Review the conversation before sending again.");
  }
  return { conversationId, messageId: existing.id, seq: existing.seq, created: false };
}

/** A buyer's post to an order thread, which starts the thread on the first message. */
export async function postBuyerOrderMessage(
  db: Database,
  orderId: string,
  input: PostMessageInput,
  options: { send?: NotificationSender } = {},
): Promise<PostMessageResult> {
  await assertBuyerOrderAccess(db, input.actor, orderId);
  const thread = await getOrCreateOrderThread(db, orderId);
  return postConversationMessage(db, thread, input, options);
}

/** Staff start or continue an order's thread from the order page. */
export async function postStaffOrderMessage(
  db: Database,
  orderId: string,
  input: PostMessageInput,
  options: { send?: NotificationSender } = {},
): Promise<PostMessageResult> {
  if (input.actor.kind !== "staff") throw new ForbiddenError("Staff only");
  const thread = await getOrCreateOrderThread(db, orderId);
  return postConversationMessage(db, thread, input, options);
}

// ─────────────────────────────────────────
// Store threads (verified accounts only)
// ─────────────────────────────────────────

export async function createStoreThread(
  db: Database,
  customerId: string,
  input: { subject: unknown; body: unknown; clientMessageKey?: string | null; topic?: unknown },
  options: { send?: NotificationSender } = {},
): Promise<PostMessageResult> {
  if (!await isVerifiedCustomerAccount(db, customerId)) {
    throw new ForbiddenError("Verify your phone or email to message the store.");
  }
  const subject = normalizeConversationSubject(input.subject);
  if (!subject.ok) {
    throw new ValidationError(subject.reason === "too_long"
      ? `Keep the subject under ${CONVERSATION_LIMITS.subjectLength} characters.`
      : "Add a short subject.");
  }
  const body = normalizeConversationBody(input.body);
  if (!body.ok) {
    throw new ValidationError(body.reason === "too_long"
      ? `Messages can be up to ${CONVERSATION_LIMITS.bodyLength} characters.`
      : "Write a message first.");
  }
  const topic = input.topic == null || input.topic === "" ? null : chosenConversationTopic(await readConversationTopics(db), input.topic);
  const clientMessageKey = input.clientMessageKey?.trim() || null;
  if (clientMessageKey) {
    const existing = await db
      .select({ conversationId: conversationMessages.conversationId, messageId: conversationMessages.id, seq: conversationMessages.seq })
      .from(conversationMessages)
      .innerJoin(conversations, eq(conversations.id, conversationMessages.conversationId))
      .where(and(
        eq(conversations.customerId, customerId),
        eq(conversations.subjectType, "store"),
        eq(conversationMessages.clientMessageKey, clientMessageKey),
      ))
      .get();
    if (existing) return { ...existing, created: false };
  }

  const open = await db
    .select({ count: sql<number>`count(*)` })
    .from(conversations)
    .where(and(
      eq(conversations.customerId, customerId),
      eq(conversations.subjectType, "store"),
      ne(conversations.status, "closed"),
    ))
    .get();
  if (Number(open?.count ?? 0) >= CONVERSATION_LIMITS.openStoreThreadsPerAccount) {
    throw new ConflictError("You already have several open conversations. Continue one of them instead.");
  }

  const id = newConversationId();
  const now = nowSeconds();
  const plan = planConversationAppend(db, { id, lastSeq: 0 }, [{
    kind: "message",
    visibility: "public",
    authorType: "customer",
    authorCustomerId: customerId,
    body: body.value,
    clientMessageKey,
    readBy: ["customer"],
  }], { notify: true });
  await db.batch([
    db.insert(conversations).values({
      id,
      subjectType: "store",
      customerId,
      subject: subject.value,
      topic,
      status: "open",
      createdAt: now,
      updatedAt: sql`unixepoch()`,
    }),
    ...plan.statements,
  ] as BatchStatements);
  await sendConversationNotifications(options.send, plan.outboxIds);
  const [posted] = plan.lines;
  return { conversationId: id, messageId: posted!.id, seq: posted!.seq, created: true };
}

// ─────────────────────────────────────────
// Reading messages
// ─────────────────────────────────────────

function parseEventData(value: string | null): Record<string, unknown> | null {
  if (!value) return null;
  try {
    const parsed = JSON.parse(value) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

async function readMessagePage(
  db: Database,
  conversationId: string,
  options: { beforeSeq?: number; afterSeq?: number; aroundSeq?: number; publicOnly: boolean; withAuthorNames: boolean; /** Staff read what came with a chat channel's lines. */ channelFiles?: boolean },
): Promise<{ messages: ConversationMessageRecord[]; hasMore: boolean; hasNewer: boolean }> {
  const forward = options.afterSeq !== undefined || options.aroundSeq !== undefined;
  const conditions: SQL[] = [eq(conversationMessages.conversationId, conversationId)];
  if (options.aroundSeq !== undefined) conditions.push(gt(conversationMessages.seq, Math.max(0, options.aroundSeq - 25)));
  if (options.beforeSeq && options.beforeSeq > 0) conditions.push(lt(conversationMessages.seq, options.beforeSeq));
  if (options.afterSeq !== undefined) conditions.push(gt(conversationMessages.seq, options.afterSeq));
  if (options.publicOnly) conditions.push(eq(conversationMessages.visibility, "public"));
  const rows = await db
    .select()
    .from(conversationMessages)
    .where(and(...conditions))
    .orderBy(forward ? asc(conversationMessages.seq) : desc(conversationMessages.seq))
    .limit(CONVERSATION_LIMITS.pageSize + 1)
    .all();
  const overflow = rows.length > CONVERSATION_LIMITS.pageSize;
  const page = rows.slice(0, CONVERSATION_LIMITS.pageSize);
  if (!forward) page.reverse();
  if (page.length === 0) return { messages: [], hasMore: false, hasNewer: false };
  const older = forward && page[0]!.seq > 1
    ? await db.select({ id: conversationMessages.id }).from(conversationMessages).where(and(
      eq(conversationMessages.conversationId, conversationId),
      lt(conversationMessages.seq, page[0]!.seq),
      options.publicOnly ? eq(conversationMessages.visibility, "public") : undefined,
    )).limit(1).get()
    : undefined;

  const attachments = await db
    .select({
      id: conversationAttachments.id,
      messageId: conversationAttachments.messageId,
      mediaType: conversationAttachments.mediaType,
      sizeBytes: conversationAttachments.sizeBytes,
      width: conversationAttachments.width,
      height: conversationAttachments.height,
    })
    .from(conversationAttachments)
    .where(inArray(conversationAttachments.messageId, page.map((row) => row.id)))
    .orderBy(asc(conversationAttachments.attachedAt), asc(conversationAttachments.id))
    .all();
  const byMessage = new Map<string, ConversationAttachmentView[]>();
  for (const { messageId, ...attachment } of attachments) {
    if (!messageId) continue;
    const list = byMessage.get(messageId) ?? [];
    list.push(attachment);
    byMessage.set(messageId, list);
  }

  const channel = options.channelFiles ? await readChannelLines(db, page.map((row) => row.id)) : null;

  const names = new Map<string, string>();
  if (options.withAuthorNames) {
    const userIds = [...new Set(page.map((row) => row.authorUserId).filter((value): value is string => Boolean(value)))];
    if (userIds.length > 0) {
      const users = await db.select({ id: user.id, name: user.name }).from(user).where(inArray(user.id, userIds)).all();
      for (const row of users) names.set(row.id, row.name);
    }
  }

  return {
    hasMore: !forward ? overflow : Boolean(older),
    hasNewer: forward && overflow,
    messages: page.map((row) => ({
      id: row.id,
      seq: row.seq,
      kind: row.kind,
      visibility: row.visibility,
      authorType: row.authorType,
      authorUserId: options.withAuthorNames ? row.authorUserId : null,
      authorName: row.authorUserId ? names.get(row.authorUserId) ?? null : null,
      // A line that is only its files says so by showing them.
      body: row.body !== null && channel?.get(row.id)?.filesBody === row.body ? null : row.body,
      eventKind: row.eventKind,
      eventData: parseEventData(row.eventData),
      createdAt: row.createdAt,
      attachments: [...(byMessage.get(row.id) ?? []), ...(channel?.get(row.id)?.photos ?? [])],
      ...(channel?.get(row.id)?.files.length ? { channelFiles: channel.get(row.id)!.files } : {}),
      ...(channel?.get(row.id)?.delivery ? { delivery: channel.get(row.id)!.delivery! } : {}),
      ...(options.withAuthorNames && row.authorAppId ? { authorAppId: row.authorAppId } : {}),
    })),
  };
}

async function buyerUnreadCounts(db: Database, threadIds: readonly string[]): Promise<Map<string, number>> {
  const counts = new Map<string, number>();
  if (threadIds.length === 0) return counts;
  const rows = await db
    .select({ conversationId: conversationMessages.conversationId, count: sql<number>`count(*)` })
    .from(conversationMessages)
    .innerJoin(conversations, eq(conversations.id, conversationMessages.conversationId))
    .where(and(
      inArray(conversationMessages.conversationId, [...threadIds]),
      eq(conversationMessages.visibility, "public"),
      sql`${conversationMessages.seq} > ${conversations.customerReadSeq}`,
      // The buyer's own lines are never unread.
      inArray(conversationMessages.authorType, ["staff", "system"]),
    ))
    .groupBy(conversationMessages.conversationId)
    .all();
  for (const row of rows) counts.set(row.conversationId, Number(row.count) || 0);
  return counts;
}

/** Each order's number (null for an order without one): the reader formats it in its own digits. */
async function orderNumbersById(db: Database, orderIds: readonly string[]): Promise<Map<string, number | null>> {
  const result = new Map<string, number | null>();
  const ids = [...new Set(orderIds)];
  for (const chunk of chunkForD1(ids)) {
    const rows = await db.select({ id: orders.id, orderNumber: orders.orderNumber }).from(orders)
      .where(inArray(orders.id, chunk)).all();
    for (const row of rows) result.set(row.id, row.orderNumber ?? null);
  }
  return result;
}

/** A read marker only moves forward and never past the last line (portable SQL, no scalar max/min). */
function advanceMarker(column: typeof conversations.staffReadSeq | typeof conversations.customerReadSeq, target: number): SQL {
  return sql`CASE WHEN ${target} > ${conversations.lastSeq} THEN ${conversations.lastSeq} WHEN ${target} > ${column} THEN ${target} ELSE ${column} END`;
}

/** The buyer's view of one thread: public lines only (C4). */
export async function getBuyerThread(
  db: Database,
  thread: ThreadRow,
  options: { beforeSeq?: number; afterSeq?: number } = {},
): Promise<BuyerConversationThread> {
  if (options.beforeSeq !== undefined && options.afterSeq !== undefined) throw new ValidationError("Choose one message page direction.");
  if (options.afterSeq !== undefined && (!Number.isSafeInteger(options.afterSeq) || options.afterSeq < 0)) throw new ValidationError("Invalid message page position.");
  const [page, unread, numbers] = await Promise.all([
    options.afterSeq !== undefined && options.afterSeq >= thread.lastSeq
      ? Promise.resolve({ messages: [], hasMore: false, hasNewer: false })
      : readMessagePage(db, thread.id, { ...options, publicOnly: true, withAuthorNames: false }),
    buyerUnreadCounts(db, [thread.id]),
    orderNumbersById(db, thread.orderId ? [thread.orderId] : []),
  ]);
  return {
    id: thread.id,
    subjectType: thread.subjectType,
    subject: thread.subject,
    topic: thread.topic,
    orderId: thread.orderId,
    orderNumber: thread.orderId ? numbers.get(thread.orderId) ?? null : null,
    status: thread.status,
    lastMessageAt: thread.lastMessageAt,
    unread: unread.get(thread.id) ?? 0,
    lastSeq: thread.lastSeq,
    readSeq: thread.customerReadSeq,
    messages: projectMessagesForBuyer(page.messages),
    hasMore: page.hasMore,
    hasNewer: page.hasNewer,
  };
}

export interface BuyerThreadCursor {
  lastMessageAt: number;
  id: string;
}

export function encodeConversationCursor(cursor: BuyerThreadCursor | null): string | null {
  return cursor ? `${cursor.lastMessageAt}.${cursor.id}` : null;
}

export function decodeConversationCursor(value: string | null | undefined): BuyerThreadCursor | null {
  if (!value) return null;
  const match = /^(\d{1,12})\.(cnv_[A-Za-z0-9_-]{8,64})$/.exec(value);
  if (!match) throw new ValidationError("Invalid cursor");
  return { lastMessageAt: Number(match[1]), id: match[2]! };
}

function keysetAfter(cursor: BuyerThreadCursor | null): SQL | undefined {
  if (!cursor) return undefined;
  return or(
    lt(conversations.lastMessageAt, cursor.lastMessageAt),
    and(eq(conversations.lastMessageAt, cursor.lastMessageAt), lt(conversations.id, cursor.id)),
  );
}

/**
 * Store threads and every order-scoped thread (order, warranty_claim, review)
 * of orders the account owns, newest first.
 */
export async function listBuyerThreads(
  db: Database,
  customerId: string,
  options: { cursor?: string | null } = {},
): Promise<{ items: BuyerConversationSummary[]; nextCursor: string | null }> {
  const cursor = decodeConversationCursor(options.cursor);
  const rows = await db
    .select()
    .from(conversations)
    .where(and(await buyerThreadsCondition(db, customerId), keysetAfter(cursor)))
    .orderBy(desc(conversations.lastMessageAt), desc(conversations.id))
    .limit(BUYER_LIST_PAGE_SIZE + 1)
    .all();
  const page = rows.slice(0, BUYER_LIST_PAGE_SIZE);
  const [unread, numbers] = await Promise.all([
    buyerUnreadCounts(db, page.map((row) => row.id)),
    orderNumbersById(db, page.flatMap((row) => row.orderId ? [row.orderId] : [])),
  ]);
  const last = page.at(-1);
  return {
    items: page.map((row) => ({
      id: row.id,
      subjectType: row.subjectType,
      subject: row.subject,
      topic: row.topic,
      orderId: row.orderId,
      orderNumber: row.orderId ? numbers.get(row.orderId) ?? null : null,
      status: row.status,
      lastMessageAt: row.lastMessageAt,
      unread: unread.get(row.id) ?? 0,
    })),
    nextCursor: rows.length > BUYER_LIST_PAGE_SIZE && last?.lastMessageAt
      ? encodeConversationCursor({ lastMessageAt: last.lastMessageAt, id: last.id })
      : null,
  };
}

/**
 * The buyer's threads: their store threads (a verified account only) and
 * every order-scoped thread of orders the account owns, once a line exists.
 */
async function buyerThreadsCondition(db: Database, customerId: string): Promise<SQL> {
  // `buyer_account_id` (kept by triggers, 0225) is the store thread's customer
  // or the live order's owner, so this walks the buyer's threads through
  // `conversations_buyer_account_idx`, never their orders.
  const verified = await isVerifiedCustomerAccount(db, customerId);
  return and(
    eq(conversations.buyerAccountId, customerId),
    isNotNull(conversations.lastMessageAt),
    verified ? undefined : ne(conversations.subjectType, "store"),
  )!;
}

/**
 * The account summary's conversation counts in one read of the buyer's
 * threads: unread public store lines (the Inbox badge) and the threads that
 * are not closed. Both cost the buyer's threads, never their orders.
 */
export async function readBuyerInboxCounts(db: Database, customerId: string): Promise<{ unread: number; open: number }> {
  const threads = await buyerThreadsCondition(db, customerId);
  const [unread, open] = await db.batch([
    db.select({ count: sql<number>`count(*)` })
      .from(conversationMessages)
      .innerJoin(conversations, eq(conversations.id, conversationMessages.conversationId))
      .where(and(
        threads,
        eq(conversationMessages.visibility, "public"),
        sql`${conversationMessages.seq} > ${conversations.customerReadSeq}`,
        inArray(conversationMessages.authorType, ["staff", "system"]),
      )),
    db.select({ count: sql<number>`count(*)` }).from(conversations).where(and(threads, ne(conversations.status, "closed"))),
  ] as unknown as BatchStatements) as unknown as [Array<{ count: number }>, Array<{ count: number }>];
  return { unread: Number(unread[0]?.count ?? 0), open: Number(open[0]?.count ?? 0) };
}

/**
 * The buyer closes their own conversation (`close`, by the buyer): it leaves
 * the account's open count and the staff inbox's open view, and their next
 * message reopens it. Closing a closed thread changes nothing.
 */
export async function closeBuyerThread(db: Database, thread: ThreadRow): Promise<ThreadRow> {
  const move = conversationStatusMove("close");
  const now = nowSeconds();
  const rows = await db.update(conversations).set({
    status: move.to,
    closedAt: now,
    version: sql`${conversations.version} + 1`,
    updatedAt: sql`unixepoch()`,
  }).where(and(eq(conversations.id, thread.id), inArray(conversations.status, [...move.from])))
    .returning();
  if (rows[0]) return rows[0];
  const current = await readThread(db, thread.id);
  if (!current) throw new NotFoundError("Conversation not found");
  if (current.status === "closed") return current;
  throw new StateConflictError(CONVERSATION_MACHINE, current.status, "close");
}

/**
 * The buyer saw everything up to `seq`. The marker skips past internal notes
 * and events that follow, so staff-only lines never keep a thread unread.
 */
export async function markBuyerRead(db: Database, thread: ThreadRow, seq: number): Promise<number> {
  if (!Number.isInteger(seq) || seq < 0) throw new ValidationError("Invalid read position");
  const upTo = Math.min(seq, thread.lastSeq);
  const nextVisible = await db
    .select({ seq: sql<number | null>`min(${conversationMessages.seq})` })
    .from(conversationMessages)
    .where(and(
      eq(conversationMessages.conversationId, thread.id),
      gt(conversationMessages.seq, upTo),
      eq(conversationMessages.visibility, "public"),
    ))
    .get();
  const target = nextVisible?.seq ? Number(nextVisible.seq) - 1 : thread.lastSeq;
  if (target <= thread.customerReadSeq) return thread.customerReadSeq;
  await db.update(conversations)
    .set({ customerReadSeq: advanceMarker(conversations.customerReadSeq, target) })
    .where(eq(conversations.id, thread.id));
  return target;
}

// ─────────────────────────────────────────
// Staff inbox
// ─────────────────────────────────────────

export interface StaffInboxFilters {
  status?: ConversationStatus | "all";
  assignee?: "me" | "none" | string;
  subjectType?: ConversationSubjectType;
  /** One of the merchant's topic keys: only threads the buyer gave that topic. */
  topic?: string;
  q?: string;
  cursor?: string | null;
  unread?: boolean;
  sort?: "latest" | "waiting_longest";
}

async function staffSummaries(db: Database, rows: Array<{
  thread: ThreadRow;
  orderNumber: number | null;
  orderCustomerName: string | null;
  customerName: string | null;
  assigneeName: string | null;
  assigneeEligible: boolean;
}>): Promise<StaffConversationSummary[]> {
  if (rows.length === 0) return [];
  const unreadMessages = alias(conversationMessages, "unread_message");
  const previews = await db
    .select({
      conversationId: conversationMessages.conversationId,
      kind: conversationMessages.kind,
      visibility: conversationMessages.visibility,
      body: conversationMessages.body,
      delivery: conversationChannelMessages.status,
      unread: sql<number>`(SELECT count(*) FROM ${conversationMessages} AS unread_message WHERE ${staffUnreadMessageCondition(unreadMessages)})`,
    })
    .from(conversationMessages)
    .innerJoin(conversations, and(
      eq(conversations.id, conversationMessages.conversationId),
      eq(conversations.lastSeq, conversationMessages.seq),
    ))
    .leftJoin(conversationChannelMessages, eq(conversationChannelMessages.messageId, conversationMessages.id))
    .where(inArray(conversationMessages.conversationId, rows.map((row) => row.thread.id)))
    .all();
  const previewById = new Map(previews.map((row) => [
    row.conversationId,
    {
      preview: row.kind === "message" && row.body ? row.body.replace(/\s+/g, " ").trim().slice(0, PREVIEW_LENGTH) : null,
      visibility: row.visibility,
      failed: row.delivery === "failed",
      unread: Number(row.unread),
    },
  ]));
  return rows.map(({ thread, orderNumber, orderCustomerName, customerName, assigneeName, assigneeEligible }) => ({
    id: thread.id,
    subjectType: thread.subjectType,
    subjectId: thread.subjectId,
    subject: thread.subject,
    topic: thread.topic,
    status: thread.status,
    orderId: thread.orderId,
    orderNumber: thread.orderId ? orderNumber ?? null : null,
    customerId: thread.customerId,
    customerName: customerName ?? orderCustomerName ?? null,
    assigneeUserId: thread.assigneeUserId,
    assigneeName,
    assigneeEligible: Boolean(assigneeEligible),
    lastMessageAt: thread.lastMessageAt,
    lastAuthorType: thread.lastAuthorType,
    preview: previewById.get(thread.id)?.preview ?? null,
    lastMessageVisibility: previewById.get(thread.id)?.visibility ?? null,
    lastMessageFailed: previewById.get(thread.id)?.failed ?? false,
    unread: previewById.get(thread.id)?.unread ?? 0,
    version: thread.version,
    channel: thread.channel,
  }));
}

const staffRowSelect = {
  thread: conversations,
  orderNumber: orders.orderNumber,
  orderCustomerName: orders.customerName,
  customerName: customers.name,
  assigneeName: user.name,
  assigneeEligible: sql<boolean>`${staffPermissionSql(conversations.assigneeUserId, "conversations.reply")}`,
};

/** One keyset page (25) of the staff inbox, newest activity first. */
export async function listStaffInbox(
  db: Database,
  userId: string,
  filters: StaffInboxFilters = {},
): Promise<{ items: StaffConversationSummary[]; nextCursor: string | null }> {
  const cursor = decodeConversationCursor(filters.cursor);
  const conditions: Array<SQL | undefined> = [isNotNull(conversations.lastMessageAt), keysetAfter(cursor)];
  const status = filters.status ?? "open";
  if (status !== "all") conditions.push(eq(conversations.status, status));
  if (filters.assignee === "me") conditions.push(eq(conversations.assigneeUserId, userId));
  else if (filters.assignee === "none") conditions.push(isNull(conversations.assigneeUserId));
  else if (filters.assignee) conditions.push(eq(conversations.assigneeUserId, filters.assignee));
  if (filters.subjectType) conditions.push(eq(conversations.subjectType, filters.subjectType));
  if (filters.topic) conditions.push(eq(conversations.topic, filters.topic));
  const q = filters.q?.trim().slice(0, 100);
  if (q) {
    const number = parseOrderNumberSearch(q);
    conditions.push(or(
      ...(number ? [eq(orders.orderNumber, number)] : []),
      containsText(conversations.subject, q),
      containsText(orders.customerName, q),
      containsText(customers.name, q),
    ));
  }

  const rows = await db
    .select(staffRowSelect)
    .from(conversations)
    .leftJoin(orders, eq(orders.id, conversations.orderId))
    .leftJoin(customers, eq(customers.id, conversations.customerId))
    .leftJoin(user, eq(user.id, conversations.assigneeUserId))
    .where(and(...conditions))
    .orderBy(desc(conversations.lastMessageAt), desc(conversations.id))
    .limit(INBOX_PAGE_SIZE + 1)
    .all();
  const page = rows.slice(0, INBOX_PAGE_SIZE);
  const last = page.at(-1)?.thread;
  return {
    items: await staffSummaries(db, page),
    nextCursor: rows.length > INBOX_PAGE_SIZE && last?.lastMessageAt
      ? encodeConversationCursor({ lastMessageAt: last.lastMessageAt, id: last.id })
      : null,
  };
}

/** How many conversations one search of the inbox looks through before it hands back a cursor. */
const INBOX_SEARCH_WINDOW = 2000;

/** One page of the staff inbox. A search looks through a bounded window, so one without a match never reads the whole history. */
export async function queryStaffInbox(db: Database, userId: string, filters: StaffInboxFilters = {}) {
  const cursor = decodeConversationCursor(filters.cursor);
  const oldest = filters.sort === "waiting_longest";
  const conditions: Array<SQL | undefined> = [isNotNull(conversations.lastMessageAt)];
  if (cursor) conditions.push(oldest
    ? or(gt(conversations.lastMessageAt, cursor.lastMessageAt), and(eq(conversations.lastMessageAt, cursor.lastMessageAt), gt(conversations.id, cursor.id)))
    : keysetAfter(cursor));
  const status = filters.status ?? "open";
  if (status !== "all") conditions.push(eq(conversations.status, status));
  if (filters.assignee === "me") conditions.push(eq(conversations.assigneeUserId, userId));
  else if (filters.assignee === "none") conditions.push(isNull(conversations.assigneeUserId));
  else if (filters.assignee) conditions.push(eq(conversations.assigneeUserId, filters.assignee));
  if (filters.subjectType) conditions.push(eq(conversations.subjectType, filters.subjectType));
  if (filters.topic) conditions.push(eq(conversations.topic, filters.topic));
  const q = filters.q?.normalize("NFC").trim();
  if (q && [...q].length > 100) throw new ValidationError("Search with up to 100 characters.");
  const number = q ? parseOrderNumberSearch(q) : null;
  const searchMatch = q ? or(
    ...(number ? [eq(orders.orderNumber, number)] : []),
    containsText(conversations.subject, q), containsText(orders.customerName, q), containsText(customers.name, q),
    conversationBodySearchCondition(conversations.id, q),
  )! : sql`1 = 1`;
  const unreadMessages = alias(conversationMessages, "unread_message");
  const unreadMatch = filters.unread === undefined ? sql`1 = 1`
    : sql`(${filters.unread ? sql`EXISTS` : sql`NOT EXISTS`} (SELECT 1 FROM ${conversationMessages} AS unread_message WHERE ${staffUnreadMessageCondition(unreadMessages)}))`;
  // Without a search every row matches: the page is all there is to read.
  const windowSize = q || filters.unread !== undefined ? INBOX_SEARCH_WINDOW : INBOX_PAGE_SIZE;
  const rows = await db.select({ ...staffRowSelect, matches: sql<boolean>`(${searchMatch}) AND (${unreadMatch})` })
    .from(conversations).leftJoin(orders, eq(orders.id, conversations.orderId))
    .leftJoin(customers, eq(customers.id, conversations.customerId)).leftJoin(user, eq(user.id, conversations.assigneeUserId))
    .where(and(...conditions))
    .orderBy(oldest ? asc(conversations.lastMessageAt) : desc(conversations.lastMessageAt), oldest ? asc(conversations.id) : desc(conversations.id))
    .limit(windowSize + 1).all();
  const window = rows.slice(0, windowSize);
  const selected: typeof rows = [];
  let scanned = 0;
  for (const row of window) {
    scanned += 1;
    if (row.matches) selected.push(row);
    if (selected.length === INBOX_PAGE_SIZE) break;
  }
  const hasContinuation = scanned < window.length || rows.length > windowSize;
  const last = window[scanned - 1]?.thread;
  return {
    items: await staffSummaries(db, selected),
    nextCursor: hasContinuation && last?.lastMessageAt ? encodeConversationCursor({ lastMessageAt: last.lastMessageAt, id: last.id }) : null,
    scanExhausted: !hasContinuation,
    scanned,
  };
}

/** Eligible names only; permissions are checked again inside the assignment write. */
export async function listConversationAssignees(db: Database, cursor?: string) {
  const rows = await db.select({ id: user.id, name: user.name }).from(user)
    .where(and(staffPermissionSql(user.id, "conversations.reply"), cursor ? gt(user.id, cursor) : undefined))
    .orderBy(asc(user.id)).limit(51).all();
  const items = rows.slice(0, 50);
  return { items, nextCursor: rows.length > 50 ? items.at(-1)!.id : null };
}

export async function getStaffInboxSummary(db: Database, userId: string): Promise<StaffInboxSummary> {
  const mine = alias(conversationInboxCounts, "mine_inbox_counts");
  const row = await db
    .select({
      unread: conversationInboxCounts.unread,
      open: conversationInboxCounts.open,
      mineOpen: sql<number>`coalesce(${mine.open}, 0)`,
      unassignedOpen: conversationInboxCounts.unassignedOpen,
    })
    .from(conversationInboxCounts)
    .leftJoin(mine, eq(mine.scope, `u:${userId}`))
    .where(eq(conversationInboxCounts.scope, "*"))
    .get();
  if (!row) throw new Error("Conversation inbox counters are not initialized");
  return {
    unread: Number(row.unread),
    open: Number(row.open),
    mineOpen: Number(row.mineOpen),
    unassignedOpen: Number(row.unassignedOpen),
  };
}

/** A thread with internal notes, order context and the order's cases (staff only). */
export async function getStaffThread(
  db: Database,
  conversationId: string,
  options: { beforeSeq?: number; aroundSeq?: number } = {},
): Promise<StaffConversationThread> {
  const row = await db
    .select(staffRowSelect)
    .from(conversations)
    .leftJoin(orders, eq(orders.id, conversations.orderId))
    .leftJoin(customers, eq(customers.id, conversations.customerId))
    .leftJoin(user, eq(user.id, conversations.assigneeUserId))
    .where(eq(conversations.id, conversationId))
    .get();
  if (!row) throw new NotFoundError("Conversation not found");
  return buildStaffThread(db, row, options);
}

/** The order's thread for the order page, or null when nobody has written yet. */
export async function getStaffOrderThread(
  db: Database,
  orderId: string,
  options: { beforeSeq?: number; aroundSeq?: number } = {},
): Promise<StaffConversationThread | null> {
  const row = await db
    .select(staffRowSelect)
    .from(conversations)
    .leftJoin(orders, eq(orders.id, conversations.orderId))
    .leftJoin(customers, eq(customers.id, conversations.customerId))
    .leftJoin(user, eq(user.id, conversations.assigneeUserId))
    .where(and(eq(conversations.orderId, orderId), eq(conversations.subjectType, "order")))
    .get();
  return row ? buildStaffThread(db, row, options) : null;
}

async function buildStaffThread(
  db: Database,
  row: {
    thread: ThreadRow;
    orderNumber: number | null;
    orderCustomerName: string | null;
    customerName: string | null;
    assigneeName: string | null;
  assigneeEligible: boolean;
  },
  options: { beforeSeq?: number; aroundSeq?: number },
): Promise<StaffConversationThread> {
  const { thread } = row;
  const [[summary], page, order, cases, contact] = await Promise.all([
    staffSummaries(db, [row]),
    readMessagePage(db, thread.id, { beforeSeq: options.beforeSeq, aroundSeq: options.aroundSeq, publicOnly: false, withAuthorNames: true, channelFiles: thread.channel !== null }),
    thread.orderId
      ? db.select({
        id: orders.id,
        orderNumber: orders.orderNumber,
        status: orders.status,
        paymentStatus: orders.paymentStatus,
        totalAmountMinor: orders.totalAmountMinor,
        currencyCode: orders.currencyCode,
        createdAt: sql<number | null>`CAST(${orders.createdAt} AS INTEGER)`,
      }).from(orders).where(eq(orders.id, thread.orderId)).get()
      : Promise.resolve(undefined),
    thread.orderId ? listOrderSupportRequests(db, thread.orderId) : Promise.resolve([]),
    thread.channel ? readChannelContact(db, thread.id) : Promise.resolve(null),
  ]);
  return {
    ...summary!,
    channelProviderId: contact?.providerId ?? null,
    lastSeq: thread.lastSeq,
    staffReadSeq: thread.staffReadSeq,
    customerReadSeq: thread.customerReadSeq,
    messages: page.messages,
    hasMore: page.hasMore,
    hasNewer: page.hasNewer,
    order: order
      ? {
        id: order.id,
        orderNumber: order.orderNumber ?? null,
        status: order.status,
        paymentStatus: order.paymentStatus,
        totalAmountMinor: order.totalAmountMinor,
        currencyCode: order.currencyCode ?? null,
        createdAt: order.createdAt,
      }
      : null,
    cases: cases.map((request) => ({
      id: request.id,
      type: request.type,
      status: request.status,
      label: request.label,
      active: request.active,
      returnId: request.returnId,
    })),
  };
}

export async function markStaffRead(db: Database, conversationId: string, seq: number): Promise<void> {
  if (!Number.isInteger(seq) || seq < 0) throw new ValidationError("Invalid read position");
  await db.update(conversations)
    .set({ staffReadSeq: advanceMarker(conversations.staffReadSeq, seq) })
    .where(eq(conversations.id, conversationId));
}

/** The code of a write based on a thread version that is no longer the thread's. */
const CONVERSATION_REVISION_CONFLICT = "conversation_revision_conflict";

export interface ThreadUpdate {
  /** The thread's `version` the change was based on. */
  version: number;
  status?: ConversationStatus;
  assigneeUserId?: string | null;
  /** One of the merchant's topic keys, or null for none. */
  topic?: string | null;
}

/** The dashboard's change of a thread, and the thread after it. */
export async function updateStaffThread(db: Database, conversationId: string, input: ThreadUpdate): Promise<StaffConversationThread> {
  await writeStaffThread(db, conversationId, input);
  return getStaffThread(db, conversationId);
}

/** Status, assignment and topic, guarded by the thread version they were based on: staff's and apps' one writer. */
export async function writeStaffThread(db: Database, conversationId: string, input: ThreadUpdate): Promise<void> {
  const now = nowSeconds();
  // A status is written only as the staff move to it, from the move's sources.
  const move = input.status ? conversationStatusMove(staffStatusMove(input.status)) : null;
  const assigning = input.assigneeUserId !== undefined;
  const topic = input.topic ? chosenConversationTopic(await readConversationTopics(db), input.topic) : input.topic;
  const rows = await db.update(conversations).set({
    ...(move ? {
      status: sql`CASE WHEN ${inArray(conversations.status, [...move.from])} THEN ${move.to} ELSE ${conversations.status} END`,
      closedAt: move.to === "closed"
        ? sql`CASE WHEN ${conversations.status} = 'closed' THEN ${conversations.closedAt} ELSE ${now} END`
        : null,
    } : {}),
    ...(assigning ? { assigneeUserId: input.assigneeUserId } : {}),
    ...(topic !== undefined ? { topic } : {}),
    version: sql`${conversations.version} + 1`,
    updatedAt: sql`unixepoch()`,
  }).where(and(
    eq(conversations.id, conversationId),
    eq(conversations.version, input.version),
    // With nothing else to write the move is alone: a thread already in its target is not touched.
    move && !assigning && topic === undefined ? inArray(conversations.status, [...move.from]) : undefined,
    input.assigneeUserId ? staffPermissionSql(sql`${input.assigneeUserId}`, "conversations.reply") : undefined,
  )).returning({ id: conversations.id });
  if (rows.length === 0) {
    const exists = await readThread(db, conversationId);
    if (!exists) throw new NotFoundError("Conversation not found");
    if (exists.version !== input.version) throw staleThread();
    // Beside the version, an assignment waits only for the teammate's right to reply.
    if (input.assigneeUserId) throw new ValidationError("Choose an active teammate who can reply to conversations.");
    if (move && exists.status === move.to) return;
    if (move && !move.from.includes(exists.status)) {
      throw new StateConflictError(CONVERSATION_MACHINE, exists.status, staffStatusMove(input.status!));
    }
    throw staleThread();
  }
}

const staleThread = () => new ConflictError("Someone else changed this conversation. Refresh and try again.", undefined, CONVERSATION_REVISION_CONFLICT);
