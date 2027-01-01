// Pure presentation rules for conversations: titles, list previews, event
// lines and author names. Shared by the inbox and the order page card.
import { isErasedText } from "@scalius/shared/customer-erasure";
import { shownText } from "~/lib/erased-text";
import { CONVERSATION_LIMITS } from "@scalius/shared/conversation";
import { formatOrderNumber } from "~/lib/order-number";
import { hasMessage } from "~/i18n";
import { inboxMessages, type InboxMessageKey } from "~/i18n/inbox";
import type { StaffMessage } from "~/lib/api-query-options/inbox";
import { staffActor, type Actor } from "~/lib/actor";

type T = (key: InboxMessageKey, vars?: Record<string, string | number>) => string;

export interface ThreadTitleSource {
  subjectType: string;
  subject: string | null;
  /** Unformatted: written in the dashboard's digits here. */
  orderNumber: number | null;
  orderId?: string | null;
  /** A chat thread's channel (`whatsapp`, … or an app's own `<app id>:<key>`) and an app channel's name. */
  channel?: string | null;
  channelName?: string | null;
}

const BUILT_IN_CHANNELS = new Set(["whatsapp", "messenger", "instagram", "telegram", "viber"]);

/** A chat channel's name: a built-in from the catalog, an app's own as its manifest names it. */
export function channelLabel(t: T, channel: string, channelName: string | null | undefined): string {
  if (BUILT_IN_CHANNELS.has(channel)) return t(`channel.${channel}` as InboxMessageKey);
  return channelName?.trim() || t("channel.app");
}

/** "Order #1057" for order threads, "WhatsApp chat" for chat threads, the subject for store threads. */
export function threadTitle(t: T, thread: ThreadTitleSource): string {
  if (thread.subjectType === "order" && thread.orderNumber) return t("orderThread", { number: formatOrderNumber(thread.orderNumber, thread.orderId ?? "") });
  if (thread.channel) return t("channelThread", { channel: channelLabel(t, thread.channel, thread.channelName) });
  return thread.subject?.trim() || t("storeThread");
}

/** A thread's topic as staff see it: every name the merchant gave it (`labels` by two-letter language). */
export interface TopicSource {
  key: string;
  label: string | null;
  labels: Record<string, string>;
}

/** The topic in the dashboard's language: its name there, else the merchant's first name, else its key (a removed topic). */
export function topicName(topic: TopicSource | null | undefined, locale: string): string | null {
  if (!topic) return null;
  return topic.labels[locale]?.trim() || topic.label?.trim() || topic.key;
}

/** "Order #1057 · Warranty": the thread's title and, when the buyer chose one, its topic. */
export function threadTitleWithTopic(t: T, thread: ThreadTitleSource & { topic?: TopicSource | null }, locale: string): string {
  const topic = topicName(thread.topic, locale);
  return topic ? `${threadTitle(t, thread)} · ${topic}` : threadTitle(t, thread);
}

/** A chat line that is only its files is stored by their kinds (`[image, video]`): staff read what they are. */
function previewText(t: T, preview: string): string {
  if (isErasedText(preview)) return t("erasedMessage");
  const kinds = /^\[([a-z]+(?:, [a-z]+)*)\]$/.exec(preview)?.[1]?.split(", ");
  return kinds?.every((kind) => hasMessage(inboxMessages, `file.${kind}`)) ? kinds.map((kind) => t(`file.${kind}` as "file.file")).join(", ") : preview;
}

/** The list's second line: the last text, or who acted last when it was an event or an image. */
export function threadPreview(
  t: T,
  item: { preview: string | null; lastAuthorType: string | null; lastMessageVisibility?: string | null; lastMessageFailed?: boolean },
): string {
  if (item.preview) {
    const body = previewText(t, item.preview);
    if (item.lastMessageFailed) return t("failedPreview", { body });
    return item.lastMessageVisibility === "internal" ? t("notePreview", { body }) : item.lastAuthorType === "staff" ? t("teamPreview", { body }) : body;
  }
  switch (item.lastAuthorType) {
    case "customer":
    case "guest_receipt":
    case "staff":
    case "system":
      return t(`last.${item.lastAuthorType}`);
    default:
      return "";
  }
}

/** What came with a chat line and is no picture here: what it is, and where staff find it. */
export function channelFileText(t: T, file: NonNullable<StaffMessage["channelFiles"]>[number], channel: string): string {
  if (file.state === "on_its_way") return t("file.onItsWay");
  if (file.state === "not_kept") return t(`file.${file.reason ?? "unavailable"}`, { channel, count: CONVERSATION_LIMITS.chatPhotosPerDay });
  const kind = t(hasMessage(inboxMessages, `file.${file.kind}`) ? `file.${file.kind}` as "file.file" : "file.file");
  return t("file.onChannel", { kind: file.name ? `${kind} (${file.name})` : kind, channel });
}

/** Under a chat reply the customer does not have: what happened and what to do. */
export function deliveryText(t: T, delivery: NonNullable<StaffMessage["delivery"]>, channel: string): string {
  return t(delivery.state === "waiting" ? "delivery.waiting" : `delivery.${delivery.reason ?? "undelivered"}`, { channel });
}

export interface EventSource {
  eventKind: string | null;
  eventData: Record<string, unknown> | null;
}

/**
 * One system line: a case submitted or its status changing. `requestLabel`
 * and `statusLabel` come from the order catalogs so the words match the
 * order page.
 */
export function eventText(
  t: T,
  event: EventSource,
  labels: { request: (type: string) => string; status: (status: string) => string },
): string {
  const data = event.eventData ?? {};
  const type = typeof data.type === "string" ? data.type : "";
  if (event.eventKind === "support_request_submitted") {
    return t("event.support_request_submitted", { request: labels.request(type) });
  }
  if (event.eventKind === "support_request_status") {
    const status = typeof data.toStatus === "string" ? data.toStatus : "";
    return t("event.support_request_status", { request: labels.request(type), status: labels.status(status) });
  }
  return t("event.other");
}

/** Who wrote a store line: the app that did, else the colleague (`staffActor`); null for everyone else's. */
export function lineActor(message: { authorType: string; authorName: string | null; authorAppId?: string }): Actor | null {
  if (message.authorType !== "staff") return null;
  return message.authorAppId ? { kind: "app", appId: message.authorAppId } : staffActor(message.authorName);
}

/** `actorText` words a colleague (`useActorText`): their name, or "Former admin" for a removed account. */
export function authorName(
  t: T,
  message: { authorType: string; authorUserId: string | null; authorName: string | null; authorAppId?: string },
  currentUserId: string | null,
  customerName: string | null,
  actorText: (actor: Actor) => string,
): string {
  const actor = lineActor(message);
  if (actor) return currentUserId && message.authorUserId === currentUserId && !message.authorAppId ? t("you") : actorText(actor);
  if (message.authorType === "customer" || message.authorType === "guest_receipt") {
    return buyerName(t, customerName);
  }
  return "";
}

/** Who a thread is with; a customer whose personal data was erased by that word, never by the stored mark. */
export function buyerName(t: T, customerName: string | null): string {
  return shownText(customerName, t("erasedCustomer"))?.trim() || t("unknownCustomer");
}

/** Initials for the avatar: first letters of the first two words, never splitting a Bangla cluster. */
export function initials(name: string): string {
  const words = name.trim().split(/\s+/).filter(Boolean).slice(0, 2);
  const segmenter = typeof Intl !== "undefined" && "Segmenter" in Intl
    ? new Intl.Segmenter(undefined, { granularity: "grapheme" })
    : null;
  return words
    .map((word) => (segmenter ? segmenter.segment(word)[Symbol.iterator]().next().value?.segment ?? "" : word.charAt(0)))
    .join("")
    .toUpperCase();
}

export const MAX_BODY_LENGTH = 5_000;
export const MAX_IMAGES = 3;
const IMAGE_TYPES = new Set(["image/jpeg", "image/png", "image/webp"]);

export type ImageRejection = "attachTooMany" | "attachTooBig" | "attachType";

/** Which picked files may be uploaded next to `alreadyAttached` (at most `max` on one message), and why the rest can't. */
export function acceptImages(files: readonly File[], alreadyAttached: number, max = MAX_IMAGES): { accepted: File[]; rejection: ImageRejection | null } {
  const accepted: File[] = [];
  let rejection: ImageRejection | null = null;
  for (const file of files) {
    if (!IMAGE_TYPES.has(file.type)) {
      rejection ??= "attachType";
      continue;
    }
    if (file.size > CONVERSATION_LIMITS.chosenPhotoBytes) {
      rejection ??= "attachTooBig";
      continue;
    }
    if (alreadyAttached + accepted.length >= max) {
      rejection ??= "attachTooMany";
      continue;
    }
    accepted.push(file);
  }
  return { accepted, rejection };
}
