// The event topics, their subscription filters and the delivery headers, without the
// fact schemas (events.ts): the webhook screens read these, and load no validator.

export const EVENT_TOPICS = [
  "order.created",
  "order.updated",
  "order.paid",
  "order.cancelled",
  "order.fulfilled",
  "order.refunded",
  "return.updated",
  "product.created",
  "product.updated",
  "product.deleted",
  "product.publication_changed",
  "variant.inventory_changed",
  "purchase_order.updated",
  "inventory_transfer.updated",
  "customer.created",
  "customer.updated",
  "customer.consent_changed",
  "fulfillment.created",
  "fulfillment.voided",
  "refund.created",
  "refund.updated",
  "shipment.updated",
  "payment.updated",
  "checkout.abandoned",
  "discount.created",
  "discount.updated",
  "discount.deleted",
  "discount.redeemed",
  "review.created",
  "review.updated",
  "gift_card.created",
  "gift_card.updated",
  "gift_card_transaction.created",
  "object.created",
  "object.updated",
  "object.deleted",
  "customer.erased",
  "conversation.message_received",
  "payout.created",
  "payout.updated",
  "payout.reversal_updated",
  "warranty.issued",
  "warranty.voided",
] as const;
export type EventTopic = (typeof EVENT_TOPICS)[number];

/** What an event is about; `resourceId` is that resource's id. */
export const EVENT_RESOURCE_TYPES = [
  "order",
  "return",
  "product",
  "variant",
  "customer",
  "purchase_order",
  "inventory_transfer",
  "fulfillment",
  "refund",
  "shipment",
  "payment",
  "checkout",
  "discount",
  "review",
  "gift_card",
  "gift_card_transaction",
  "object",
  "conversation",
  "payout",
  "warranty",
] as const;
export type EventResourceType = (typeof EVENT_RESOURCE_TYPES)[number];

/** Each topic's resource type: a topic's prefix names its resource. */
export const EVENT_TOPIC_RESOURCE: Readonly<Record<EventTopic, EventResourceType>> = {
  "order.created": "order",
  "order.updated": "order",
  "order.paid": "order",
  "order.cancelled": "order",
  "order.fulfilled": "order",
  "order.refunded": "order",
  "return.updated": "return",
  "product.created": "product",
  "product.updated": "product",
  "product.deleted": "product",
  "product.publication_changed": "product",
  "variant.inventory_changed": "variant",
  "purchase_order.updated": "purchase_order",
  "inventory_transfer.updated": "inventory_transfer",
  "customer.created": "customer",
  "customer.updated": "customer",
  "customer.consent_changed": "customer",
  "fulfillment.created": "fulfillment",
  "fulfillment.voided": "fulfillment",
  "refund.created": "refund",
  "refund.updated": "refund",
  "shipment.updated": "shipment",
  "payment.updated": "payment",
  "checkout.abandoned": "checkout",
  "discount.created": "discount",
  "discount.updated": "discount",
  "discount.deleted": "discount",
  "discount.redeemed": "discount",
  "review.created": "review",
  "review.updated": "review",
  "gift_card.created": "gift_card",
  "gift_card.updated": "gift_card",
  "gift_card_transaction.created": "gift_card_transaction",
  "object.created": "object",
  "object.updated": "object",
  "object.deleted": "object",
  "customer.erased": "customer",
  "conversation.message_received": "conversation",
  "payout.created": "payout",
  "payout.updated": "payout",
  "payout.reversal_updated": "payout",
  "warranty.issued": "warranty",
  "warranty.voided": "warranty",
};

export function isEventTopic(value: unknown): value is EventTopic {
  return typeof value === "string" && (EVENT_TOPICS as readonly string[]).includes(value);
}

export function isEventResourceType(value: unknown): value is EventResourceType {
  return typeof value === "string" && (EVENT_RESOURCE_TYPES as readonly string[]).includes(value);
}

// ── Subscription topic filters ────────────────────────────────────────────

/**
 * The most topic filters one webhook subscription lists: a fixed number, so
 * the catalogue growing (or a topic leaving it) never moves a subscription
 * schema's bound.
 */
export const WEBHOOK_TOPICS_MAX = 100;

/**
 * A subscription filter is an exact topic, a resource prefix (`order.*`) or
 * `*` (every topic). Prefixes are limited to the catalog's resource prefixes
 * so a typo never subscribes to nothing silently.
 */
export const EVENT_TOPIC_PREFIXES = [
  "order", "return", "product", "variant", "purchase_order", "inventory_transfer", "customer",
  "fulfillment", "refund", "shipment", "payment", "checkout", "discount", "review", "gift_card",
  "gift_card_transaction", "object", "conversation", "payout", "warranty",
] as const;
export type EventTopicPrefix = (typeof EVENT_TOPIC_PREFIXES)[number];
export type EventTopicFilter = EventTopic | `${EventTopicPrefix}.*` | "*";

export const EVENT_TOPIC_FILTERS: readonly EventTopicFilter[] = [
  "*",
  ...EVENT_TOPIC_PREFIXES.map((prefix) => `${prefix}.*` as const),
  ...EVENT_TOPICS,
];

export function isEventTopicFilter(value: unknown): value is EventTopicFilter {
  return typeof value === "string" && (EVENT_TOPIC_FILTERS as readonly string[]).includes(value);
}

export function topicMatchesFilter(topic: EventTopic, filter: string): boolean {
  if (filter === "*") return true;
  if (filter.endsWith(".*")) return topic.startsWith(filter.slice(0, -1));
  return topic === filter;
}

export function topicMatchesAnyFilter(topic: EventTopic, filters: readonly string[]): boolean {
  return filters.some((filter) => topicMatchesFilter(topic, filter));
}

/**
 * The one app an event is addressed to, or null for a store event every
 * subscriber of its topic receives. A payout is the business of the app that
 * sent it: `payout.*` reaches only that app (its event handlers and its own
 * webhook endpoints), never another app or a merchant endpoint.
 */
export function eventRecipientApp(topic: EventTopic, facts: unknown): string | null {
  if (!topic.startsWith("payout.")) return null;
  const appId = (facts as { appId?: unknown } | null)?.appId;
  // A payout event without its app reaches no one.
  return typeof appId === "string" && appId ? appId : "";
}

/**
 * Sorted, de-duplicated filters with exact topics already covered by a
 * prefix (or by `*`) removed. Returns null when any entry is not a filter.
 */
export function normalizeEventTopicFilters(values: readonly unknown[]): EventTopicFilter[] | null {
  if (!values.every(isEventTopicFilter)) return null;
  const unique = [...new Set(values as EventTopicFilter[])];
  if (unique.includes("*")) return ["*"];
  const prefixes = unique.filter((filter) => filter.endsWith(".*"));
  return unique
    .filter((filter) => filter.endsWith(".*") || !prefixes.some((prefix) => topicMatchesFilter(filter as EventTopic, prefix)))
    .sort((left, right) => EVENT_TOPIC_FILTERS.indexOf(left) - EVENT_TOPIC_FILTERS.indexOf(right));
}

/** The synthetic topic of a dashboard "Send test" delivery; not subscribable. */
export const WEBHOOK_TEST_TOPIC = "webhook.test" as const;

// ── Delivery headers and signature ─────────────────────────────────────────

export const WEBHOOK_EVENT_ID_HEADER = "Scalius-Event-Id";
export const WEBHOOK_TOPIC_HEADER = "Scalius-Topic";
export const WEBHOOK_API_VERSION_HEADER = "Scalius-Api-Version";
export const WEBHOOK_SIGNATURE_HEADER = "Scalius-Signature";
