import type { DateUnavailableProblem } from "@scalius/shared/line-date-input";
import { dateProblemText } from "./date-input-copy";
import { buyerApiErrorCopy, type BuyerApiErrorKind } from "./buyer-api-error-copy";
import { checkoutText } from "./checkout-text";
import { pageWait, refusalWaitSeconds } from "./rate-limit-wait";
import { pageLanguage } from "./store-time-zone";

/**
 * The one mapping of the API's refusal codes to the buyer's words: every
 * code the API answers a buyer with has a kind here (buyer-api-errors.test.ts
 * reads the codes the API's buyer modules declare and fails on one without).
 */
export const CODE_KIND: Readonly<Record<string, BuyerApiErrorKind>> = {
  unauthorized: "signIn", customer_sign_in_required: "signIn", authentication_required: "signIn",
  forbidden: "forbidden", not_found: "notFound", conflict: "conflict",
  // The same send key used again for different content (a message posted twice with edits): reload and send once more.
  idempotency_key_reused: "conflict",
  validation_error: "invalid", invalid_input: "invalid", bad_request: "invalid",
  rate_limited: "rateLimited", too_many_requests: "rateLimited",
  code_not_sent: "codeNotSent", last_code_works: "lastCodeWorks",
  code_recently_sent: "codeJustSent", code_limit_reached: "codeLimitReached",
  code_refused: "codeRefused", invalid_code: "codeRefused", invalid_otp: "codeRefused", otp_expired: "codeRefused", code_expired: "codeRefused",
  otp_unavailable: "codesUnavailable", code_channel_unavailable: "codesUnavailable", no_code_channel: "noCodeChannel",
  quantity_unavailable: "stock", insufficient_stock: "stock", out_of_stock: "stock",
  variant_required: "variantRequired", variant_mismatch: "variantRequired",
  properties_required: "propertiesInvalid", properties_invalid: "propertiesInvalid",
  date_unavailable: "dateUnavailable",
  confirmation_required: "confirmationRequired", decision_required: "decisionRequired",
  terms_acceptance_required: "termsRequired",
  checkout_app_unavailable: "appUnavailable",
  fulfilment_unavailable: "fulfilmentUnavailable", purchase_option_unavailable: "purchaseOptionUnavailable",
  purchase_options_conflict: "purchaseOptionsConflict", add_on_unavailable: "addOnUnavailable",
  upload_unavailable: "uploadUnavailable",
  // The upload control words these with the field's own types and sizes; elsewhere they read as invalid input.
  upload_type_not_accepted: "invalid", upload_too_large: "invalid", upload_input_unknown: "invalid",
  // A form with files on an app's page has words of its own (@scalius/shared/plugins/page-file-problems).
  upload_too_many: "invalid", uploads_full: "unavailable",
  attachments_pending: "attachmentsPending", uploads_pending: "uploadsPending",
  answers_too_many: "answersTooMany", warranty_not_active: "warrantyNotActive", warranty_expired: "warrantyNotActive", warranty_claim_open: "warrantyClaimOpen",
  product_unavailable: "notFound", variant_unavailable: "notFound",
  price_changed: "priceChanged", storefront_checkout_quote_conflict: "priceChanged",
  payment_rate_expired: "paymentWindowExpired",
  payment_held: "paymentHeld",
  checkout_expired: "checkoutExpired", discount_already_used: "discountAlreadyUsed",
  payment_attempts_exhausted: "paymentAttemptsExhausted",
  payment_session_processing: "processing", payment_session_processing_timeout: "processing",
  service_unavailable: "unavailable", internal_server_error: "unavailable",
  card_declined: "cardDeclined", expired_card: "cardExpiry",
  invalid_number: "cardNumber", incomplete_number: "cardNumber", incorrect_number: "cardNumber",
  incorrect_cvc: "cardCvc", invalid_cvc: "cardCvc", incomplete_cvc: "cardCvc",
  invalid_expiry_month: "cardExpiry", invalid_expiry_year: "cardExpiry", invalid_expiry_year_past: "cardExpiry", incomplete_expiry: "cardExpiry",
  incorrect_zip: "cardPostal", incomplete_zip: "cardPostal", invalid_zip: "cardPostal",
  payment_intent_authentication_failure: "cardAuthentication",
};

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

/** Select catalogue keys from machine fields only. API and provider prose is never buyer copy. */
export function buyerApiErrorKind(payload: unknown, status?: number): BuyerApiErrorKind | undefined {
  const outer = record(payload);
  const inner = record(outer?.error) ?? outer;
  const rawCode = typeof payload === "string" ? payload : inner?.code ?? inner?.errorCode ?? outer?.errorCode;
  const code = typeof rawCode === "string" ? rawCode.toLowerCase() : undefined;
  // Not the connection: the store has no exchange rate to sell in this market with.
  if (code === "market_prices_unavailable") return "marketPricesUnavailable";
  // Nor this: the store's sender did not take the code, and another way may.
  if (code === "code_not_sent") return record(inner?.details)?.reason === "last_code_works" ? "lastCodeWorks" : "codeNotSent";
  // Server failures never expose a validation or provider detail even if its code is recognized.
  if (status === 0 || status === 408 || (status !== undefined && status >= 500)) return "unavailable";
  const details = record(inner?.details) ?? record(outer?.details);
  const reason = details?.reason;
  if (typeof reason === "string" && Object.hasOwn(CODE_KIND, reason)) return CODE_KIND[reason];
  if (typeof inner?.decline_code === "string" && inner.decline_code) return "cardDeclined";
  if (typeof code === "string" && Object.hasOwn(CODE_KIND, code)) return CODE_KIND[code];
  switch (status) {
    case 400: case 422: return "invalid";
    case 401: return "signIn";
    case 403: return "forbidden";
    case 404: case 410: return "notFound";
    case 409: return "conflict";
    case 429: return "rateLimited";
    default: return undefined;
  }
}

/**
 * A rate limit in the page's words: the wait the API named ("Try again in
 * 11:10", the page's digits), else a sentence that promises no time.
 */
export function rateLimitedText(seconds: number | undefined, locale: string = pageLanguage()): string {
  const copy = buyerApiErrorCopy(locale);
  return seconds ? checkoutText(copy.rateLimitedWait, { time: pageWait(seconds) }) : copy.rateLimited;
}

/**
 * Use the rendered page's language by default; callers may supply their
 * localized operation fallback. A rate limit says the wait its body
 * (`details.retryAfterSeconds`) or `headers` (Retry-After) name, unless the
 * caller counts that wait down itself (`showWait: false`).
 */
export function buyerApiErrorText(
  payload: unknown,
  options: { locale?: string | null; status?: number; fallback?: string; headers?: Pick<Headers, "get"> | null; showWait?: boolean } = {},
): string {
  const locale = options.locale ?? pageLanguage();
  const copy = buyerApiErrorCopy(locale);
  const kind = buyerApiErrorKind(payload, options.status);
  if (kind === "rateLimited") {
    return rateLimitedText(options.showWait === false ? undefined : refusalWaitSeconds(payload, options.headers), locale);
  }
  // A day that has become impossible: the first one that is not, or whatever else is wrong with it.
  const problem = kind === "dateUnavailable" ? (payload as { dateProblem?: DateUnavailableProblem }).dateProblem : undefined;
  if (problem) return dateProblemText(problem, locale);
  return kind ? copy[kind] : options.fallback ?? copy.failed;
}
