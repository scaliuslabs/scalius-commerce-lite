// What an order's `payment_method` means: the one vocabulary every surface
// that names or groups orders by how they are paid reads (the dashboard's
// labels and filters, analytics, exports, the timeline, the storefront).
// Browser-safe. Every label map over these methods is typed
// `Record<BuiltInOrderPaymentMethod, …>` and tested against this list, so a
// new method cannot ship without a name and a kind on each surface.
import { isQualifiedProviderId } from "./plugins/providers/ids";

/**
 * The methods the platform itself writes to `orders.payment_method`; an
 * app's gateway is `<plugin id>:<provider id>`.
 *
 * - `cod`: cash on delivery (or at pickup, or on service);
 * - `net_terms`: the store's invoice, paid later by its due date;
 * - `manual`: paid as it was placed, to the store (staff's Mark as paid, an
 *   in-person sale), recorded by its way of payment;
 * - `gift_card`: paid entirely by gift cards at checkout;
 * - `none`: nothing to pay (a discount covered everything, or every item is free);
 * - `stripe`: the built-in card gateway.
 */
export const BUILT_IN_ORDER_PAYMENT_METHODS = ["cod", "net_terms", "manual", "gift_card", "none", "stripe"] as const;
export type BuiltInOrderPaymentMethod = (typeof BUILT_IN_ORDER_PAYMENT_METHODS)[number];

/** The method of an order that costs nothing: no tender was asked, and none is owed back. */
export const NO_PAYMENT_METHOD = "none" satisfies BuiltInOrderPaymentMethod;

/** A method that leaves nothing to collect once the order commits (its gift cards paid it all, or it costs nothing): never a gateway, never retried. */
export function isSettledAtCheckout(method: unknown): method is "gift_card" | "none" {
  return method === "gift_card" || method === NO_PAYMENT_METHOD;
}

/** The built-in gateways (core's payments/gateways/registry.ts holds their adapters, in this order). */
export const BUILT_IN_PAYMENT_GATEWAY_IDS = ["stripe"] as const;

/**
 * Whether an id names an online gateway: a built-in one or an app provider
 * (`<plugin id>:<provider id>`). Stored orders, attempts and payments keep
 * this meaning after the app is deactivated or removed, so recovery,
 * reconciliation and refunds still treat them as online (and fail closed
 * when the gateway cannot be reached).
 */
export function isOnlinePaymentMethod(id: unknown): id is string {
  return typeof id === "string"
    && ((BUILT_IN_PAYMENT_GATEWAY_IDS as readonly string[]).includes(id) || isQualifiedProviderId(id));
}

export const HAND_SETTLED_PAYMENT_METHODS = ["cod", "manual"] as const satisfies readonly BuiltInOrderPaymentMethod[];

/** Money staff pay back by hand, never sent back by Scalius: cash (on delivery, at pickup, on service) and payments recorded as paid to the store. */
export function isHandSettledPaymentMethod(method: unknown): boolean {
  return (HAND_SETTLED_PAYMENT_METHODS as readonly unknown[]).includes(method);
}

/**
 * Whether a refund of the order is recorded, not sent: decided by the payments
 * that can take it, never by the amount typed or a dispute that is open. Every
 * payment it can draw from is paid back by hand (cash, a recorded transfer);
 * with none to draw from now (a dispute holds them), the order's own method
 * decides, so a cash order never offers its money back to a card.
 */
export function refundRecordedByHand(paymentMethod: unknown, sources: ReadonlyArray<{ settlement: string }>): boolean {
  return sources.length > 0 ? sources.every((source) => source.settlement === "manual") : isHandSettledPaymentMethod(paymentMethod);
}

/**
 * How an order's money reaches the store:
 * - `cash_on_delivery`: collected at the door, the counter of a pickup, or the service;
 * - `invoice`: owed, paid later by its due date;
 * - `paid_to_store`: received by the store directly, in person or by transfer (never online);
 * - `gift_card`: gift cards the store sold earlier;
 * - `none`: no money, the order costs nothing;
 * - `online`: a payment gateway (built-in or an app's).
 */
export const ORDER_PAYMENT_KINDS = ["cash_on_delivery", "invoice", "paid_to_store", "gift_card", "none", "online"] as const;
export type OrderPaymentKind = (typeof ORDER_PAYMENT_KINDS)[number];

export function isOrderPaymentKind(value: unknown): value is OrderPaymentKind {
  return typeof value === "string" && (ORDER_PAYMENT_KINDS as readonly string[]).includes(value);
}

/**
 * The kinds an app's payment provider may declare for its method
 * (`paymentKind`): a `hosted` method is paid online; a `deferred` one is paid
 * later, by invoice (its default), in cash at the door or to the store
 * directly. Gift cards are the platform's own.
 */
export const DEFERRED_PAYMENT_KINDS = ["invoice", "cash_on_delivery", "paid_to_store"] as const satisfies readonly OrderPaymentKind[];
/** Every kind a provider may declare (`paymentKind`): online, or one of the deferred ones. */
export const PROVIDER_PAYMENT_KINDS = ["online", ...DEFERRED_PAYMENT_KINDS] as const satisfies readonly OrderPaymentKind[];

/** An app method's kind: what its provider declared, else what its flow means (hosted: online; deferred: invoice). */
export function providerPaymentKind(descriptor: { flow?: string; paymentKind?: (typeof PROVIDER_PAYMENT_KINDS)[number] | OrderPaymentKind }): OrderPaymentKind {
  return descriptor.paymentKind ?? (descriptor.flow === "deferred" ? "invoice" : "online");
}

const KIND: Record<BuiltInOrderPaymentMethod, OrderPaymentKind> = {
  cod: "cash_on_delivery",
  net_terms: "invoice",
  manual: "paid_to_store",
  gift_card: "gift_card",
  none: "none",
  stripe: "online",
};

/**
 * The English names exports and server-written text use (the dashboard and
 * storefront translate their own from their catalogues).
 */
export const ORDER_PAYMENT_METHOD_LABELS_EN: Record<BuiltInOrderPaymentMethod, string> = {
  cod: "Cash on delivery",
  net_terms: "Invoice",
  manual: "Recorded payment",
  gift_card: "Gift card",
  none: "Nothing to pay",
  stripe: "Card (Stripe)",
};

/**
 * Where an order's cash (`cod`) is paid: at the door, at the pickup counter,
 * or on service (nothing is delivered or collected). Every surface that names
 * the cash payment of an order (the dashboard, invoices, exports, messages to
 * the buyer, the storefront's receipt) words it from this, never from the
 * method id alone: a pickup order is never "Cash on delivery".
 */
export type CashCollectionPoint = "delivery" | "pickup" | "service";

export function cashCollectionPoint(order: {
  shippingMethodKind?: string | null;
  requiresShipping?: boolean | null;
}): CashCollectionPoint {
  if (order.shippingMethodKind === "pickup") return "pickup";
  if (order.requiresShipping === false) return "service";
  return "delivery";
}

/**
 * What the order still owes may be paid in cash at the door: a cash order, or
 * a plan's balance once its deposit is paid. Any other order's cash could
 * never be recorded, so no courier is told to collect it.
 */
export function takesCashAtDoor(order: { paymentMethod?: string | null; paymentPlanStatus: string | null }): boolean {
  return order.paymentPlanStatus !== null ? order.paymentPlanStatus === "deposit_paid" : order.paymentMethod === "cod";
}

/** In cash, where the order is handed over. */
export const CASH_DUE_PLACES = ["on_delivery", "at_pickup", "at_service"] as const;
export type CashDuePlace = (typeof CASH_DUE_PLACES)[number];
const CASH_DUE_PLACE: Record<CashCollectionPoint, CashDuePlace> = { delivery: "on_delivery", pickup: "at_pickup", service: "at_service" };

/**
 * Where the buyer pays what the order still owes in cash: a cash order, or the
 * rest of a store's advance once it is paid. Null when nothing is owed, and
 * when it is asked for online or by invoice (an app's deposit leaves such a rest).
 */
export function cashDuePlace(order: {
  /** What the buyer owes (`orderDueMinor`), in any unit. */
  due?: number | null;
  paymentMethod?: string | null;
  paymentPlanStatus?: string | null;
  paymentTermsDays?: number | null;
  shippingMethodKind?: string | null;
  requiresShipping?: boolean | null;
}): CashDuePlace | null {
  return Number(order.due ?? 0) > 0 && typeof order.paymentTermsDays !== "number" && takesCashAtDoor({ ...order, paymentPlanStatus: order.paymentPlanStatus ?? null }) ? CASH_DUE_PLACE[cashCollectionPoint(order)] : null;
}

/**
 * The same for a saved document that froze no delivery kind (an invoice
 * snapshot), read the way its ship-to heading is: an address is delivered
 * to, a named method without one is a pickup point, neither is a service.
 */
export function documentCashCollectionPoint(order: {
  hasAddress: boolean;
  shippingMethodName?: string | null;
}): CashCollectionPoint {
  if (order.hasAddress) return "delivery";
  return order.shippingMethodName?.trim() ? "pickup" : "service";
}

/** The English name of cash by where it is paid (exports and server-written text). */
export const CASH_PAYMENT_LABELS_EN: Record<CashCollectionPoint, string> = {
  delivery: "Cash on delivery",
  pickup: "Pay at pickup",
  service: "Pay on service",
};

/** An order's payment method in English: cash named for where it is paid. */
export function orderPaymentMethodLabelEn(
  method: BuiltInOrderPaymentMethod,
  order: { shippingMethodKind?: string | null; requiresShipping?: boolean | null },
): string {
  return method === "cod" ? CASH_PAYMENT_LABELS_EN[cashCollectionPoint(order)] : ORDER_PAYMENT_METHOD_LABELS_EN[method];
}

/** SSLCommerz before it moved to the Bangladesh pack: still an online gateway on old orders. */
const LEGACY_ONLINE_METHODS = new Set(["sslcommerz"]);

export function isBuiltInOrderPaymentMethod(value: unknown): value is BuiltInOrderPaymentMethod {
  return typeof value === "string" && Object.hasOwn(KIND, value);
}

/**
 * The kind of an order's payment method; null for a value no surface should
 * guess about. An app's method takes the kind its order recorded (its
 * provider's `paymentKind`); an order from before that was recorded reads
 * `online`.
 */
export function orderPaymentKind(method: string | null | undefined, recorded?: string | null): OrderPaymentKind | null {
  if (isBuiltInOrderPaymentMethod(method)) return KIND[method];
  // An app's method: the kind its provider declared, recorded on the order (`orders.payment_kind`).
  if (isOrderPaymentKind(recorded)) return recorded;
  if (typeof method === "string" && (isQualifiedProviderId(method) || LEGACY_ONLINE_METHODS.has(method))) return "online";
  return null;
}

/**
 * The kind an order records when a gateway takes it over (an invoice paid
 * with a card, a failed checkout's method switched): an app's gateway is
 * online; a platform method records none (its id says it).
 */
export function gatewayPaymentKind(provider: string): OrderPaymentKind | null {
  return isQualifiedProviderId(provider) ? "online" : null;
}
