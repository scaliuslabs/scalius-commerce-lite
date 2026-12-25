// The badges an order shows, one derivation per concept, used by every
// surface that shows them (the order page's title, its Payment card and
// hand-over cards, the orders list's table and phone cards). Each concept has
// a case for every state its column can hold, typed exhaustively over
// `@scalius/shared/order-state`, so a new state does not compile until it has
// its badge (order-badge-matrix.test.ts tables every combination).
import type { BadgeVariant } from "~/components/ui/badge";
import type { FulfillmentType } from "@scalius/shared/fulfilment";
import type { FulfillmentStatusValue, OrderStatusValue } from "@scalius/shared/order-state";
import { orderPaymentWord, type OrderPaymentWord, type OrderPaymentWordsFacts } from "@scalius/shared/order-payment-words";
import type { OrderMessageKey, PaymentWordsOrder } from "~/i18n/orders";

export type StatusBadgeVariant = BadgeVariant;
export type StatusKind = "order" | "payment" | "fulfillment" | "other";

/** DESIGN.md "Status → badge variant"; anything unlisted is neutral. */
const TONES: Record<StatusKind, Record<string, StatusBadgeVariant>> = {
  order: {
    delivered: "success",
    processing: "info",
    confirmed: "info",
    shipped: "info",
    returned: "warning",
    pending: "attention",
  },
  payment: { unpaid: "warning", partial: "warning", failed: "destructive" },
  fulfillment: { partial: "warning", pending: "attention" },
  // Returns, cash collection, customer requests and messages.
  other: {
    requested: "attention",
    submitted: "attention",
    under_review: "attention",
    pending: "attention",
    approved: "info",
    in_transit: "info",
    received: "success",
    collected: "success",
    sent: "success",
    delivered: "success",
    partial: "warning",
    failed: "destructive",
    dead_lettered: "destructive",
    rejected: "destructive",
  },
};

/** The one status → Badge variant rule. The label always carries the meaning. */
export function statusBadgeVariant(status: string | null | undefined, kind: StatusKind = "other"): StatusBadgeVariant {
  return TONES[kind][(status ?? "").trim().toLowerCase()] ?? "secondary";
}

/** Orders whose story is over: nothing is due on them and nothing is left to hand over. */
const CLOSED_ORDER_STATUSES: ReadonlySet<OrderStatusValue> = new Set(["cancelled", "refunded", "returned", "incomplete"]);

export function isClosedOrder(order: { status: string }): boolean {
  return CLOSED_ORDER_STATUSES.has(order.status.trim().toLowerCase() as OrderStatusValue);
}

/** A badge: its words (a key of the orders catalogue) and its tone. */
export interface OrderBadge {
  key: OrderMessageKey;
  variant: StatusBadgeVariant;
}

/** What the payment badge reads: the payment status, the method and where cash is paid, refunds and disputes. */
export type PaymentBadgeOrder = PaymentWordsOrder & OrderPaymentWordsFacts;

/**
 * The payment badge per payment word (`@scalius/shared/order-payment-words`,
 * the words the orders export uses too). A closed order that took no money
 * has nothing due, so it says nothing (a cancelled order never reads
 * "Unpaid"); one that took money keeps saying so. A dispute the bank has not
 * decided is open, nothing lost yet; money it kept is lost, all of what the
 * store held or part of it, with the rest refunded or not.
 */
const PAYMENT_BADGES: Record<OrderPaymentWord, OrderBadge | null> = {
  unpaid: { key: "payment.unpaid", variant: "warning" },
  dueOnDelivery: { key: "payment.dueOnDelivery", variant: "warning" },
  dueAtPickup: { key: "payment.dueAtPickup", variant: "warning" },
  dueOnService: { key: "payment.dueOnService", variant: "warning" },
  partial: { key: "payment.partial", variant: "warning" },
  paid: { key: "payment.paid", variant: "secondary" },
  partially_refunded: { key: "payment.partially_refunded", variant: "secondary" },
  refunded: { key: "payment.refunded", variant: "secondary" },
  failed: { key: "payment.failed", variant: "destructive" },
  nothingDue: null,
  disputeOpen: { key: "payment.disputeOpen", variant: "warning" },
  lostToDispute: { key: "payment.lostToDispute", variant: "destructive" },
  partlyLostToDispute: { key: "payment.partlyLostToDispute", variant: "warning" },
  partlyLostRestRefunded: { key: "payment.partlyLostRestRefunded", variant: "warning" },
};

/** The order's payment badge, the same on its title, its Payment card and its row in the list. */
export function paymentBadge(order: PaymentBadgeOrder): OrderBadge | null {
  const word = orderPaymentWord(order);
  return word ? PAYMENT_BADGES[word] : null;
}

export interface FulfilmentBadgeOrder {
  status: string;
  fulfillmentStatus?: string | null;
  shippingMethodKind?: string | null;
  pickupReadyAt?: unknown;
}

const FULFILMENT_BADGES: Record<FulfillmentStatusValue, OrderBadge> = {
  pending: { key: "fulfillment.pending", variant: "attention" },
  partial: { key: "fulfillment.partial", variant: "warning" },
  complete: { key: "fulfillment.complete", variant: "secondary" },
  refunded: { key: "fulfillment.refunded", variant: "secondary" },
};

/**
 * The order's fulfilment badge, the same on its title and its row: "Ready for
 * pickup" once staff said so, else the fulfilment status; nothing on a closed
 * order (its status badge tells the story).
 */
export function fulfilmentBadge(order: FulfilmentBadgeOrder): OrderBadge | null {
  if (isClosedOrder(order)) return null;
  const status = (order.fulfillmentStatus ?? "").trim().toLowerCase();
  if (order.shippingMethodKind === "pickup" && status !== "complete" && order.pickupReadyAt) {
    return { key: "delivery.readyForPickup", variant: "info" };
  }
  return Object.hasOwn(FULFILMENT_BADGES, status) ? FULFILMENT_BADGES[status as FulfillmentStatusValue] : null;
}

/** A hand-over card's badge (order-detail catalogue). */
export type HandOverBadgeKey = "badge.sent" | "badge.delivered" | "badge.returned" | "badge.pickedUp" | "badge.done";

const DONE_BADGES: Record<FulfillmentType, HandOverBadgeKey> = {
  ship: "badge.sent",
  pickup: "badge.pickedUp",
  service: "badge.done",
  digital: "badge.delivered",
  gift_card: "badge.delivered",
};

/**
 * One hand-over card's badge, from the parcel's own record only, as the
 * Delivery card words it: a parcel the courier (or your rider, by Mark
 * delivered) delivered reads "Delivered", one that came back "Returned", any
 * other "Sent", whatever the order did since (a refund or a return never moves
 * it). A courier's parcel keeps the courier's word even when staff marked the
 * order delivered. Only units handed over before the ledger, which have no
 * record, read the order's status.
 */
export function handOverBadge(
  type: FulfillmentType,
  fulfillment: { status: string; tracking: { status: string } | null } | null,
  order: { status: string },
): HandOverBadgeKey {
  if (type !== "ship" || fulfillment?.status === "voided") return DONE_BADGES[type];
  if (fulfillment?.tracking) {
    const parcel = fulfillment.tracking.status.trim().toLowerCase();
    return parcel === "delivered" ? "badge.delivered" : parcel === "returned" ? "badge.returned" : "badge.sent";
  }
  const status = order.status.trim().toLowerCase();
  return status === "delivered" || status === "completed" ? "badge.delivered" : "badge.sent";
}

/** The order status badge (a closed order's title, every phone card). */
export function orderStatusBadge(order: { status: string }): OrderBadge {
  const status = order.status.trim().toLowerCase();
  return { key: `status.${status}` as OrderMessageKey, variant: statusBadgeVariant(status, "order") };
}

/**
 * The payment badge where the order status is shown beside it (a list row, a
 * strip): never the status's own words twice. The status column says what
 * happened to the order, the payment column what happened to the money; a
 * refunded order reads "Refunded" once, as its status.
 */
export function paymentBadgeBesideStatus(order: PaymentBadgeOrder): OrderBadge | null {
  const payment = paymentBadge(order);
  return payment && payment.key !== `payment.${order.status.trim().toLowerCase()}` ? payment : null;
}

/**
 * The payment and fulfilment badges a one-line strip shows beside or instead
 * of the order status: never the status's own words twice (a refunded order
 * reads "Refunded" once), never a fulfilment on a closed order.
 */
export function paymentAndFulfilmentBadges(order: PaymentBadgeOrder & FulfilmentBadgeOrder): OrderBadge[] {
  return [paymentBadgeBesideStatus(order), fulfilmentBadge(order)]
    .filter((badge): badge is OrderBadge => badge !== null);
}

/**
 * The order page title's badges before Archived and an unread reply: the
 * status when the order's story is over, then its payment and fulfilment
 * (Shopify's order). No order status stands beside them here, so an order that
 * arrived says "Delivered", not that it was sent.
 */
export function orderTitleBadges(order: PaymentBadgeOrder & FulfilmentBadgeOrder): OrderBadge[] {
  const arrived = order.status.trim().toLowerCase() === "delivered";
  return [
    ...(isClosedOrder(order) ? [orderStatusBadge(order)] : []),
    ...paymentAndFulfilmentBadges(order).map((badge) => (arrived && badge.key === "fulfillment.complete" ? orderStatusBadge(order) : badge)),
  ];
}
