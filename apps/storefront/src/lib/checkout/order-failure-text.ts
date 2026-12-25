// The words of a refused order (`checkoutOrderFailureText`): they read the API
// error catalogue, so this module loads with a refusal, never with the cart
// page's or the payment step's first paint (scripts/client-chunk-graph.mjs).
import { buyerApiErrorKind } from "../buyer-api-errors";
import { buyerApiErrorCopy } from "../buyer-api-error-copy";
import { checkoutText } from "../checkout-text";
import { pageLanguage } from "../store-time-zone";
import { checkoutRateLimitedText, refusalWaitSeconds } from "../rate-limit-wait";
import type { CheckoutLanguageData, CheckoutLanguageKey } from "@scalius/shared/checkout-language";
import { addressProblemMessage } from "./address-problems";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

/** What to put right for each reason the API refuses an order's address, contact, delivery or payment (order-failure-text.test.ts reads the reasons the API declares). */
const REASON_COPY: Readonly<Record<string, CheckoutLanguageKey>> = {
  delivery_address_required: "addressRequiredText",
  shipping_country_unavailable: "noDeliveryToAddressText",
  delivery_location_unavailable: "cityZoneRequiredText",
  delivery_rate_unavailable: "deliveryRequiredText",
  phone_required: "phoneRequiredText",
  phone_country_not_accepted: "phoneCountryNotAcceptedText",
  payment_method_unavailable: "paymentMethodUnavailableMessage",
  cash_on_delivery_amount: "paymentMethodUnavailableMessage",
  gift_card_remainder_too_small: "paymentMethodUnavailableMessage",
};

/** The canonical address fields by their checkout label. */
const ADDRESS_LABEL: Readonly<Record<string, CheckoutLanguageKey>> = {
  name: "customerNameLabel",
  line1: "shippingAddressLabel",
  line2: "shippingAddressLine2Label",
  dependentLocality: "shippingDependentLocalityLabel",
  locality: "shippingLocalityLabel",
  adminArea: "shippingAdminAreaLabel",
  postalCode: "shippingPostalCodeLabel",
};

/** An order field the API's schema refused, by its own words. */
const FIELD_COPY: Readonly<Record<string, CheckoutLanguageKey>> = {
  customerName: "nameRequiredText",
  customerPhone: "phoneIntlInvalidText",
  customerEmail: "emailInvalidText",
  customerWhatsapp: "whatsappInvalidText",
  shippingAddress: "addressRequiredText",
  city: "cityZoneRequiredText",
  zone: "cityZoneRequiredText",
  area: "cityZoneRequiredText",
  phone: "phoneIntlInvalidText",
  countryCode: "noDeliveryToAddressText",
};

/** What the refusal's own details say to put right, or null when they name nothing the buyer typed. */
function refusedDetailText(details: unknown, copy: CheckoutLanguageData): string | null {
  // A schema's issues are the details themselves, each naming the body field first in its path.
  const issues = Array.isArray(details) ? details : isRecord(details) && Array.isArray(details.issues) ? details.issues : [];
  const reason = isRecord(details) && typeof details.reason === "string" ? details.reason : "";
  if (Object.hasOwn(REASON_COPY, reason)) return copy[REASON_COPY[reason]!];
  const billing = reason.startsWith("billing_");
  if (billing && issues.length === 0) return checkoutText(copy.billingFieldRequiredText, { field: copy.billingHeadingText });
  for (const issue of [...issues, details]) {
    if (!isRecord(issue)) continue;
    const field = String(issue.field ?? (Array.isArray(issue.path) ? issue.path[0] : ""));
    // The order's own address fields (`shippingPostalCode`, `billingLocality`) name the canonical one.
    const rule = field.replace(/^(shipping|billing)(?=.)/, "").replace(/^./, (first) => first.toLowerCase());
    if (Object.hasOwn(FIELD_COPY, field)) return copy[FIELD_COPY[field]!];
    if (Object.hasOwn(ADDRESS_LABEL, rule)) {
      const text = addressProblemMessage(rule, issue.code === "required" ? "required" : "invalid", copy[ADDRESS_LABEL[rule]!], copy);
      return billing || field.startsWith("billing") ? `${copy.billingHeadingText}: ${text}` : text;
    }
  }
  return null;
}

/** The order's lines, to name the item and input a refusal is about. */
type FailureLines = ReadonlyArray<{ productName: string; variantLabel?: string | null; properties?: ReadonlyArray<{ key: string; label: string }> }>;

/**
 * A file the order could not take (`upload_unavailable`: already sent with
 * another order, expired, or copied from another device): the real reason
 * and what to do, naming the input and item when the refusal names its key.
 */
function uploadUnavailableText(details: unknown, lines: FailureLines | undefined, locale: string): string {
  const words = buyerApiErrorCopy(locale);
  const key = isRecord(details) && typeof details.key === "string" ? details.key : null;
  for (const line of key ? lines ?? [] : []) {
    const input = line.properties?.find((property) => property.key === key);
    if (input) {
      const item = line.variantLabel ? `${line.productName} (${line.variantLabel})` : line.productName;
      return checkoutText(words.uploadUnavailableNamed, { input: input.label, item });
    }
  }
  return words.uploadUnavailable;
}

/**
 * Order refusals use the merchant's checkout catalogue, never API prose. A
 * rate limit says the wait its `details.retryAfterSeconds` names.
 */
export function checkoutOrderFailureText(
  status: number | undefined,
  _message: string,
  copy: CheckoutLanguageData,
  errorCode?: string,
  details?: unknown,
  context: { lines?: FailureLines; locale?: string } = {},
): string {
  if (errorCode === "market_prices_unavailable") return buyerApiErrorCopy(context.locale ?? pageLanguage()).marketPricesUnavailable;
  if (status !== undefined && status >= 500) {
    return status >= 502 && status <= 504 ? copy.checkoutUnavailableMessage : copy.orderProcessingFailedText;
  }
  const refused = refusedDetailText(details, copy);
  if (refused) return refused;
  const kind = buyerApiErrorKind({ errorCode, details }, status);
  switch (kind) {
    case "signIn": return copy.signInToCheckoutText;
    case "conflict": return copy.checkoutConflictText;
    case "rateLimited": return checkoutRateLimitedText(copy, copy.tooManyCheckoutAttemptsText, refusalWaitSeconds({ details }));
    case "purchaseOptionUnavailable": return copy.checkoutUnavailableMessage;
    // Not "changed in another tab": the file itself is the reason, and the line says what to do.
    case "uploadUnavailable": return uploadUnavailableText(details, context.lines, context.locale ?? pageLanguage());
    case "appUnavailable": return copy.checkoutAppUnavailableText;
    case "paymentWindowExpired": return copy.paymentRateExpiredText;
    case "priceChanged": return copy.totalChangedReviewText;
    // The store asks for the terms box: the merchant's own words for it.
    case "termsRequired": return copy.termsRequiredText;
    case "stock": case "notFound": return copy.cartItemChangedText;
    case "invalid": case "forbidden": case "unavailable": case undefined: return copy.orderProcessingFailedText;
    // Not a checkout-language phrase (merchants never word it): the storefront catalogue, in the page's language.
    default: return buyerApiErrorCopy(context.locale ?? pageLanguage())[kind];
  }
}

