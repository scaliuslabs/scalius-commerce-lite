// OpenAPI schemas for conversation threads (Wave A §6). Buyer shapes never
// carry internal notes or staff identity (C4); staff shapes do.
import { z } from "@hono/zod-openapi";
import { characterText } from "./text";
import { CONVERSATION_LIMITS, CONVERSATION_TOPIC_LIMITS, REPLY_FAILURE_CODES } from "@scalius/shared/conversation";
import { protectedField as pii } from "./protected";
import { buyerText } from "@scalius/shared/buyer-text";

export const conversationIdSchema = z.string().regex(/^cnv_[A-Za-z0-9_-]{8,64}$/);
export const conversationAttachmentIdSchema = z.string().regex(/^att_[A-Za-z0-9_-]{8,64}$/);
const conversationStatusSchema = z.enum(["open", "pending", "closed"]);
const subjectTypeSchema = z.enum(["order", "store", "warranty_claim", "review"]);
const authorTypeSchema = z.enum(["customer", "guest_receipt", "staff", "system"]);

const conversationAttachmentSchema = z.object({
  id: z.string(),
  mediaType: z.string(),
  sizeBytes: z.number().int(),
  width: z.number().int().nullable(),
  height: z.number().int().nullable(),
});

const eventDataSchema = z.record(z.string(), z.unknown()).nullable();

export const conversationProductReferenceSchema = z.object({
  productId: z.string().trim().regex(/^[A-Za-z0-9_-]{1,128}$/),
  skuId: z.string().trim().regex(/^[A-Za-z0-9_-]{1,128}$/),
}).strict();
const conversationProductCardSchema = conversationProductReferenceSchema.extend({
  title: z.string(), variantLabel: z.string().nullable(),
  status: z.enum(["available", "sold_out", "unavailable"]),
  price: z.object({ amount: z.number(), currency: z.string() }).nullable(),
  imageUrl: z.string().nullable(), pdpUrl: z.string().nullable(),
});
const cartShareLineSchema = conversationProductReferenceSchema.extend({ quantity: z.number().int().min(1).max(99) }).strict();
export const cartShareSchema = z.object({
  lines: z.array(cartShareLineSchema), sharedAt: z.number().int(), withdrawnAt: z.number().int().nullable(),
  version: z.number().int().positive(), products: z.array(conversationProductCardSchema).optional(),
});
export const cartSharePutBodySchema = z.object({ lines: z.array(cartShareLineSchema).max(990), expectedVersion: z.number().int().nonnegative() }).strict();
export const cartShareDeleteBodySchema = z.object({ expectedVersion: z.number().int().positive() }).strict();

const buyerConversationMessageSchema = z.object({
  products: z.array(conversationProductCardSchema).optional(),
  id: z.string(),
  seq: z.number().int(),
  kind: z.enum(["message", "event"]),
  from: z.enum(["buyer", "store", "system"]),
  body: buyerText(z.string().nullable()),
  eventKind: z.string().nullable(),
  eventData: eventDataSchema,
  createdAt: z.number().int(),
  attachments: z.array(conversationAttachmentSchema),
});

/**
 * The merchant's topic a conversation is about: its key, and its name in the
 * page's language while the merchant still lists it (null once removed, and
 * on a poll that found nothing new: the reader has the name already).
 */
const conversationTopicViewSchema = z.object({
  key: z.string(),
  label: z.string().nullable(),
});

/** One of the merchant's conversation topics a buyer may choose (`topic` on a new conversation or a first message). */
export const conversationTopicSchema = z.object({
  key: z.string(),
  label: z.string(),
}).openapi("ConversationTopic");

export const buyerConversationSummarySchema = z.object({
  id: z.string(),
  subjectType: subjectTypeSchema,
  subject: buyerText(z.string().nullable()),
  topic: conversationTopicViewSchema.nullable(),
  orderId: z.string().nullable(),
  orderNumber: z.number().int().nullable().openapi({ description: "The order's number, unformatted: the reader writes it (#1001, #১০০১ in Bangla)." }),
  status: conversationStatusSchema,
  lastMessageAt: z.number().int().nullable(),
  unread: z.number().int(),
});

export const buyerConversationThreadSchema = buyerConversationSummarySchema.extend({
  lastSeq: z.number().int(),
  readSeq: z.number().int(),
  messages: z.array(buyerConversationMessageSchema),
  hasMore: z.boolean(),
  hasNewer: z.boolean().optional(),
  cartShare: cartShareSchema.nullable().optional(),
});

/**
 * A thread's topic for staff: its key, the merchant's default name (null once
 * the topic is removed) and its names in the store's other languages by
 * two-letter code, so the dashboard names it in its own language.
 */
const staffConversationTopicSchema = z.object({
  key: z.string(),
  label: z.string().nullable(),
  labels: z.record(z.string(), z.string()),
});

/** One of the merchant's topics with every name it has: the inbox's topic filter. */
export const staffTopicOptionSchema = z.object({
  key: z.string(),
  label: z.string(),
  labels: z.record(z.string(), z.string()),
});

export const staffConversationSummarySchema = z.object({
  id: z.string(),
  subjectType: subjectTypeSchema,
  subjectId: z.string().nullable(),
  subject: buyerText(z.string().nullable()),
  /** The merchant topic the buyer chose, named in every language it has, or null. */
  topic: staffConversationTopicSchema.nullable(),
  status: conversationStatusSchema,
  orderId: z.string().nullable(),
  orderNumber: z.number().int().nullable().openapi({ description: "The order's number, unformatted: the reader writes it (#1001, #১০০১ in Bangla)." }),
  customerId: z.string().nullable(),
  customerName: pii("name", z.string().nullable()),
  assigneeUserId: z.string().nullable(),
  assigneeName: z.string().nullable(),
  assigneeEligible: z.boolean(),
  lastMessageAt: z.number().int().nullable(),
  lastAuthorType: authorTypeSchema.nullable(),
  preview: buyerText(z.string().nullable()),
  lastMessageVisibility: z.enum(["public", "internal"]).nullable(),
  /** The newest line is a chat reply that did not reach the buyer. */
  lastMessageFailed: z.boolean(),
  unread: z.number().int(),
  version: z.number().int(),
  /** A chat thread's channel: a built-in (`whatsapp`, …) or an app's own `<app id>:<key>`; null otherwise. */
  channel: z.string().nullable(),
  /** An app's own channel's name, from its manifest (the dashboard names built-ins itself); null otherwise. */
  channelName: z.string().nullable(),
});

/** What came with a chat-channel line and is not a picture here: a photo on its way or not kept, or a kind that stays on the channel. */
const channelFileSchema = z.object({
  kind: z.string().openapi({ description: "image, video, audio, file, sticker or location." }),
  name: z.string().nullable(),
  state: z.enum(["on_its_way", "not_kept", "on_channel"]),
  reason: z.enum(["too_large", "not_a_photo", "unavailable", "daily_limit"]).nullable(),
});

const staffConversationMessageSchema = z.object({
  products: z.array(conversationProductCardSchema).optional(),
  id: z.string(),
  seq: z.number().int(),
  kind: z.enum(["message", "event"]),
  visibility: z.enum(["public", "internal"]),
  authorType: authorTypeSchema,
  authorUserId: z.string().nullable(),
  authorName: buyerText(z.string().nullable()),
  body: buyerText(z.string().nullable()),
  eventKind: z.string().nullable(),
  eventData: eventDataSchema,
  createdAt: z.number().int(),
  attachments: z.array(conversationAttachmentSchema),
  channelFiles: z.array(channelFileSchema).optional(),
  /** A chat reply of the store the buyer does not have: still being tried, or failed and why. Absent when it went. */
  delivery: z.object({
    state: z.enum(["waiting", "failed"]),
    reason: z.enum(REPLY_FAILURE_CODES).nullable(),
  }).optional(),
  /** The app that wrote the line, with `authorUserId`'s approval; absent when a person did. */
  authorAppId: z.string().optional(),
});

export const staffConversationThreadSchema = staffConversationSummarySchema.extend({
  /** A reply here may carry photos: always in the store's own threads, in a chat only when its app takes them (one a message). */
  sendsPhotos: z.boolean(),
  lastSeq: z.number().int(),
  staffReadSeq: z.number().int(),
  customerReadSeq: z.number().int(),
  messages: z.array(staffConversationMessageSchema),
  hasMore: z.boolean(),
  hasNewer: z.boolean().optional(),
  order: z.object({
    id: z.string(),
    orderNumber: z.number().int().nullable().openapi({ description: "The order's number, unformatted: the reader writes it (#1001, #১০০১ in Bangla)." }),
    status: z.string(),
    paymentStatus: z.string(),
    totalAmountMinor: z.number().int(),
    currencyCode: z.string().nullable(),
    createdAt: z.number().int().nullable(),
  }).nullable(),
  cases: z.array(z.object({
    id: z.string(),
    type: z.string(),
    status: z.string(),
    label: z.string(),
    active: z.boolean(),
    returnId: z.string().nullable(),
  })),
});

export const clientMessageKeySchema = z.string().trim().min(1).max(CONVERSATION_LIMITS.clientMessageKeyLength);

/** A buyer post: text, an idempotency key and up to three staged images. No contact fields (§4.3). */
export const conversationTopicKeySchema = z.string().trim().max(CONVERSATION_TOPIC_LIMITS.keyLength).nullable().optional()
  .openapi({ description: "One of the store's topic keys (`topics` on the conversation list). Set once: a conversation that has a topic keeps it." });

export const buyerPostBodySchema = z.object({
  body: characterText(CONVERSATION_LIMITS.bodyLength),
  topic: conversationTopicKeySchema,
  clientMessageKey: clientMessageKeySchema,
  attachmentIds: z.array(conversationAttachmentIdSchema).max(CONVERSATION_LIMITS.attachmentsPerMessage).optional(),
}).strict();

export const readBodySchema = z.object({ seq: z.number().int().nonnegative() }).strict();

const beforeSeqQuerySchema = z.object({
  beforeSeq: z.coerce.number().int().positive().optional(),
});

export const staffMessagePageQuerySchema = beforeSeqQuerySchema.extend({
  aroundSeq: z.coerce.number().int().positive().optional(),
}).refine((value) => value.beforeSeq === undefined || value.aroundSeq === undefined, { message: "Choose beforeSeq or aroundSeq, not both." });

/** Catch up in bounded ascending pages; a read never acknowledges messages. */
export const buyerMessagePageQuerySchema = beforeSeqQuerySchema.extend({
  afterSeq: z.coerce.number().int().nonnegative().optional(),
  presence: z.string().max(16).optional().openapi({ description: "The page's presence (`bn-bd`): the topic is named in its language." }),
}).refine((value) => value.beforeSeq === undefined || value.afterSeq === undefined, {
  message: "Choose beforeSeq or afterSeq, not both.",
});

export const attachmentUploadResponseSchema = z.object({
  attachmentId: z.string(),
  conversationId: z.string(),
  mediaType: z.string(),
  sizeBytes: z.number().int(),
  width: z.number().int().nullable(),
  height: z.number().int().nullable(),
});

const photoBytes = { schema: z.string().openapi({ format: "binary" }) };
/** What a stored photo is served as: the type its row names. */
export const attachmentPhotoContent = { "image/webp": photoBytes, "image/jpeg": photoBytes };
/** Staff also open what a chat channel brought, a PNG too. */
export const staffAttachmentPhotoContent = { ...attachmentPhotoContent, "image/png": photoBytes };

/** Multipart form: `file` plus the thread (`conversationId`) or the order whose thread to use (`orderId`). */
export const attachmentUploadRequest = {
  content: {
    "multipart/form-data": {
      schema: z.object({
        file: z.any().openapi({ type: "string", format: "binary" }),
        conversationId: z.string().optional(),
        orderId: z.string().optional(),
      }),
    },
  },
};
