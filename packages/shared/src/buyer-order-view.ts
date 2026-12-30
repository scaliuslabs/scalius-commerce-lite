import { cashCollectionPoint, cashDuePlace, type CashDuePlace } from "./order-payment-methods";
import { orderPaymentWord, type OrderPaymentWord, type OrderPaymentWordsFacts } from "./order-payment-words";
import { normalizeOrderStatus } from "./order-state";

/**
 * What a buyer is shown of an order, decided once on the server and sent with
 * the receipt, the account order, the account orders list and the order
 * lookup, so the storefront only words it and no two pages disagree.
 *
 * - `kind`: how the receipt opens. `payment_pending` waits on an online
 *   payment, `payment_issue` had one fail, `checkout_expired` is a checkout
 *   whose hold ended unpaid, `order_updated` has moved on from placed (or
 *   closed), `order_placed` is placed and needs nothing.
 * - `status`: the order's one status word, by where it is and how it reaches
 *   the buyer (a processing order is `confirmed`; a sent order whose every parcel
 *   the courier still has is on its way back is `coming_back`; a pickup order that is ready
 *   is `ready_for_pickup`, a collected one `picked_up`).
 * - `payment`: the shared payment word (`orderPaymentWord`).
 * - `cashDue`: where what is still owed is paid in cash (`cashDuePlace`): a
 *   cash order, or the rest of an advance once it is paid. Null: nothing is
 *   owed, or it is asked for another way.
 */
export const BUYER_ORDER_KINDS = ["order_placed", "order_updated", "payment_pending", "payment_issue", "checkout_expired"] as const;
export type BuyerOrderKind = (typeof BUYER_ORDER_KINDS)[number];

export const BUYER_ORDER_STATUS_WORDS = [
  "awaiting_payment",
  "checkout_expired",
  "placed",
  "confirmed",
  "shipped",
  "coming_back",
  "ready_for_pickup",
  "preparing",
  "delivered",
  "picked_up",
  "completed",
  "cancelled",
  "returned",
  "refunded",
] as const;
export type BuyerOrderStatusWord = (typeof BUYER_ORDER_STATUS_WORDS)[number];

/** The status words in English, for the API's `statusLabel` (the storefront words the keys itself). */
export const BUYER_ORDER_STATUS_WORDS_EN: Readonly<Record<BuyerOrderStatusWord, string>> = {
  awaiting_payment: "Awaiting payment",
  checkout_expired: "Checkout expired",
  placed: "Order placed",
  confirmed: "Confirmed",
  shipped: "On its way",
  coming_back: "On its way back to the store",
  ready_for_pickup: "Ready for pickup",
  preparing: "Preparing",
  delivered: "Delivered",
  picked_up: "Picked up",
  completed: "Completed",
  cancelled: "Cancelled",
  returned: "Returned",
  refunded: "Refunded",
};

/**
 * What a payment the buyer may make now is for: `retry` a payment that is
 * pending or failed (the receipt and the account offer it), or `pay_balance`
 * the rest of a placed order early online (the account offers it; the
 * receipt never words it as a retry).
 */
export const BUYER_PAYMENT_ACTIONS = ["retry", "pay_balance"] as const;
export type BuyerPaymentAction = (typeof BUYER_PAYMENT_ACTIONS)[number];

/**
 * Why no payment session would start, from a closed list the buyer pages
 * word themselves (never a server or provider message), and whether it is
 * `final` for this checkout or `passing`: a passing refusal (the order is
 * busy, a payment is being set up, a method is disabled or not set up right
 * now) keeps the page's payment buttons and clears on its own; a final one
 * never does (`no_online_method`: the store takes no online payment;
 * `payment_held`: a card is authorized for the order and the store confirms
 * it, so the page offers no second payment;
 * `method_not_accepted`: no method can take this order, for its currency,
 * its amount or its plan).
 */
export const PAYMENT_REFUSALS = {
  not_payable: "final",
  payment_held: "final",
  no_online_method: "final",
  checkout_expired: "final",
  payment_attempts_exhausted: "final",
  payment_window_ended: "final",
  method_not_accepted: "final",
  payment_in_progress: "passing",
  order_busy: "passing",
  method_unavailable: "passing",
} as const;
export type PaymentRefusal = keyof typeof PAYMENT_REFUSALS;
export const PAYMENT_REFUSAL_CODES = Object.keys(PAYMENT_REFUSALS) as [PaymentRefusal, ...PaymentRefusal[]];

export function isPassingPaymentRefusal(refusal: string | null | undefined): boolean {
  return Boolean(refusal) && (PAYMENT_REFUSALS as Record<string, string>)[refusal!] === "passing";
}

/**
 * How the reader proved the order is theirs. A `lookup` (an order number and
 * a contact) is the weakest proof: it sees no dispute.
 */
export type BuyerOrderProof = "receipt" | "account" | "lookup";

export interface BuyerOrderFacts extends OrderPaymentWordsFacts {
  /** The order's payment method takes money online (a built-in or app gateway). */
  onlinePayment: boolean;
  /** Paid later by invoice: placed now, nothing to confirm online. */
  paidLater: boolean;
  /** Staff said a pickup order is ready to collect. */
  pickupReady?: boolean | null;
  /** What was handed over (`orders.fulfillment_status`): `refunded` when every unit was refunded before any left. */
  fulfillmentStatus?: string | null;
  /** The courier brings back every parcel it still has: nothing is on its way to the buyer. */
  comingBack?: boolean | null;
  /** What the buyer still owes (`orderDueMinor`). */
  due?: number | null;
  /** The order's plan in force (`orderPaymentPlanStatusSql`): a deposit paid online, the rest in cash or later. */
  paymentPlanStatus?: string | null;
}

export interface BuyerOrderView {
  kind: BuyerOrderKind;
  status: BuyerOrderStatusWord;
  /** Null only for a payment status the platform does not write. */
  payment: OrderPaymentWord | null;
  /** Where the buyer pays what is owed in cash; null when nothing is, or not in cash. */
  cashDue: CashDuePlace | null;
}

/** What the receipt and the account order add: what the buyer can do and expect about money. */
export interface BuyerOrderDetailView extends BuyerOrderView {
  /** A refund to the buyer is in flight (one its provider accepted and is completing included). */
  refundOnItsWay: boolean;
  /** The payment the buyer may make now, by what it is for; null: none would be accepted. */
  paymentAction: BuyerPaymentAction | null;
}

const CLOSED_ORDER = new Set<string>(["cancelled", "refunded", "returned"]);
const ACTIVE_ORDER = new Set<string>(["confirmed", "processing", "shipped", "delivered", "completed"]);
const REFUNDED_PAYMENT = new Set<string>(["refunded", "partially_refunded"]);
const OPEN_PICKUP = new Set<string>(["pending", "processing", "confirmed"]);

/** An incomplete checkout whose hold ended: it takes no payment any more. */
function checkoutEnded(facts: BuyerOrderFacts): boolean {
  return facts.status.trim().toLowerCase() === "incomplete" && facts.checkoutOpen === false;
}

/** The order's status word, by where it is and how it reaches the buyer. */
export function buyerOrderStatusWord(facts: Pick<BuyerOrderFacts, "status" | "checkoutOpen" | "shippingMethodKind" | "requiresShipping" | "pickupReady" | "fulfillmentStatus" | "comingBack">): BuyerOrderStatusWord {
  const status = normalizeOrderStatus(facts.status);
  const place = cashCollectionPoint(facts);
  switch (status) {
    case "incomplete": return facts.checkoutOpen === false ? "checkout_expired" : "awaiting_payment";
    case "pending":
    case "processing":
    case "confirmed":
      // Nothing is coming any more.
      if (facts.fulfillmentStatus === "refunded") return "refunded";
      if (place === "pickup" && facts.pickupReady && OPEN_PICKUP.has(status)) return "ready_for_pickup";
      if (status === "pending") return "placed";
      // Nothing travels: once confirmed, the store is preparing the service.
      return place === "service" ? "preparing" : "confirmed";
    case "shipped": return place === "pickup" ? "ready_for_pickup" : place === "service" ? "preparing" : facts.comingBack ? "coming_back" : "shipped";
    case "delivered":
    case "completed": return place === "pickup" ? "picked_up" : place === "service" ? "completed" : "delivered";
    case "cancelled":
    case "returned":
    case "refunded": return status;
    default: return "placed";
  }
}

function kindOf(facts: BuyerOrderFacts): BuyerOrderKind {
  const status = facts.status.trim().toLowerCase();
  const payment = (facts.paymentStatus ?? "").trim().toLowerCase();
  if (CLOSED_ORDER.has(status) || REFUNDED_PAYMENT.has(payment)) return "order_updated";
  if (checkoutEnded(facts)) return "checkout_expired";
  if (payment === "failed") return "payment_issue";
  const accepted = payment === "paid" || payment === "partial" || Number(facts.paidAmount ?? 0) > 0;
  // Only an online payment is waited for: cash, an invoice or a gift card settle elsewhere.
  const waiting = status === "incomplete" || (facts.onlinePayment && !facts.paidLater && !accepted);
  if (waiting) return "payment_pending";
  return ACTIVE_ORDER.has(status) ? "order_updated" : "order_placed";
}

/** The view a proof may see: a lookup sees no dispute. */
export function buyerOrderView(facts: BuyerOrderFacts, proof: BuyerOrderProof): BuyerOrderView {
  const visible = proof === "lookup" ? { ...facts, disputeOpen: false, disputedAmount: 0 } : facts;
  return { kind: kindOf(visible), status: buyerOrderStatusWord(visible), payment: orderPaymentWord(visible), cashDue: visible.paidLater ? null : cashDuePlace(visible) };
}

export function buyerOrderDetailView(
  facts: BuyerOrderFacts,
  proof: Exclude<BuyerOrderProof, "lookup">,
  extra: { refundInFlight: boolean; paymentRecoverable: boolean },
): BuyerOrderDetailView {
  const view = buyerOrderView(facts, proof);
  // Money on its way back is never asked for again meanwhile.
  const payable = extra.paymentRecoverable && !extra.refundInFlight;
  const waiting = view.kind === "payment_pending" || view.kind === "payment_issue";
  return {
    ...view,
    refundOnItsWay: extra.refundInFlight,
    paymentAction: !payable ? null : waiting ? "retry" : "pay_balance",
  };
}
