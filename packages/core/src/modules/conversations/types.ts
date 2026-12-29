// Conversation views shared by the API, the dashboard inbox and the storefront
// thread panel. Pure types: no database imports.

import type {
  ConversationAuthorType,
  ConversationMessageKind,
  ConversationMessageVisibility,
  ConversationStatus,
  ConversationSubjectType,
  ConversationProductCard,
  ReplyFailureCode,
} from "@scalius/shared/conversation";

export interface ConversationAttachmentView {
  id: string;
  mediaType: string;
  sizeBytes: number;
  width: number | null;
  height: number | null;
}

/**
 * Something a buyer sent on a chat channel that the thread names in words: a
 * photo the store does not have (yet), or a kind it does not keep.
 */
export interface ChannelFileView {
  /** `image`, `video`, `audio`, `file`, `sticker` or `location`. */
  kind: string;
  /** The file's own name, when the channel gave one. */
  name: string | null;
  /** `on_its_way`: being fetched, or tried again; `not_kept`: given up, `reason` says why; `on_channel`: only there. */
  state: "on_its_way" | "not_kept" | "on_channel";
  reason: "too_large" | "not_a_photo" | "unavailable" | "daily_limit" | null;
}

/** A chat reply of the store that is not out: still being tried (`waiting`), or over (`failed`, with why). */
export interface ChannelDeliveryView {
  state: "waiting" | "failed";
  reason: ReplyFailureCode | null;
}

/** One stored line: everything a staff view may show. */
export interface ConversationMessageRecord {
  products?: ConversationProductCard[];
  id: string;
  seq: number;
  kind: ConversationMessageKind;
  visibility: ConversationMessageVisibility;
  authorType: ConversationAuthorType;
  authorUserId: string | null;
  authorName: string | null;
  body: string | null;
  eventKind: string | null;
  eventData: Record<string, unknown> | null;
  createdAt: number;
  attachments: ConversationAttachmentView[];
  /** What came with a chat-channel line and is not among `attachments`; absent when nothing did. */
  channelFiles?: ChannelFileView[];
  /** A chat reply that did not go, or not yet; absent on every other line. */
  delivery?: ChannelDeliveryView;
  /** The app that wrote a staff line (staff views only); `authorUserId` is who approved it. */
  authorAppId?: string;
}

/** A line as a buyer sees it: public only, no staff identity beyond "the store". */
export interface BuyerConversationMessage {
  products?: ConversationProductCard[];
  id: string;
  seq: number;
  kind: ConversationMessageKind;
  /** `buyer` for the buyer's own lines, `store` for staff replies, `system` for events. */
  from: "buyer" | "store" | "system";
  body: string | null;
  eventKind: string | null;
  eventData: Record<string, unknown> | null;
  createdAt: number;
  attachments: ConversationAttachmentView[];
}

export interface BuyerConversationSummary {
  id: string;
  subjectType: ConversationSubjectType;
  subject: string | null;
  /** The merchant topic the buyer chose (its key), or null. */
  topic: string | null;
  orderId: string | null;
  /** The order's number, unformatted: the reader writes it in its own digits (`formatOrderNumberIn`). */
  orderNumber: number | null;
  status: ConversationStatus;
  lastMessageAt: number | null;
  unread: number;
}

export interface BuyerConversationThread extends BuyerConversationSummary {
  lastSeq: number;
  readSeq: number;
  messages: BuyerConversationMessage[];
  /** More (older) messages exist before the first one returned. */
  hasMore: boolean;
  /** More newer public lines after an incremental page; absent on older API versions. */
  hasNewer?: boolean;
}

export interface StaffConversationSummary {
  id: string;
  subjectType: ConversationSubjectType;
  /** The review or warranty claim a Wave B thread is about; null for order and store threads. */
  subjectId: string | null;
  subject: string | null;
  /** The merchant topic the buyer chose (its key), or null. */
  topic: string | null;
  status: ConversationStatus;
  orderId: string | null;
  orderNumber: number | null;
  customerId: string | null;
  customerName: string | null;
  assigneeUserId: string | null;
  assigneeName: string | null;
  assigneeEligible: boolean;
  lastMessageAt: number | null;
  lastAuthorType: ConversationAuthorType | null;
  /** The last line's text, trimmed for the list; null for events and attachment-only lines. */
  preview: string | null;
  lastMessageVisibility: ConversationMessageVisibility | null;
  /** The newest line is a chat reply that did not reach the buyer. */
  lastMessageFailed: boolean;
  unread: number;
  version: number;
  /** The chat channel of a channel thread (`whatsapp`, … or an app's own `<app id>:<key>`); null otherwise. */
  channel: string | null;
}

export interface StaffConversationCase {
  id: string;
  type: string;
  status: string;
  label: string;
  active: boolean;
  returnId: string | null;
}

export interface StaffConversationThread extends StaffConversationSummary {
  hasNewer?: boolean;
  lastSeq: number;
  staffReadSeq: number;
  customerReadSeq: number;
  messages: ConversationMessageRecord[];
  hasMore: boolean;
  /** Order context for the rail; null for store threads. */
  order: {
    id: string;
    orderNumber: number | null;
    status: string;
    paymentStatus: string;
    totalAmountMinor: number;
    currencyCode: string | null;
    createdAt: number | null;
  } | null;
  /** The order's support-request cases, newest first. */
  cases: StaffConversationCase[];
  /** The messaging app provider a chat-channel thread's replies go out through; null on every other thread. */
  channelProviderId: string | null;
}

export interface StaffInboxSummary {
  /** Incoming public message lines after the staff marker, across all thread statuses. */
  unread: number;
  open: number;
  mineOpen: number;
  unassignedOpen: number;
}

/** Who is posting or reading, as resolved by the route (never from the body). */
export type ConversationActor =
  | { kind: "customer"; customerId: string }
  | { kind: "guest_receipt"; orderId: string }
  | { kind: "staff"; userId: string };
