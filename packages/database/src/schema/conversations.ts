// Buyer<->store conversations (Wave A §4). One thread per subject; order
// threads derive buyer access from the order and carry no customer. Messages
// are append-only with a gap-free per-thread `seq`: a post advances
// `conversations.last_seq` by one (CAS on the old value) and inserts the
// message with the new value in the same batch. Vocabulary and limits live in
// `@scalius/shared/conversation`.

import { sqliteTable, text, integer, uniqueIndex, index, check, primaryKey } from "drizzle-orm/sqlite-core";
import type { InferSelectModel } from "drizzle-orm";
import { sql } from "drizzle-orm";
import { UNIX_NOW } from "./shared";
import { orders } from "./orders";
import { customers } from "./customers";
import { user } from "./auth";

export const conversations = sqliteTable("conversations", {
    /** `cnv_` + random; safe in buyer URLs. */
    id: text("id").primaryKey(),
    subjectType: text("subject_type", { enum: ["order", "store", "warranty_claim", "review"] }).notNull(),
    /** The claim or review a Wave B thread is about; null for order and store threads. */
    subjectId: text("subject_id"),
    orderId: text("order_id")
        .references(() => orders.id, { onDelete: "restrict" }),
    /** The verified account of a store thread; null on order threads. */
    customerId: text("customer_id")
        .references(() => customers.id, { onDelete: "set null" }),
    subject: text("subject"),
    /** open = needs staff, pending = waiting on the buyer, closed. */
    status: text("status", { enum: ["open", "pending", "closed"] }).notNull().default("open"),
    assigneeUserId: text("assignee_user_id")
        .references(() => user.id, { onDelete: "set null" }),
    lastSeq: integer("last_seq").notNull().default(0),
    customerReadSeq: integer("customer_read_seq").notNull().default(0),
    staffReadSeq: integer("staff_read_seq").notNull().default(0),
    lastMessageAt: integer("last_message_at"),
    lastAuthorType: text("last_author_type", { enum: ["customer", "guest_receipt", "staff", "system"] }),
    version: integer("version").notNull().default(1),
    createdAt: integer("created_at").notNull().default(UNIX_NOW),
    updatedAt: integer("updated_at").notNull().default(UNIX_NOW),
    closedAt: integer("closed_at"),
    /**
     * The chat channel of a thread a messaging app started (0202): `whatsapp`,
     * `messenger`, … (`MESSAGING_CHANNELS`), or an app's own channel
     * `<app id>:<key>` (0206); null for every storefront thread.
     * A channel thread is a store thread of the contact's customer that the
     * buyer never reads on the storefront: replies go out on the channel.
     */
    channel: text("channel"),
    /**
     * The account that reads this thread on the storefront (migration 0225),
     * kept by triggers: a storefront store thread's customer; an order-scoped
     * thread's order owner (`orders.account_owner_customer_id`) while the
     * order is live, null otherwise; null on a chat-channel thread. The
     * buyer's list, unread and open counts read it through
     * `conversations_buyer_account_idx`, so they cost the buyer's threads,
     * never their orders. No foreign key (a column added later cannot take
     * one with a delete action); application code never writes it.
     */
    buyerAccountId: text("buyer_account_id"),
    /**
     * The merchant's topic the buyer chose (`ConversationTopic.key`, its
     * grammar checked by the writer: a CHECK here would rebuild the table),
     * or null.
     */
    topic: text("topic"),
}, (table) => [
    uniqueIndex("conversations_order_thread_unique")
        .on(table.orderId)
        .where(sql`${table.subjectType} = 'order'`),
    uniqueIndex("conversations_subject_unique")
        .on(table.subjectType, table.subjectId)
        .where(sql`${table.subjectId} IS NOT NULL`),
    index("conversations_inbox_idx").on(table.status, sql`${table.lastMessageAt} DESC`, table.id),
    index("conversations_assignee_inbox_idx").on(table.assigneeUserId, table.status, sql`${table.lastMessageAt} DESC`),
    index("conversations_customer_idx")
        .on(table.customerId, sql`${table.lastMessageAt} DESC`)
        .where(sql`${table.customerId} IS NOT NULL`),
    index("conversations_buyer_account_idx")
        .on(table.buyerAccountId, sql`${table.lastMessageAt} DESC`, table.id)
        .where(sql`${table.buyerAccountId} IS NOT NULL`),
    index("conversations_order_idx")
        .on(table.orderId)
        .where(sql`${table.orderId} IS NOT NULL`),
    // The app inbox sync (`conversations.list`, 0202): (updatedAt, id) order.
    index("conversations_updated_idx").on(table.updatedAt, table.id),
    check("conversations_id_shape", sql`substr(${table.id}, 1, 4) = 'cnv_' AND length(${table.id}) BETWEEN 12 AND 68`),
    check("conversations_subject_type_check", sql`${table.subjectType} IN ('order', 'store', 'warranty_claim', 'review')`),
    check("conversations_status_check", sql`${table.status} IN ('open', 'pending', 'closed')`),
    check("conversations_owner_present", sql`${table.orderId} IS NOT NULL OR ${table.customerId} IS NOT NULL`),
    check("conversations_order_subject_shape", sql`${table.subjectType} <> 'order' OR ${table.orderId} IS NOT NULL`),
    check("conversations_subject_length", sql`${table.subject} IS NULL OR length(${table.subject}) BETWEEN 1 AND 120`),
    check("conversations_seq_bounds", sql`${table.customerReadSeq} >= 0 AND ${table.staffReadSeq} >= 0 AND ${table.lastSeq} >= ${table.customerReadSeq} AND ${table.lastSeq} >= ${table.staffReadSeq}`),
    check("conversations_last_author_type_check", sql`${table.lastAuthorType} IS NULL OR ${table.lastAuthorType} IN ('customer', 'guest_receipt', 'staff', 'system')`),
    check("conversations_version_positive", sql`${table.version} >= 1`),
    check("conversations_closed_shape", sql`(${table.status} = 'closed' AND ${table.closedAt} IS NOT NULL) OR (${table.status} <> 'closed' AND ${table.closedAt} IS NULL)`),
    // Triggers: conversations_seq_advance_guard (last_seq steps by one, only
    // after the previous message exists), conversations_identity_immutable,
    // conversations_delete_blocked.
]);

/** Transactional staff inbox totals; messages and conversation headers remain authoritative. */
export const conversationInboxCounts = sqliteTable("conversation_inbox_counts", {
    scope: text("scope").primaryKey().notNull(),
    unread: integer("unread").notNull().default(0),
    open: integer("open").notNull().default(0),
    unassignedOpen: integer("unassigned_open").notNull().default(0),
}, (table) => [
    check("conversation_inbox_counts_unread_nonnegative", sql`${table.unread} >= 0`),
    check("conversation_inbox_counts_open_nonnegative", sql`${table.open} >= 0`),
    check("conversation_inbox_counts_unassigned_nonnegative", sql`${table.unassignedOpen} >= 0`),
    check("conversation_inbox_counts_scope", sql`${table.scope} = '*' OR (substr(${table.scope}, 1, 2) = 'u:' AND ${table.unread} = 0 AND ${table.unassignedOpen} = 0)`),
]);

export const conversationMessages = sqliteTable("conversation_messages", {
    /** `msg_` + random. */
    id: text("id").primaryKey(),
    conversationId: text("conversation_id")
        .notNull()
        .references(() => conversations.id, { onDelete: "restrict" }),
    seq: integer("seq").notNull(),
    kind: text("kind", { enum: ["message", "event"] }).notNull(),
    /** internal = staff note, never in a buyer projection. */
    visibility: text("visibility", { enum: ["public", "internal"] }).notNull().default("public"),
    authorType: text("author_type", { enum: ["customer", "guest_receipt", "staff", "system"] }).notNull(),
    authorCustomerId: text("author_customer_id"),
    authorUserId: text("author_user_id"),
    body: text("body"),
    /** System line kind, e.g. a case submitted or its status changing. */
    eventKind: text("event_kind"),
    eventData: text("event_data"),
    /** Idempotency key of the post, unique per conversation. */
    clientMessageKey: text("client_message_key"),
    createdAt: integer("created_at").notNull().default(UNIX_NOW),
    /** The app that posted a staff line through the app API (0202); `author_user_id` is its approver. */
    authorAppId: text("author_app_id"),
}, (table) => [
    uniqueIndex("conversation_messages_conversation_seq_unique").on(table.conversationId, table.seq),
    uniqueIndex("conversation_messages_client_key_unique")
        .on(table.conversationId, table.clientMessageKey)
        .where(sql`${table.clientMessageKey} IS NOT NULL`),
    index("conversation_messages_conversation_created_idx").on(table.conversationId, table.createdAt),
    index("conversation_messages_public_seq_idx").on(table.conversationId, table.seq)
        .where(sql`${table.visibility} = 'public'`),
    check("conversation_messages_id_shape", sql`substr(${table.id}, 1, 4) = 'msg_' AND length(${table.id}) BETWEEN 12 AND 68`),
    check("conversation_messages_seq_positive", sql`${table.seq} >= 1`),
    check("conversation_messages_kind_check", sql`${table.kind} IN ('message', 'event')`),
    check("conversation_messages_visibility_check", sql`${table.visibility} IN ('public', 'internal')`),
    check("conversation_messages_author_type_check", sql`${table.authorType} IN ('customer', 'guest_receipt', 'staff', 'system')`),
    check("conversation_messages_author_shape", sql`(${table.authorType} <> 'customer' OR ${table.authorCustomerId} IS NOT NULL) AND (${table.authorType} <> 'staff' OR ${table.authorUserId} IS NOT NULL)`),
    check("conversation_messages_buyer_public", sql`${table.visibility} = 'public' OR ${table.authorType} IN ('staff', 'system')`),
    check("conversation_messages_body_shape", sql`(${table.kind} = 'message' AND ${table.body} IS NOT NULL AND length(trim(${table.body})) BETWEEN 1 AND 5000 AND ${table.eventKind} IS NULL) OR (${table.kind} = 'event' AND ${table.eventKind} IS NOT NULL AND length(${table.eventKind}) BETWEEN 1 AND 80 AND (${table.body} IS NULL OR length(${table.body}) <= 5000))`),
    check("conversation_messages_event_data_check", sql`${table.eventData} IS NULL OR (json_valid(${table.eventData}) AND length(${table.eventData}) <= 2000)`),
    check("conversation_messages_client_key_length", sql`${table.clientMessageKey} IS NULL OR length(${table.clientMessageKey}) BETWEEN 1 AND 200`),
    // Triggers: conversation_messages_seq_insert (seq = conversation last_seq),
    // conversation_messages_{update,delete}_blocked.
]);

export const conversationAttachments = sqliteTable("conversation_attachments", {
    /** `att_` + random. */
    id: text("id").primaryKey(),
    conversationId: text("conversation_id")
        .notNull()
        .references(() => conversations.id, { onDelete: "restrict" }),
    /** Null while uploaded but not yet attached; unattached rows are swept after an hour. */
    messageId: text("message_id")
        .references(() => conversationMessages.id, { onDelete: "restrict" }),
    uploaderType: text("uploader_type", { enum: ["customer", "guest_receipt", "staff"] }).notNull(),
    /** Customer id, receipt order id, or staff user id of the uploader. */
    uploaderRef: text("uploader_ref").notNull(),
    /** `private/conversations/<cnv>/<att>`: never served publicly. */
    r2Key: text("r2_key").notNull(),
    /** What the type was called while every photo was WebP; its CHECK cannot change in place. Never read; goes when the table is next rebuilt. */
    oldMediaType: text("_old_media_type").notNull().default("image/webp"),
    sizeBytes: integer("size_bytes").notNull(),
    width: integer("width"),
    height: integer("height"),
    sha256: text("sha256").notNull(),
    createdAt: integer("created_at").notNull().default(UNIX_NOW),
    attachedAt: integer("attached_at"),
    /** Read from the photo's bytes: WebP, or the JPEG of a browser that cannot make WebP (every iPhone's). */
    mediaType: text("media_type", { enum: ["image/webp", "image/jpeg"] }).notNull().default("image/webp"),
}, (table) => [
    uniqueIndex("conversation_attachments_r2_key_unique").on(table.r2Key),
    index("conversation_attachments_message_idx").on(table.messageId),
    index("conversation_attachments_conversation_idx").on(table.conversationId),
    index("conversation_attachments_orphan_idx")
        .on(table.createdAt)
        .where(sql`${table.messageId} IS NULL`),
    check("conversation_attachments_id_shape", sql`substr(${table.id}, 1, 4) = 'att_' AND length(${table.id}) BETWEEN 12 AND 68`),
    check("conversation_attachments_uploader_type_check", sql`${table.uploaderType} IN ('customer', 'guest_receipt', 'staff')`),
    check("conversation_attachments_uploader_ref_length", sql`length(${table.uploaderRef}) BETWEEN 1 AND 200`),
    check("conversation_attachments_r2_key_private", sql`substr(${table.r2Key}, 1, 22) = 'private/conversations/' AND length(${table.r2Key}) <= 200`),
    check("conversation_attachments_media_type_check", sql`${table.oldMediaType} = 'image/webp'`),
    check("conversation_attachments_photo_type_check", sql`${table.mediaType} IN ('image/webp', 'image/jpeg')`),
    check("conversation_attachments_size_bounds", sql`${table.sizeBytes} BETWEEN 1 AND 5242880`),
    check("conversation_attachments_dimensions_positive", sql`(${table.width} IS NULL OR ${table.width} > 0) AND (${table.height} IS NULL OR ${table.height} > 0)`),
    check("conversation_attachments_sha256_shape", sql`length(${table.sha256}) = 64`),
    check("conversation_attachments_attach_shape", sql`(${table.messageId} IS NULL AND ${table.attachedAt} IS NULL) OR (${table.messageId} IS NOT NULL AND ${table.attachedAt} IS NOT NULL)`),
    // Triggers: conversation_attachments_attach_guard (attach once, same
    // thread, at most three per message), conversation_attachments_delete_guard.
]);

export type Conversation = InferSelectModel<typeof conversations>;
export type ConversationMessage = InferSelectModel<typeof conversationMessages>;
export type ConversationAttachment = InferSelectModel<typeof conversationAttachments>;

/** Merchant-owned composer templates; choosing one never sends it. */
export const conversationSavedReplies = sqliteTable("conversation_saved_replies", {
    id: text("id").primaryKey(),
    title: text("title").notNull(),
    body: text("body").notNull(),
    mode: text("mode", { enum: ["reply", "note"] }).notNull(),
    createdBy: text("created_by").references(() => user.id, { onDelete: "set null" }),
    updatedBy: text("updated_by").references(() => user.id, { onDelete: "set null" }),
    archivedAt: integer("archived_at"),
    createdAt: integer("created_at").notNull().default(UNIX_NOW),
    updatedAt: integer("updated_at").notNull().default(UNIX_NOW),
    version: integer("version").notNull().default(1),
}, (table) => [
    index("conversation_saved_replies_all_idx").on(table.archivedAt, sql`${table.updatedAt} DESC`, sql`${table.id} DESC`),
    index("conversation_saved_replies_list_idx").on(table.archivedAt, table.mode, sql`${table.updatedAt} DESC`, table.id),
    check("conversation_saved_replies_title_length", sql`length(trim(${table.title})) BETWEEN 1 AND 80`),
    check("conversation_saved_replies_body_length", sql`length(trim(${table.body})) BETWEEN 1 AND 5000`),
    check("conversation_saved_replies_mode", sql`${table.mode} IN ('reply', 'note')`),
    check("conversation_saved_replies_version", sql`${table.version} > 0`),
]);

/** Explicit buyer consent snapshot. Withdrawal leaves a versioned empty tombstone. */
export const conversationCartShares = sqliteTable("conversation_cart_shares", {
    conversationId: text("conversation_id").primaryKey().references(() => conversations.id, { onDelete: "restrict" }),
    linesJson: text("lines_json").notNull(),
    sharedAt: integer("shared_at").notNull(),
    withdrawnAt: integer("withdrawn_at"),
    version: integer("version").notNull().default(1),
}, (table) => [
    check("conversation_cart_shares_lines", sql`json_valid(${table.linesJson}) AND length(${table.linesJson}) <= 120000`),
    check("conversation_cart_shares_version", sql`${table.version} > 0`),
    check("conversation_cart_shares_withdrawn_empty", sql`${table.withdrawnAt} IS NULL OR ${table.linesJson} = '[]'`),
]);

/** Portable prefix index; immutable messages make indexed terms append-only. */
export const conversationSearchTerms = sqliteTable("conversation_search_terms", {
    conversationId: text("conversation_id").notNull().references(() => conversations.id, { onDelete: "restrict" }),
    messageId: text("message_id").notNull().references(() => conversationMessages.id, { onDelete: "restrict" }),
    seq: integer("seq").notNull(),
    term: text("term").notNull(),
}, (table) => [
    primaryKey({ columns: [table.conversationId, table.term, table.messageId] }),
    index("conversation_search_terms_message_idx").on(table.conversationId, table.seq, table.term),
    check("conversation_search_terms_length", sql`length(${table.term}) BETWEEN 2 AND 32`),
]);

/**
 * The contact of a channel thread (0202): one row per `conversations.channel`
 * thread, unique by channel and contact, so an inbound message finds its
 * thread whichever app delivered it. `contact_key` is the address replies go
 * to (E.164 on WhatsApp and Viber, the channel's own id otherwise); it and
 * `contact_name` are buyer contact data. `provider_id` is the messaging app
 * provider that last delivered from the contact: replies go out through it.
 */
export const conversationChannelContacts = sqliteTable("conversation_channel_contacts", {
    conversationId: text("conversation_id").primaryKey()
        .references(() => conversations.id, { onDelete: "restrict" }),
    channel: text("channel").notNull(),
    contactKey: text("contact_key").notNull(),
    contactName: text("contact_name"),
    providerId: text("provider_id").notNull(),
    lastInboundAt: integer("last_inbound_at"),
    createdAt: integer("created_at").notNull().default(UNIX_NOW),
    updatedAt: integer("updated_at").notNull().default(UNIX_NOW),
}, (table) => [
    uniqueIndex("conversation_channel_contacts_contact_unique").on(table.channel, table.contactKey),
    // A built-in channel, or an app's own (0206): `<app id>:<key>`, delivered only by that app's providers.
    // `smallint`: PostgreSQL's substr takes an integer length, and the profile's instr answers bigint.
    check("conversation_channel_contacts_channel_check", sql`${table.channel} IN ('whatsapp', 'messenger', 'instagram', 'telegram', 'viber') OR (instr(${table.channel}, ':') > 1 AND length(${table.channel}) <= 64 AND substr(${table.channel}, 1, CAST(instr(${table.channel}, ':') AS smallint)) = substr(${table.providerId}, 1, CAST(instr(${table.providerId}, ':') AS smallint)))`),
    check("conversation_channel_contacts_key_length", sql`length(${table.contactKey}) BETWEEN 1 AND 128`),
    check("conversation_channel_contacts_name_length", sql`${table.contactName} IS NULL OR length(${table.contactName}) BETWEEN 1 AND 200`),
    check("conversation_channel_contacts_provider_shape", sql`instr(${table.providerId}, ':') > 1 AND length(${table.providerId}) <= 160`),
]);

/**
 * A channel thread's message as the channel knows it (0202). Inbound: the
 * provider's message id (unique per provider: a redelivery is applied once)
 * and its attachments as references (kind, media type, name, size, the
 * provider's media id or an https URL; the photos among them are kept by
 * `conversation_channel_photos`). Outbound: written
 * when the reply is handed to the provider, then moved by its receipts
 * (`sent` → `delivered` → `read`, or `failed`), never backwards.
 */
export const conversationChannelMessages = sqliteTable("conversation_channel_messages", {
    messageId: text("message_id").primaryKey()
        .references(() => conversationMessages.id, { onDelete: "restrict" }),
    conversationId: text("conversation_id").notNull()
        .references(() => conversations.id, { onDelete: "restrict" }),
    direction: text("direction", { enum: ["inbound", "outbound"] }).notNull(),
    providerId: text("provider_id").notNull(),
    providerMessageId: text("provider_message_id"),
    status: text("status", { enum: ["received", "pending", "sent", "delivered", "read", "failed"] }).notNull(),
    attachments: text("attachments"),
    /** A short, sanitized reason a send failed; never provider text with contact data. */
    failure: text("failure"),
    createdAt: integer("created_at").notNull().default(UNIX_NOW),
    updatedAt: integer("updated_at").notNull().default(UNIX_NOW),
}, (table) => [
    uniqueIndex("conversation_channel_messages_provider_unique")
        .on(table.providerId, table.providerMessageId)
        .where(sql`${table.providerMessageId} IS NOT NULL`),
    index("conversation_channel_messages_conversation_idx").on(table.conversationId),
    check("conversation_channel_messages_direction_check", sql`${table.direction} IN ('inbound', 'outbound')`),
    check("conversation_channel_messages_status_shape", sql`(${table.direction} = 'inbound' AND ${table.status} = 'received' AND ${table.providerMessageId} IS NOT NULL) OR (${table.direction} = 'outbound' AND ${table.status} IN ('pending', 'sent', 'delivered', 'read', 'failed'))`),
    check("conversation_channel_messages_provider_message_length", sql`${table.providerMessageId} IS NULL OR length(${table.providerMessageId}) BETWEEN 1 AND 256`),
    check("conversation_channel_messages_attachments_check", sql`${table.attachments} IS NULL OR (json_valid(${table.attachments}) AND length(${table.attachments}) <= 8000)`),
    check("conversation_channel_messages_failure_length", sql`${table.failure} IS NULL OR length(${table.failure}) BETWEEN 1 AND 300`),
]);

/** What became of a buyer's photo from a chat channel: on its way, kept, or given up (`last_error` says why). */
export const CHANNEL_PHOTO_STATUSES = ["pending", "fetching", "retrying", "kept", "given_up"] as const;

/**
 * The photos of a channel thread's inbound messages (0306), one row a photo,
 * written with its message: the store fetches each from the channel, checks
 * its bytes and keeps it at `private/conversations/<cnv>/<id>`
 * (`conversationAttachmentR2Key`), never public. The row is the photo's queue
 * entry and, once `kept`, its record; it exists before its object does, so
 * nothing is stored that no row leads to, and the keys refuse (restrict) to
 * lose the only name of a photo.
 */
export const conversationChannelPhotos = sqliteTable("conversation_channel_photos", {
    /** `att_` + random: staff open it as any photo of the thread. */
    id: text("id").primaryKey(),
    messageId: text("message_id").notNull()
        .references(() => conversationMessages.id, { onDelete: "restrict" }),
    conversationId: text("conversation_id").notNull()
        .references(() => conversations.id, { onDelete: "restrict" }),
    /** Which of the message's `attachments` it is. */
    position: integer("position").notNull(),
    status: text("status", { enum: CHANNEL_PHOTO_STATUSES }).notNull().default("pending"),
    attempts: integer("attempts").notNull().default(0),
    nextAttemptAt: integer("next_attempt_at").notNull().default(UNIX_NOW),
    claimId: text("claim_id"),
    claimExpiresAt: integer("claim_expires_at"),
    /** A short code (`too_large`, `not_a_photo`, …); never an address or the provider's words. */
    lastError: text("last_error"),
    keptAt: integer("kept_at"),
    /** Read from the photo's bytes, as its size is. */
    mediaType: text("media_type", { enum: ["image/webp", "image/jpeg", "image/png"] }),
    sizeBytes: integer("size_bytes"),
    width: integer("width"),
    height: integer("height"),
    createdAt: integer("created_at").notNull().default(UNIX_NOW),
    updatedAt: integer("updated_at").notNull().default(UNIX_NOW),
}, (table) => [
    uniqueIndex("conversation_channel_photos_message_unique").on(table.messageId, table.position),
    // A chat's photos of the last day (its daily limit), and all of them when their buyer goes.
    index("conversation_channel_photos_conversation_idx").on(table.conversationId, table.createdAt),
    index("conversation_channel_photos_due_idx").on(table.status, table.nextAttemptAt),
    index("conversation_channel_photos_claim_idx").on(table.status, table.claimExpiresAt),
    check("conversation_channel_photos_id_shape", sql`substr(${table.id}, 1, 4) = 'att_' AND length(${table.id}) BETWEEN 12 AND 68`),
    check("conversation_channel_photos_position_check", sql`${table.position} BETWEEN 0 AND 9`),
    check("conversation_channel_photos_status_check", sql`${table.status} IN ('pending', 'fetching', 'retrying', 'kept', 'given_up')`),
    check("conversation_channel_photos_kept_shape", sql`${table.status} <> 'kept' OR (${table.mediaType} IS NOT NULL AND ${table.sizeBytes} IS NOT NULL AND ${table.width} IS NOT NULL AND ${table.height} IS NOT NULL AND ${table.keptAt} IS NOT NULL)`),
    check("conversation_channel_photos_type_check", sql`${table.mediaType} IS NULL OR ${table.mediaType} IN ('image/webp', 'image/jpeg', 'image/png')`),
    check("conversation_channel_photos_size_bounds", sql`${table.sizeBytes} IS NULL OR ${table.sizeBytes} BETWEEN 1 AND 5242880`),
    check("conversation_channel_photos_dimensions_positive", sql`(${table.width} IS NULL OR ${table.width} > 0) AND (${table.height} IS NULL OR ${table.height} > 0)`),
    check("conversation_channel_photos_error_length", sql`${table.lastError} IS NULL OR length(${table.lastError}) <= 200`),
]);

export type ConversationChannelContact = InferSelectModel<typeof conversationChannelContacts>;
export type ConversationChannelMessage = InferSelectModel<typeof conversationChannelMessages>;
