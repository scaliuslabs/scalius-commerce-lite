import { MAX_LINE_QUANTITY } from "@scalius/shared/order-limits";
import type { CartRuleError, CartValidationIssue } from "../api/orders";
import type { DateUnavailableProblem } from "@scalius/shared/line-date-input";
import { parseQuotedShippingRate, withoutLaterShippingRates, type QuotedShippingRate } from "./quote-facts";
import { parseCartRuleErrors } from "../cart/rule-errors";
import { isRecord } from "@/lib/is-record";

// Every code and action the API answers with (a Record, so a new one fails to
// compile here): an issue this list does not know would read as an outage.
const ISSUE_CODES = new Set(Object.keys({
  product_unavailable: true,
  variant_required: true,
  variant_unavailable: true,
  variant_mismatch: true,
  quantity_unavailable: true,
  price_changed: true,
  properties_required: true,
  properties_invalid: true,
  confirmation_required: true,
  date_unavailable: true,
  decision_required: true,
  fulfilment_unavailable: true,
  purchase_option_unavailable: true,
} satisfies Record<CartValidationIssue["code"], true>));
const ISSUE_ACTIONS = new Set(Object.keys({
  remove: true,
  select_variant: true,
  reduce_quantity: true,
  refresh_item: true,
  edit_properties: true,
} satisfies Record<CartValidationIssue["action"], true>));

function boundedString(value: unknown, maxLength: number): string | null {
  if (typeof value !== "string") return null;
  const normalized = value.trim();
  return normalized && normalized.length <= maxLength ? normalized : null;
}

function optionalFiniteNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

/** The kinds a `date_unavailable` issue names, and whether each says a day (a Record, as above). */
const DATE_PROBLEM_HAS_DAY = {
  too_early: true,
  too_late: true,
  closed_day: false,
  time_required: false,
  time_unavailable: false,
} satisfies Record<DateUnavailableProblem["kind"], boolean>;

function dateProblemOf(value: unknown): Pick<CartValidationIssue, "dateProblem"> {
  if (!isRecord(value) || typeof value.kind !== "string" || !Object.hasOwn(DATE_PROBLEM_HAS_DAY, value.kind)) return {};
  const kind = value.kind as DateUnavailableProblem["kind"];
  if (!DATE_PROBLEM_HAS_DAY[kind]) return { dateProblem: { kind } as DateUnavailableProblem };
  return typeof value.day === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value.day) ? { dateProblem: { kind, day: value.day } as DateUnavailableProblem } : {};
}

function issueDetails(payload: unknown): Record<string, unknown> | null {
  if (!isRecord(payload)) return null;
  if (isRecord(payload.error) && isRecord(payload.error.details)) {
    return payload.error.details;
  }
  return isRecord(payload.details) ? payload.details : null;
}

export function parseTaxQuoteCartIssues(payload: unknown): CartValidationIssue[] {
  const rawIssues = issueDetails(payload)?.itemIssues;
  if (!Array.isArray(rawIssues)) return [];

  return rawIssues.slice(0, 99).flatMap((value): CartValidationIssue[] => {
    if (!isRecord(value)) return [];
    const index = value.index;
    const productId = boundedString(value.productId, 180);
    const code = value.code;
    const action = value.action;
    const message = boundedString(value.message, 300);
    const requestedQuantity = value.requestedQuantity;
    if (
      typeof index !== "number"
      || !Number.isSafeInteger(index)
      || index < 0
      || !productId
      || !ISSUE_CODES.has(code as CartValidationIssue["code"])
      || !ISSUE_ACTIONS.has(action as CartValidationIssue["action"])
      || !message
      || typeof requestedQuantity !== "number"
      || !Number.isSafeInteger(requestedQuantity)
      || requestedQuantity < 1
      || requestedQuantity > MAX_LINE_QUANTITY
    ) {
      return [];
    }

    const cartKey = boundedString(value.cartKey, 256);
    const variantId = boundedString(value.variantId, 180);
    const productName = boundedString(value.productName, 200);
    const variantLabel = boundedString(value.variantLabel, 200);
    return [{
      index,
      ...(cartKey ? { cartKey } : {}),
      productId,
      variantId,
      code: code as CartValidationIssue["code"],
      action: action as CartValidationIssue["action"],
      message,
      productName,
      variantLabel,
      requestedQuantity,
      ...(optionalFiniteNumber(value.availableQuantity) !== undefined
        ? { availableQuantity: optionalFiniteNumber(value.availableQuantity) }
        : {}),
      ...(value.heldInCart === true ? { heldInCart: true } : {}),
      ...(optionalFiniteNumber(value.submittedPrice) !== undefined
        ? { submittedPrice: optionalFiniteNumber(value.submittedPrice) }
        : {}),
      ...(optionalFiniteNumber(value.currentPrice) !== undefined
        ? { currentPrice: optionalFiniteNumber(value.currentPrice) }
        : {}),
      ...(boundedString(value.propertyKey, 40) ? { propertyKey: boundedString(value.propertyKey, 40) } : {}),
      ...dateProblemOf(value.dateProblem),
    }];
  });
}

/** Mirrors core `DELIVERY_LOCATION_UNAVAILABLE_REASON`. */
export const DELIVERY_LOCATION_UNAVAILABLE_REASON = "delivery_location_unavailable";

export type DeliveryLocationLevel = "city" | "zone" | "area";

/**
 * The city, thana or area the buyer chose is gone (the merchant removed it):
 * the level to clear and ask again, or null for any other answer.
 */
export function unavailableDeliveryLocation(payload: unknown): DeliveryLocationLevel | null {
  const details = issueDetails(payload);
  if (details?.reason !== DELIVERY_LOCATION_UNAVAILABLE_REASON) return null;
  return details.field === "city" || details.field === "zone" || details.field === "area" ? details.field : null;
}

/** Mirrors core `DELIVERY_RATE_UNAVAILABLE_REASON`. */
export const DELIVERY_RATE_UNAVAILABLE_REASON = "delivery_rate_unavailable";

/**
 * The checkout refused the chosen delivery rate (gone, or not offered for the
 * address): the cart re-reads the address's rates rather than reporting an
 * unavailable total.
 */
export function isDeliveryRateUnavailable(payload: unknown): boolean {
  return issueDetails(payload)?.reason === DELIVERY_RATE_UNAVAILABLE_REASON;
}

/** Delivery options these items can't take, and why (shipping-profile rates). */
export interface ItemsDeliveryRefusal {
  /** The options refused for these items, the chosen one first; `maxWeightGrams` when weight is why. */
  rates: Array<{ id: string; name: string; maxWeightGrams: number | null }>;
  /** What the refused items weigh (grams), when known. */
  weightGrams: number | null;
}

const grams = (value: unknown): number | null =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;

/**
 * A refusal of the chosen option because these items can't take it (its
 * profile's weight or value bands), or null for any other refusal: such an
 * option comes back when the cart changes, never when only the address does.
 */
export function refusedForItems(payload: unknown): ItemsDeliveryRefusal | null {
  const details = issueDetails(payload);
  if (details?.reason !== DELIVERY_RATE_UNAVAILABLE_REASON || !Array.isArray(details.unavailableRates)) return null;
  const rates = details.unavailableRates.slice(0, 100).flatMap((entry) => {
    if (!isRecord(entry)) return [];
    const id = boundedString(entry.id, 180);
    const name = boundedString(entry.name, 100);
    return id && name ? [{ id, name, maxWeightGrams: grams(entry.maxWeightGrams) }] : [];
  });
  return rates.length > 0 ? { rates, weightGrams: grams(details.weightGrams) } : null;
}

/**
 * The visible delivery options a refusal of the chosen one names (a store app
 * hid it), or null when it names none (the rate is gone: re-read the rates).
 */
export function refusedDeliveryRates(payload: unknown): QuotedShippingRate[] | null {
  const details = issueDetails(payload);
  if (details?.reason !== DELIVERY_RATE_UNAVAILABLE_REASON || !Array.isArray(details.shippingRates)) return null;
  if (details.shippingRates.length > 100) return null;
  try {
    // An error carries no currency scale: amounts are only checked as amounts.
    const rates = withoutLaterShippingRates(details.shippingRates).map((rate) => parseQuotedShippingRate(rate, null));
    return new Set(rates.map(({ id }) => id)).size === rates.length ? rates : null;
  } catch {
    return null;
  }
}

/** Mirrors the API's checkout-function refusal reasons. */
export const CART_RULES_REASON = "cart_rules";
const PAYMENT_METHOD_UNAVAILABLE_REASON = "payment_method_unavailable";

/**
 * The rules a refusal names (`details.reason = "cart_rules"`), or null for any
 * other answer. A rules refusal whose entries are unreadable still blocks: it
 * becomes one whole-cart entry with no text of its own.
 */
export function cartRuleRefusal(payload: unknown): CartRuleError[] | null {
  const details = issueDetails(payload);
  if (details?.reason !== CART_RULES_REASON) return null;
  const ruleErrors = parseCartRuleErrors(details.ruleErrors);
  return ruleErrors.length > 0
    ? ruleErrors
    : [{ code: CART_RULES_REASON, message: "", index: null, cartKey: null }];
}

/** The apps' blocks a rules refusal carries (unchecked: the caller checks them before drawing). */
export function cartRuleRefusalBuyerUi(payload: unknown): unknown[] {
  const details = issueDetails(payload);
  return details?.reason === CART_RULES_REASON && Array.isArray(details.buyerUi) ? details.buyerUi : [];
}

/** The order refused the chosen payment method (a store app hid it for this order). */
function isPaymentMethodUnavailable(payload: unknown): boolean {
  return issueDetails(payload)?.reason === PAYMENT_METHOD_UNAVAILABLE_REASON;
}

/** Why the order was refused, when it is a reason the checkout repairs itself. */
export type CheckoutOrderRefusal =
  | { reason: typeof CART_RULES_REASON; ruleErrors: CartRuleError[] }
  | { reason: typeof PAYMENT_METHOD_UNAVAILABLE_REASON }
  | { reason: typeof DELIVERY_RATE_UNAVAILABLE_REASON; shippingRates: QuotedShippingRate[] | null };

export function checkoutOrderRefusal(payload: unknown): CheckoutOrderRefusal | null {
  const ruleErrors = cartRuleRefusal(payload);
  if (ruleErrors) return { reason: CART_RULES_REASON, ruleErrors };
  if (isPaymentMethodUnavailable(payload)) return { reason: PAYMENT_METHOD_UNAVAILABLE_REASON };
  if (isDeliveryRateUnavailable(payload)) {
    return { reason: DELIVERY_RATE_UNAVAILABLE_REASON, shippingRates: refusedDeliveryRates(payload) };
  }
  return null;
}
