import { checkoutAttributesSchema, readCheckoutAttributes } from "@scalius/shared/plugins";
import { MAX_LINE_QUANTITY, MAX_ORDER_LINES } from "@scalius/shared/order-limits";
// Checkout: the idempotent storefront order commit.
import { z } from "@hono/zod-openapi";
import { minorMoney } from "@scalius/shared/money-field";
import type { OrderVisit } from "@scalius/shared/order-visit";
import { AgentStorefrontContextRevisionConflictError, assertContextCartNotOrdered } from "@scalius/core/modules/agent-storefront";
import { contextBillingFallback } from "./tax-quote";
import { contextCartFields, lazyCallCustomerId, type CheckoutHandlerContext, type ContextCheckoutCall } from "./context-checkout";
import { OrderStatus, PaymentMethod, PaymentStatus, InventoryPool } from "@scalius/database/schema";
import { discountCodesSchema } from "../../schemas/storefront-discounts";
import { isPaymentMethodId, type PaymentProviders } from "@scalius/core/modules/payments";
import { parseContactPhone } from "@scalius/shared/customer-utils";
import { refineDeliveryLine } from "@scalius/core/modules/orders";
import { readMasterSecret } from "@scalius/shared/runtime-secrets";
import { workerCacheHint } from "@scalius/shared/worker-cache-hint";
import { requestCourierProviders } from "../../plugins/providers/courier";
import { recordCheckoutMarketingConsent } from "@scalius/core/modules/customer-marketing";
import { getDecimalPlaces } from "@scalius/shared/currency";
import { fromMinor } from "@scalius/shared/money";
import { isSettledAtCheckout } from "@scalius/shared/order-payment-methods";
import type { CheckoutPaymentMethodId } from "@scalius/core/modules/checkout";
import {
    assertStorefrontCheckoutQuoteFingerprint,
    buildStorefrontCheckoutQuoteFingerprint,
} from "@scalius/core/modules/checkout/browser";
import {
    assertStorefrontAppPaymentMethod,
    assertStorefrontGiftCardTenderReviewed,
    buildContextCheckoutAttemptIdentity,
    commitStorefrontOrderPayload,
    createAppLinePricer,
    createAtomicCheckoutAttempt,
    createCartTransformer,
    createStorefrontOrder,
    createTrustedStorefrontCheckoutPolicySnapshot,
    resolveExistingCheckoutAttempt,
    runStorefrontOrderPostCommitSideEffects,
    assertCheckoutPhoneCountry,
    assertStorefrontCheckoutPolicy,
    checkoutKeepsMethod,
    loadStorefrontCheckoutReads,
    offeredDeferredMethods,
    orderPaymentFlow,
    methodRefusal,
    PAYMENT_METHOD_UNAVAILABLE_REASON,
    payableMethods,
    paymentCountryIsStore,
    paymentCountryOf,
    type OrderPaymentFacts,
    resolveOrderDeferredTerms,
    type StorefrontCheckoutAuthoritySnapshot,
    type StorefrontCheckoutSettingsSnapshot,
} from "@scalius/core/modules/checkout";
import { createCheckoutAppFunctions, requestBuyerLanguage } from "../../plugins/checkout-functions";
import { paymentProvidersFromRegistrations } from "../../plugins/providers/payment";
import { requestProviderRuntime } from "../../plugins/providers/runtime";
import { requestAppProviders } from "../../plugins/providers/app-providers";
import { processTaxDocumentCommandsForOrder } from "@scalius/core/modules/tax";
import { resolveOrderConsent, resolveOrderTrackingSnapshot } from "@scalius/core/integrations/tracking/signals";
import { typedPhoneCountry } from "@scalius/core/utils/store-country";
import type { Database } from "@scalius/database/client";
import { DELIVERY_HIERARCHY_COUNTRY } from "@scalius/shared/markets";
import { getOptionalExecutionContext } from "../../utils/execution-context";
import { autoFulfilAfterResponse } from "../../background/auto-fulfil";
import { AppError, ValidationError, RateLimitError } from "../../utils/api-error";
import {
  CUSTOMER_SESSION_ENDED_HEADER,
  CUSTOMER_SIGN_IN_REQUIRED_MESSAGE,
} from "@scalius/shared/customer-auth-policy";
import { getCredentialEncryptionKey, getCustomerSessionHashKey } from "../../utils/encryption-key";
import { getTrustedClientIpFromRequest } from "../../utils/client-ip";
import { isWithinRateLimit, RATE_LIMIT_WINDOW_SECONDS } from "../../utils/rate-limit";
import { storeLimits } from "@scalius/shared/capacity";
import { enforceCheckoutStepLimit } from "../../utils/checkout-rate-limit";
import { created } from "../../utils/api-response";
import { errorResponses, serviceUnavailableResponse, conflictResponse } from "../../schemas/responses";
import { cartInputBudget, linePropertiesInputSchema, linePurchaseOptionsInputSchema } from "../../schemas/order-lines";
import { billingAddressBodyShape } from "../../schemas/billing-address";
import {
    checkoutPresenceSchema,
    getCustomerSessionTokenFromRequest,
    giftCardHandlesSchema,
    persistedStorefrontVariantIdSchema,
} from "./shared";
import { notificationSender } from "../../background/notification-sender";


type CheckoutCustomerIdentity = {
  customerId: string;
  source: "authenticated";
  /** The account is tax-exempt (read with its session); null: it pays tax. */
  taxExemption: { exemptionId: string | null } | null;
} | null;
type CheckoutSettingsSnapshot = StorefrontCheckoutSettingsSnapshot;
type CheckoutOrderPolicyResult = {
  customerIdentity: CheckoutCustomerIdentity;
  checkoutSettings: CheckoutSettingsSnapshot;
  /** The request carried a session that no longer signs anyone in (the storefront clears its cookies). */
  sessionEnded: boolean;
};

type CheckoutDiagnosticPhase =
  | "attempt"
  | "authority"
  | "policy"
  | "prepare"
  | "rate_limit"
  | "commit"
  | "post_commit";

function createCheckoutDiagnostics(env: Env): {
  mark: (phase: CheckoutDiagnosticPhase) => void;
  apply: (context: { header: (name: string, value: string) => void }) => void;
} | null {
  if (
    (env as unknown as Record<string, unknown>).CHECKOUT_LOADTEST_DIAGNOSTICS
      !== "1"
  ) {
    return null;
  }
  let last = performance.now();
  const durations: Array<{ phase: CheckoutDiagnosticPhase; durationMs: number }> = [];
  return {
    mark(phase) {
      const now = performance.now();
      durations.push({ phase, durationMs: Math.max(0, now - last) });
      last = now;
    },
    apply(context) {
      context.header(
        "Server-Timing",
        durations.map(({ phase, durationMs }) =>
          `${phase};dur=${durationMs.toFixed(1)}`
        ).join(", "),
      );
    },
  };
}

async function enforceCheckoutRateLimits(
  env: Env,
  request: Request,
  contact: { customerPhone: string | null; customerEmail: string | null },
): Promise<void> {
  // The buyer's phone, or their email for an order placed without one.
  const [ipAllowed, phoneAllowed] = await Promise.all([
    isWithinRateLimit(env, "RL_STANDARD", "checkout-ip", getTrustedClientIpFromRequest(request, env), storeLimits().requests.ordersPerMinute),
    contact.customerPhone
      ? isWithinRateLimit(env, "RL_STRICT", "checkout-phone", contact.customerPhone)
      : isWithinRateLimit(env, "RL_STRICT", "checkout-email", contact.customerEmail?.trim().toLowerCase() ?? ""),
  ]);
  if (!ipAllowed || !phoneAllowed) {
    throw new RateLimitError("Too many order requests. Please try again in a minute.", RATE_LIMIT_WINDOW_SECONDS);
  }
}

function assertCheckoutOrderPolicy(
  customerPhone: string | null,
  paymentMethod: CheckoutPaymentMethodId,
  authority: Pick<
    StorefrontCheckoutAuthoritySnapshot,
    "checkoutSettings" | "allowedCountries" | "activePaymentMethods"
  >,
  providers: PaymentProviders,
  /** The request's session, read in the checkout's batch: whether one was sent and whom it signs in. */
  session: { sent: boolean; customerId: string | null; taxExemption?: { exemptionId: string | null } | null },
): CheckoutOrderPolicyResult {
  const checkoutSettings = authority.checkoutSettings;
  const checkoutSettingsSnapshot = isSettledAtCheckout(paymentMethod)
    ? assertContactPolicy(customerPhone, authority)
    : assertStorefrontCheckoutPolicy(
      customerPhone,
      paymentMethod,
      authority,
      providers,
    );

  if (session.customerId) {
    return {
      customerIdentity: { customerId: session.customerId, source: "authenticated", taxExemption: session.taxExemption ?? null },
      checkoutSettings: checkoutSettingsSnapshot,
      sessionEnded: false,
    };
  }
  // A store that sells to guests takes the order as a guest's, also when the
  // browser still holds a session that ended (Shopify): an old cookie is no
  // reason to stop a buyer who never asked to sign in.
  if (checkoutSettings?.guestCheckoutEnabled ?? true) {
    return { customerIdentity: null, checkoutSettings: checkoutSettingsSnapshot, sessionEnded: session.sent };
  }
  throw new AppError(401, "customer_sign_in_required", CUSTOMER_SIGN_IN_REQUIRED_MESSAGE);
}

/**
 * An order the buyer's gift cards cover, or one that costs nothing, needs no
 * enabled payment method; the contact rules still hold. Prepare refuses
 * `gift_card` unless the cards cover the whole order, and `none` unless it is free.
 */
function assertContactPolicy(
  customerPhone: string | null,
  authority: Pick<StorefrontCheckoutAuthoritySnapshot, "checkoutSettings" | "allowedCountries">,
): CheckoutSettingsSnapshot {
  assertCheckoutPhoneCountry(customerPhone, authority.allowedCountries);
  return {
    checkoutMode: authority.checkoutSettings.checkoutMode,
    partialPaymentEnabled: authority.checkoutSettings.partialPaymentEnabled,
    partialPaymentAmount: authority.checkoutSettings.partialPaymentAmount,
  };
}

const trackingId = z.string().trim().max(512).nullable();
/**
 * What the storefront's checkout proxy read from the buyer's own request:
 * the stored consent choice (null when none), Global Privacy Control and the
 * first-party match signals. The API keeps only what that consent allows.
 */
const checkoutTrackingSignalsSchema = z.object({
  consent: z.object({ analytics: z.boolean(), marketing: z.boolean(), saleOfData: z.boolean() }).strict().nullable(),
  gpc: z.boolean(),
  fbp: trackingId,
  fbc: trackingId,
  ttp: trackingId,
  ttclid: trackingId,
  gaClientId: trackingId,
  gaSessionId: trackingId,
  gclid: trackingId,
  clientIp: z.string().trim().max(64).nullable(),
  userAgent: z.string().max(512).nullable(),
}).strict().openapi({
  description: "The buyer's consent choice and first-party tracking ids, read by the storefront from its own cookies. Never required; stored only when a server tracking destination is on.",
});

/** The order as checkout prepares it: the buyer's submit merged with the context's cart, delivery, codes and presence. */
const createOrderSchema = z.object({
  presence: checkoutPresenceSchema.openapi({
    description: "The storefront presence the buyer orders on (`bn`, `en-in`); omit at the root. The order keeps it: the buyer's emails and SMS speak its language and link into it.",
  }),
  checkoutRequestId: z
    .string()
    .trim()
    .min(16, "Checkout request id is required")
    .max(128, "Checkout request id is too long")
    .regex(/^[A-Za-z0-9:_-]+$/, "Checkout request id contains unsupported characters"),
  expectedQuoteFingerprint: z
    .string()
    .regex(/^taxq_[A-Za-z0-9_-]{22}$/, "A current reviewed checkout quote is required")
    .openapi({
      description: "Exact authoritative quote fingerprint reviewed by the buyer before submitting the order.",
    }),
  customerName: z
    .string()
    .trim()
    .min(1, "Customer name is required")
    .max(100, "Customer name must be less than 100 characters"),
  /**
   * Read in the shipping country (`shippingCountryCode`): a national number
   * there becomes E.164. Null or empty only when the shared contact rule
   * lets the order go without one (Customer accounts opt-in, only digital or
   * service lines, paid in full online, outside Bangladesh); email is then
   * required. Otherwise the order is refused (`details.reason: phone_required`).
   */
  customerPhone: z.string().trim().max(32, "Phone number too long").nullable().optional(),
  customerEmail: z.email().nullable(),
  /** Kept only when Customer accounts asks for a separate WhatsApp number. */
  customerWhatsapp: z.string().trim().max(32).nullable().optional(),
  /**
   * The shipping country (MARKETS-DESIGN D7): one an active market sells to.
   * Absent means Bangladesh, whose City/Thana/Area form sends `city`, `zone`
   * and `area` instead of a locality. Another country sends what its rules
   * require (GET /api/v1/address-rules/{countryCode}). An order with nothing
   * to ship sends none: its country is its billing country.
   */
  shippingCountryCode: z.string().trim().length(2).nullable().optional(),
  /**
   * The first street line, required only when something ships: a physical
   * line with a delivery rate. Pickup, service-only and digital orders omit
   * the address (and it is ignored if sent).
   */
  shippingAddress: z
    .string()
    .max(500, "Address must be less than 500 characters")
    .nullable()
    .optional(),
  shippingAddressLine2: z.string().trim().max(200).nullable().optional(),
  shippingDependentLocality: z.string().trim().max(120).nullable().optional(),
  shippingLocality: z.string().trim().max(120).nullable().optional(),
  shippingAdminArea: z.string().trim().max(120).nullable().optional(),
  shippingPostalCode: z.string().trim().max(20).nullable().optional(),
  city: z.string().min(1, "City is required").max(180).nullable().optional(),
  zone: z.string().min(1, "Zone is required").max(180).nullable().optional(),
  area: z.string().max(180).nullable().optional(),
  ...billingAddressBodyShape,
  attributes: checkoutAttributesSchema.optional(),
  notes: z
    .string()
    .max(500, "Notes must be less than 500 characters")
    .nullable(),
  items: z.array(
    z.object({
      cartKey: z.string().min(1).max(256).optional().nullable(),
      productId: z.string().min(1, "Product is required").max(180),
      variantId: persistedStorefrontVariantIdSchema,
      quantity: z.number().int("Quantity must be a whole number").min(1, "Quantity must be at least 1").max(MAX_LINE_QUANTITY, `Quantity must be at most ${MAX_LINE_QUANTITY}`),
      /** The unit price the buyer saw, when the cart carries one; the reviewed quote's fingerprint fences the price either way. */
      price: z.number().min(0, "Price must be greater than or equal to 0").optional(),
      productName: z.string().max(255).optional().nullable(),
      variantLabel: z.string().max(500).optional().nullable(),
      properties: linePropertiesInputSchema,
      purchaseOptions: linePurchaseOptionsInputSchema,
    }),
  ).min(1, "At least one item is required").max(MAX_ORDER_LINES, `Checkout supports at most ${MAX_ORDER_LINES} line items.`).superRefine(cartInputBudget),
  discountCodes: discountCodesSchema,
  shippingCharge: z
    .number()
    .min(0, "Shipping charge must be greater than or equal to 0"),
  /** A delivery or pickup rate; required when a line is physical. */
  shippingMethodId: z.string().max(180).optional().nullable(),
  shippingRateToken: z.string().min(1).max(2048).optional().nullable(),
  /**
   * `cod`, a gateway id (`stripe`, or an app provider's
   * `<plugin id>:<provider id>`), `gift_card` only when the applied gift
   * cards cover the whole order, or `none` only when it costs nothing. Checkout accepts only methods enabled now.
   */
  paymentMethod: z
    .string()
    .max(160)
    .refine((method) => isPaymentMethodId(method) || isSettledAtCheckout(method), "Unsupported payment method")
    .default(PaymentMethod.COD),
  inventoryPool: z
    .enum([InventoryPool.REGULAR, InventoryPool.PREORDER, InventoryPool.BACKORDER])
    .default(InventoryPool.REGULAR),
  giftCards: giftCardHandlesSchema,
  /**
   * The buyer ticked the marketing consent checkbox (Customers & marketing),
   * shown in this storefront language. Absent or null: no consent recorded.
   * Never required; recorded after the order commits.
   */
  marketingConsent: z.object({ language: z.string().trim().max(16).nullable(), channels: z.array(z.enum(["email", "sms", "whatsapp"])).min(1).max(3) }).strict().nullable().optional(),
  termsAccepted: z.boolean().optional().openapi({
    description: "The buyer ticked \"I agree to the terms\". Required (true) when the store asks for it (checkout config `requireTermsAcceptance`): without it the order is refused with `details.reason: terms_acceptance_required`. The order records the agreement.",
  }),
  trackingSignals: checkoutTrackingSignalsSchema.nullable().optional(),
  expectedAmountDueMinor: z.number().int().nonnegative().optional().openapi({
    description: "The amount due the buyer reviewed in the tax quote (`amountDueMinor`). Required with gift cards: a card that changed since then is a 409 gift_card_changed.",
  }),
}).superRefine((order, context) => {
  if ((order.giftCards?.length ?? 0) > 0 && order.expectedAmountDueMinor === undefined) {
    context.addIssue({
      code: "custom",
      path: ["expectedAmountDueMinor"],
      message: "The reviewed amount due is required with gift cards.",
    });
  }
  refineDeliveryLine(order, context);
});

/** An order whose numbers are read (`readOrderNumbers`). */
type CreateOrderInput = Omit<z.infer<typeof createOrderSchema>, "customerPhone"> & { customerPhone: string | null };

/**
 * The order with its phone and WhatsApp number in E.164. The phone is customer
 * identity and the code-sign-in channel, so a number typed without its country
 * code is read in the address country (MARKETS-DESIGN D7), an order that ships
 * nothing in its billing country, and without either in the main market's one
 * country. Whether
 * this order may go without a phone is the shared contact rule, applied once
 * its lines and payment are known (core checkout `assertOrderContact`); a
 * WhatsApp number that can't be read is refused there, if the store takes one.
 */
async function readOrderNumbers(db: Database, order: z.infer<typeof createOrderSchema>): Promise<CreateOrderInput> {
  const typedPhone = order.customerPhone?.trim() || null;
  const typedWhatsapp = order.customerWhatsapp?.trim() || null;
  const country = await typedPhoneCountry(db, [typedPhone, typedWhatsapp],
    order.shippingCountryCode ?? (order.city ? DELIVERY_HIERARCHY_COUNTRY : order.billingCountryCode));
  const whatsapp = typedWhatsapp ? parseContactPhone(typedWhatsapp, { country }) : null;
  const read = { ...order, customerPhone: null, ...(whatsapp?.ok ? { customerWhatsapp: whatsapp.value } : {}) };
  if (!typedPhone) return read;
  const phone = parseContactPhone(typedPhone, { country });
  if (phone.ok) return { ...read, customerPhone: phone.value };
  throw new ValidationError("Invalid input data", [{
    code: "custom",
    path: ["customerPhone"],
    message: phone.reason === "too_short" || phone.reason === "country_missing" || phone.reason === "bd_mobile_required" ? phone.message : "Enter a valid phone number",
  }]);
}

const idempotencyKeySchema = z.string()
  .trim()
  .min(16)
  .max(128)
  .regex(/^[A-Za-z0-9:_-]+$/);

export const checkoutIdempotencyHeadersSchema = z.object({
  "idempotency-key": idempotencyKeySchema.optional().openapi({
    description: "Standard retry key. May replace body.idempotencyKey; if both are sent they must match.",
  }),
});

/**
 * What the buyer submits: who they are, where it goes, how they pay, and the
 * context revision and quote they reviewed. The cart, delivery selection,
 * discount codes and presence are the context's.
 */
export const checkoutSubmitBodySchema = z.object({
  expectedRevision: z.number().int().min(1).openapi({ description: "The context revision of the quote the buyer reviewed (`contextRevision`)." }),
  expectedQuoteFingerprint: z.string().regex(/^taxq_[A-Za-z0-9_-]{22}$/, "A current reviewed checkout quote is required").openapi({
    description: "Exact quote fingerprint reviewed and confirmed by the buyer before this submit.",
    example: "taxq_abcdefghijklmnopqrstuv",
  }),
  idempotencyKey: idempotencyKeySchema.optional().openapi({ description: "Retry key: a retry with the same key and details replays the order. May come as the Idempotency-Key header." }),
  customerName: z.string().trim().min(1, "Customer name is required").max(100, "Customer name must be less than 100 characters"),
  customerPhone: z.string().trim().max(32, "Phone number too long").nullable().optional().openapi({
    example: "+8801712345678",
    description: "Customer phone number, read in the delivery country (international E.164 form avoids ambiguity, for example +8801712345678). Null only when the store lets this order go without one: only digital or service lines, paid in full online, outside Bangladesh; customerEmail is then required.",
  }),
  customerEmail: z.email().nullable(),
  customerWhatsapp: z.string().trim().max(32).nullable().optional().openapi({ description: "Kept only when the store asks for a separate WhatsApp number." }),
  shippingAddress: z.string().max(500, "Address must be less than 500 characters").nullable().optional().openapi({
    description: "Street address. Required only when a line ships; omit it for a pickup method or a cart with nothing physical.",
  }),
  shippingAddressLine2: z.string().trim().max(200).nullable().optional(),
  shippingDependentLocality: z.string().trim().max(120).nullable().optional(),
  shippingLocality: z.string().trim().max(120).nullable().optional().openapi({
    description: "Outside Bangladesh: the city or town, when the country's address rules ask for it (storefront.address_rules.get).",
  }),
  ...billingAddressBodyShape,
  attributes: checkoutAttributesSchema.optional(),
  notes: z.string().max(500, "Notes must be less than 500 characters").nullable(),
  shippingRateToken: z.string().min(1).max(2048).optional().nullable(),
  paymentMethod: z
    .string()
    .max(160)
    .refine((method) => isPaymentMethodId(method) || isSettledAtCheckout(method), "Unsupported payment method")
    .default(PaymentMethod.COD)
    .openapi({ description: "`cod`, a gateway id or an app provider's `<plugin id>:<provider id>` (online methods continue to secure payment), `gift_card` only when the applied gift cards cover the whole order, or `none` only when it costs nothing: what the quote's `allowedPaymentMethods` says." }),
  giftCards: giftCardHandlesSchema,
  expectedAmountDueMinor: minorMoney(z.number().int().nonnegative(), "order").optional().openapi({
    description: "The amount due the buyer reviewed in the quote (`amountDueMinor`, the order's currency). Required with gift cards: a card that changed since then is a 409 gift_card_changed.",
  }),
  marketingConsent: z.object({ language: z.string().trim().max(16).nullable(), channels: z.array(z.enum(["email", "sms", "whatsapp"])).min(1).max(3) }).strict().nullable().optional(),
  termsAccepted: z.boolean().optional().openapi({
    description: "The buyer agreed to the store's terms. Required (true) when the checkout config says `requireTermsAcceptance`: without it submit is refused with `details.reason: terms_acceptance_required`.",
  }),
}).strict();

/** The header a browser's submit carries its consent and tracking ids in (the storefront reads them from its own cookies). */
export const STOREFRONT_TRACKING_SIGNALS_HEADER = "X-Storefront-Tracking-Signals";

/** A browser's tracking signals, from its header: null for anything that is not one (never a refusal). */
export function readStorefrontTrackingSignals(value: string | undefined) {
  if (!value || value.length > 4_096) return null;
  try {
    const parsed = checkoutTrackingSignalsSchema.safeParse(JSON.parse(value));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

export type CheckoutSubmitBody = z.infer<typeof checkoutSubmitBodySchema>;

/** Refuses a method the order's facts rule out, with the words and the reason the checkout page repairs. */
function assertMethodPays(method: string, facts: OrderPaymentFacts, providers: PaymentProviders): void {
  const refusal = methodRefusal(method, facts, providers);
  if (refusal) throw new ValidationError(refusal.message, { reason: PAYMENT_METHOD_UNAVAILABLE_REASON });
}

const checkoutCreatedPayloadSchema = z.object({
  status: z.literal("complete"),
  /** The context revision after the order (its cart is now empty). */
  contextRevision: z.number().int().min(1),
  /** A browser's receipt and status bearers (the storefront keeps them in HttpOnly cookies); never given to a buyer agent. */
  checkoutToken: z.string().optional(),
  receiptToken: z.string().optional(),
  statusToken: z.string().optional(),
  orderId: z.string(),
  orderStatus: z.string().optional(),
  paymentStatus: z.string().optional(),
  paymentMethod: z.string(),
  totalAmount: z.number(),
  totalAmountMinor: z.number().int(),
  taxAmount: z.number(),
  taxAmountMinor: z.number().int(),
  taxLabel: z.string(),
  pricesIncludeTax: z.boolean(),
  currencyCode: z.string(),
  decimalPlaces: z.number().int(),
  /** Some line ships to the buyer's address (false for pickup, service-only and digital orders). */
  requiresShipping: z.boolean().optional(),
  /** What is left to pay after gift cards (the total without them). */
  amountDue: z.number().optional(),
  amountDueMinor: z.number().int().optional(),
  /** Paid at commit: the gift cards applied. */
  paidAmountMinor: z.number().int().optional(),
  giftCardTenders: z.array(z.object({
    last4: z.string(),
    applied: z.number(),
    appliedMinor: z.number().int(),
  })).optional(),
  message: z.string(),
});

type CheckoutCreatedPayload = z.infer<typeof checkoutCreatedPayloadSchema>;

export const storefrontCheckoutSubmitSchema = checkoutCreatedPayloadSchema.openapi("StorefrontCheckoutSubmit");

function resolveIdempotencyKey(headerKey: string | undefined, bodyKey: string | undefined): string {
  if (headerKey && bodyKey && headerKey !== bodyKey) {
    throw new ValidationError("Idempotency-Key header must match body.idempotencyKey.");
  }
  const key = headerKey ?? bodyKey;
  if (!key) throw new ValidationError("Idempotency-Key header or body.idempotencyKey is required.");
  return key;
}

/**
 * Places the context's order: the one checkout commit, for a browser and a
 * buyer agent alike. It replays a committed retry first, then requires the
 * context at the reviewed revision and the order at the reviewed quote; the
 * commit fences the revision and clears the cart in the order's batch.
 */
export async function submitContextCheckout(
  c: CheckoutHandlerContext,
  call: ContextCheckoutCall,
  submitted: CheckoutSubmitBody,
  headerIdempotencyKey: string | undefined,
  /** A browser's consent and tracking ids (`STOREFRONT_TRACKING_SIGNALS_HEADER`); a buyer agent has none. */
  trackingSignals: ReturnType<typeof readStorefrontTrackingSignals> = null,
  /** Where the browser's buyer came from (`STOREFRONT_VISIT_HEADER`); an agent's order has its own source. */
  visit: OrderVisit | null = null,
): Promise<CheckoutCreatedPayload> {
  const db = c.get("db");
  const requestUrl = c.req.url;
  const diagnostics = createCheckoutDiagnostics(c.env);
  const { idempotencyKey: bodyIdempotencyKey, ...body } = submitted;
  const idempotencyKey = resolveIdempotencyKey(headerIdempotencyKey, bodyIdempotencyKey);
  const browser = call.state.owner === "browser";
  const contextId = call.state.row.id;
  // A browser's key is its checkout id (its abandoned-checkout snapshot ends with the order).
  const checkoutRequestId = browser ? idempotencyKey : `agent:${contextId}:${idempotencyKey}`;
  // The context's delivery option and place, which its commit leaves as they were.
  const { items: _items, inventoryPool: _pool, presence: _presence, discountCodes: _codes, ...delivery } = contextCartFields(call);
  const attemptIdentity = await buildContextCheckoutAttemptIdentity(
    { checkoutRequestId, customerWhatsapp: body.customerWhatsapp, customerPhone: body.customerPhone },
    // The revision is the submit's precondition, not what was asked: a retry
    // after the commit (the context moved on) still replays the order.
    { contextId, delivery, body: (({ expectedRevision: _revision, ...asked }) => asked)(body) },
  );
  // A buyer agent's tracking signals mean nothing (the storefront reads them from its own buyer's cookies).
  const signals = browser ? trackingSignals : null;
  if (call.state.items.length === 0) {
    // The commit emptied the cart: only a retry of that order replays.
    const replay = await resolveExistingCheckoutAttempt<CheckoutCreatedPayload>(db, attemptIdentity, lazyCallCustomerId(c, call));
    if (replay) return replay.response;
    await assertContextCartNotOrdered(db, call.state, body.expectedRevision);
    throw new ValidationError("Add at least one item before checkout.");
  }
  let data: CreateOrderInput;
  try {
    data = await readOrderNumbers(db, createOrderSchema.parse({
      ...body,
      ...contextCartFields(call),
      checkoutRequestId,
      shippingCharge: 0,
      trackingSignals: signals,
    }));
  } catch (error) {
    if (error instanceof z.ZodError) throw new ValidationError("Invalid input data", error.issues);
    throw error;
  }

  // A buyer agent's cart with nothing physical is billed at its context's delivery place (decided below, once the
  // authority knows what ships); its market reads that country either way, as the quote priced it.
  const agentBilling = contextBillingFallback(call, body);

  try {
    const sessionInput = call.session;
    // What the apps' line prices and cart transforms see besides the cart
    // (and the signed-in buyer, from the read batch).
    const appContext = {
      attributes: data.attributes,
      channel: call.channel,
      destination: data.shippingCountryCode ? { country: data.shippingCountryCode, city: null, zone: null } : null,
      discountCodes: data.discountCodes,
    };
    // One read round trip: idempotency row, checkout authority, the buyer's
    // session and the rows the commit needs. A committed request replays
    // before any policy check.
    const checkoutReads = await loadStorefrontCheckoutReads<CheckoutCreatedPayload>(
      db,
      attemptIdentity,
      {
        items: data.items.map((item) => ({
          cartKey: item.cartKey,
          productId: item.productId,
          variantId: item.variantId,
          quantity: item.quantity,
          price: item.price,
          productName: item.productName,
          variantLabel: item.variantLabel,
          properties: item.properties,
          purchaseOptions: item.purchaseOptions,
        })),
        inventoryPool: data.inventoryPool,
        shippingCountryCode: data.shippingCountryCode,
        city: data.city,
        zone: data.zone,
        area: data.area,
        shippingAdminArea: data.shippingAdminArea,
        shippingPostalCode: data.shippingPostalCode,
        shippingMethodId: data.shippingMethodId,
        shippingRateToken: data.shippingRateToken,
        cod: data.paymentMethod === "cod",
        calculatedRates: {
          couriers: requestCourierProviders(c),
          masterSecret: readMasterSecret(c.env) ?? undefined,
          cache: workerCacheHint(c.env, "courier-rates", 600) ?? undefined,
          credentialEncryptionKey: getCredentialEncryptionKey(c.env as Record<string, unknown>),
        },
        customerEmail: data.customerEmail,
        customerPhone: data.customerPhone,
        presence: data.presence,
        // The order's market prices the lines (MARKETS-DESIGN D5); a segment
        // price list reads the session row of this batch.
        billingCountryCode: data.billingCountryCode ?? agentBilling?.billingCountryCode,
        salesChannelId: call.salesChannelId,
      },
      getCredentialEncryptionKey(c.env as Record<string, unknown>),
      {
        beforePrepare: () => call.buyerRequest ? enforceCheckoutStepLimit(c.env, call.buyerRequest, call.state.row.id, "place") : Promise.resolve(),
        session: sessionInput,
        // App payment providers join from the registrations the read batch carries.
        paymentProviders: (registrations) => paymentProvidersFromRegistrations(requestProviderRuntime(c), registrations),
        // The apps' checkout functions, from the registrations the read batch
        // carried: none means no app work. Placement runs them again (it never
        // trusts the quote's app outcome; the fingerprint compares the totals).
        apps: (registrations) => createCheckoutAppFunctions({
          env: c.env,
          // The buyer's language, as their quote read it: every app word and function run speaks it.
          language: requestBuyerLanguage(data.presence, c.req.header("x-storefront-language")),
          ctx: getOptionalExecutionContext(c) as ExecutionContext | undefined,
          db,
          registrations,
          // Placing the order is the checkout itself: its own IP and phone limits pace it.
          buyerRequest: null,
          // An app refusing every buyer's checkout is counted for the merchant (Home, the app's page).
          countRefusals: true,
        }),
        linePricer: (apps, customerId) => createAppLinePricer(db, apps, { ...appContext, customerId }),
        transformer: (apps, customerId) => createCartTransformer(db, apps, { ...appContext, customerId }),
      },
    );
    const existingAttempt = checkoutReads.existingAttempt;
    const paymentProviders = checkoutReads.paymentProviders;
    diagnostics?.mark("attempt");

    if (existingAttempt) {
      return existingAttempt.response;
    }
    if (call.state.row.revision !== body.expectedRevision) {
      await assertContextCartNotOrdered(db, call.state, body.expectedRevision);
      throw new AgentStorefrontContextRevisionConflictError(contextId, body.expectedRevision, call.state.row.revision);
    }

    const checkoutAuthority = checkoutReads.authority();
    const { currency, cartValidation, deliveryPreflight } = checkoutAuthority;
    if (agentBilling && !deliveryPreflight.fulfilment.requiresDeliveryMethod) data = { ...data, ...agentBilling };
    const apps = checkoutReads.apps;
    diagnostics?.mark("authority");

    // The order's currency: its market's (MARKETS-DESIGN step 6). With the country it is handed over in, it decides whether the order takes the advance.
    // (A cart validated before step 6 carries no money: the authority's shop currency.)
    const orderCurrencyCode = cartValidation.money?.currencyCode ?? currency.currencyCode;
    const paymentCountryCode = paymentCountryOf(deliveryPreflight.fulfilment, deliveryPreflight.address?.countryCode, checkoutAuthority.taxAuthority.originCountry);
    const flow = orderPaymentFlow(checkoutAuthority.checkoutSettings, { currencyCode: orderCurrencyCode, shopCurrencyCode: currency.currencyCode, paymentCountryCode });
    const paymentAuthority = { allowedCountries: checkoutAuthority.allowedCountries, activePaymentMethods: checkoutAuthority.activePaymentMethods };
    const {
      customerIdentity: checkoutCustomerIdentity,
      checkoutSettings,
      sessionEnded,
    } = assertCheckoutOrderPolicy(
      data.customerPhone,
      data.paymentMethod as CheckoutPaymentMethodId,
      { ...paymentAuthority, checkoutSettings: flow },
      paymentProviders,
      sessionInput
        ? { sent: true, customerId: checkoutReads.session()?.customerId ?? null, taxExemption: checkoutReads.session()?.taxExemption ?? null }
        : { sent: false, customerId: null },
    );
    // Paying later (an invoice): only a signed-in buyer the method reaches.
    // Its reads happen only for such an order (payment-terms.ts).
    const deferredTerms = await resolveOrderDeferredTerms(db, {
      method: data.paymentMethod,
      customerId: checkoutCustomerIdentity?.customerId ?? null,
      payment: checkoutAuthority.activePaymentMethods,
      providers: paymentProviders,
    });
    diagnostics?.mark("policy");

    // The quote's own rule (`payableMethods`): what it offered is taken here. What needs no total is
    // refused before anything is prepared; gift cards may still cover the order whatever method was sent.
    const knownFacts: OrderPaymentFacts = {
      flow,
      currencyCode: orderCurrencyCode,
      cashFits: deliveryPreflight.fulfilment.allowsCashOnDelivery,
      paymentCountryCode,
      handedOverAtStore: paymentCountryIsStore(deliveryPreflight.fulfilment),
      deferredOffered: deferredTerms ? offeredDeferredMethods(deferredTerms.eligibility) : undefined,
      due: null,
    };
    if (!data.giftCards?.length && !isSettledAtCheckout(data.paymentMethod)) assertMethodPays(data.paymentMethod, knownFacts, paymentProviders);

    // This remains memory-only until the authoritative order batch. The
    // idempotency row, order, inventory mutation, and receipt either all commit
    // or all roll back together.
    const checkoutAttempt = createAtomicCheckoutAttempt(attemptIdentity);

    const result = await createStorefrontOrder(
      db,
      // Apps that rewrote the lines (`cart.transform`): the order holds the rewritten lines.
      checkoutReads.transform
        ? {
          ...data,
          items: checkoutReads.transform.items.map((item) => ({
            cartKey: item.cartKey ?? undefined,
            productId: item.productId,
            variantId: item.variantId,
            quantity: item.quantity,
            ...(typeof item.price === "number" ? { price: item.price } : {}),
            ...(item.productName ? { productName: item.productName } : {}),
            ...(item.variantLabel ? { variantLabel: item.variantLabel } : {}),
            ...(item.properties !== undefined ? { properties: item.properties as typeof data.items[number]["properties"] } : {}),
            ...(item.purchaseOptions?.length ? { purchaseOptions: [...item.purchaseOptions] } : {}),
          })),
        }
        : data,
      requestUrl,
      {
        orderId: checkoutAttempt.orderId,
        checkoutToken: checkoutAttempt.checkoutToken,
      },
      cartValidation,
      deliveryPreflight,
      checkoutCustomerIdentity ?? undefined,
      {
        code: currency.currencyCode,
        decimalPlaces: getDecimalPlaces(currency.currencyCode),
        priceIncrementMinor: currency.priceIncrementMinor,
      },
      createTrustedStorefrontCheckoutPolicySnapshot({
        partialPaymentEnabled: checkoutSettings.partialPaymentEnabled,
        partialPaymentAmount: checkoutSettings.partialPaymentAmount,
        authorityFence: checkoutAuthority.authorityFence,
        orderCreatedNotificationEnabled:
          checkoutAuthority.sideEffects.orderCreatedNotification,
        metaPurchaseEnabled: checkoutAuthority.sideEffects.metaPurchase,
        contactFields: checkoutAuthority.contactFields,
        shippingCountries: checkoutAuthority.shippingCountries,
        requireFullBillingAddress: checkoutAuthority.checkoutSettings.requireFullBillingAddress,
        requireTermsAcceptance: checkoutAuthority.checkoutSettings.requireTermsAcceptance,
        paymentTermsDays: deferredTerms?.days ?? null,
      }),
      checkoutAuthority.taxAuthority,
      { masterSecret: readMasterSecret(c.env) },
      { apps, channel: call.channel, paymentProviders, enabledMethods: checkoutAuthority.activePaymentMethods.enabledMethods, appProviders: requestAppProviders(c) },
    );

    const trackingRequest = data.trackingSignals
      ? {
        consent: data.trackingSignals.consent,
        gpc: data.trackingSignals.gpc,
        signals: {
          fbp: data.trackingSignals.fbp,
          fbc: data.trackingSignals.fbc,
          ttp: data.trackingSignals.ttp,
          ttclid: data.trackingSignals.ttclid,
          gaClientId: data.trackingSignals.gaClientId,
          gaSessionId: data.trackingSignals.gaSessionId,
          gclid: data.trackingSignals.gclid,
        },
        clientIp: data.trackingSignals.clientIp,
        userAgent: data.trackingSignals.userAgent,
      }
      : null;
    const orderCountry = result.commitPayload.orderData.shippingCountryCode
      ?? result.commitPayload.orderData.billingCountryCode
      ?? null;
    const consentSettings = checkoutAuthority.sideEffects.tracking.consent;
    // Where the buyer came from is marketing's to keep, whatever the browser sent.
    const keepsVisit = browser && resolveOrderConsent({ request: trackingRequest, orderCountry, consentSettings }).marketing;
    result.commitPayload.visit = keepsVisit ? visit : null;

    // The consent snapshot and match signals the server tracking senders use
    // (audit spec S4): committed with the order, none when nothing is on.
    result.commitPayload.trackingSnapshot = resolveOrderTrackingSnapshot({
      request: trackingRequest,
      orderCountry,
      consentSettings,
      destinations: {
        meta: checkoutAuthority.sideEffects.metaPurchase,
        ga4: checkoutAuthority.sideEffects.tracking.ga4,
        tiktok: checkoutAuthority.sideEffects.tracking.tiktok,
      },
    });

    assertStorefrontCheckoutQuoteFingerprint(
      data.expectedQuoteFingerprint,
      await buildStorefrontCheckoutQuoteFingerprint(
        result.taxQuote,
        result.shippingMethod,
        result.linePropertiesHashes,
        readCheckoutAttributes(result.commitPayload.orderData.attributes),
        result.due,
        checkoutKeepsMethod({
          apps, items: cartValidation.items, customerId: checkoutCustomerIdentity?.customerId, channel: call.channel,
          methods: checkoutAuthority.activePaymentMethods.enabledMethods, providers: paymentProviders,
        }),
      ),
    );
    // Then the gift cards: still usable, and the amount due the buyer reviewed.
    assertStorefrontGiftCardTenderReviewed(result.giftCardTender, data.expectedAmountDueMinor);

    const paymentFacts = { ...knownFacts, due: result.due };
    if (!isSettledAtCheckout(result.paymentMethod)) assertMethodPays(result.paymentMethod, paymentFacts, paymentProviders);
    // An app may have hidden the chosen method for this cart. An invoice the
    // merchant lets apps decide must have been allowed by one.
    const gatedTerms = deferredTerms?.eligibility.gated.has(result.paymentMethod) === true;
    if (apps.points.has("checkout.payment_methods") || gatedTerms) {
      await assertStorefrontAppPaymentMethod(apps, result.appCart, result.paymentMethod,
        payableMethods(checkoutAuthority.activePaymentMethods.enabledMethods, paymentFacts, paymentProviders).methods,
        paymentProviders, deferredTerms?.eligibility.gated);
    }
    diagnostics?.mark("prepare");

    // Only authoritative, policy-valid checkouts consume the strict buyer
    // quota; the cart's and its address's budgets already bounded their preparation.
    // All database writes still remain in the single commit below.
    if (call.buyerRequest) await enforceCheckoutRateLimits(c.env, call.buyerRequest, data);
    diagnostics?.mark("rate_limit");

    const executionCtx = getOptionalExecutionContext(c);

    const responsePayload: CheckoutCreatedPayload = {
      status: "complete",
      contextRevision: call.state.row.revision + 1,
      // The bearers go to the browser's own storefront, never to a buyer agent (its order grant authorizes it).
      ...(browser
        ? { checkoutToken: result.checkoutToken, receiptToken: result.checkoutToken, statusToken: checkoutAttempt.statusToken }
        : {}),
      orderId: result.orderId,
      orderStatus: result.commitPayload.orderData.status,
      paymentStatus: result.commitPayload.orderData.paymentStatus,
      paymentMethod: result.paymentMethod,
      totalAmount: fromMinor(result.taxQuote.totalMinor, result.taxQuote.decimalPlaces),
      totalAmountMinor: result.taxQuote.totalMinor,
      taxAmount: fromMinor(result.taxQuote.taxMinor, result.taxQuote.decimalPlaces),
      taxAmountMinor: result.taxQuote.taxMinor,
      taxLabel: result.taxQuote.displayLabel,
      pricesIncludeTax: result.taxQuote.pricesIncludeTax,
      currencyCode: result.taxQuote.currencyCode,
      decimalPlaces: result.taxQuote.decimalPlaces,
      requiresShipping: result.requiresShipping,
      amountDue: fromMinor(result.giftCardTender.amountDueMinor, result.taxQuote.decimalPlaces),
      amountDueMinor: result.giftCardTender.amountDueMinor,
      paidAmountMinor: result.giftCardTender.appliedTotalMinor,
      // last4 and amounts only: never a code or a handle.
      giftCardTenders: result.giftCardTender.applied.map((card) => ({
        last4: card.last4,
        applied: fromMinor(card.appliedMinor, result.taxQuote.decimalPlaces),
        appliedMinor: card.appliedMinor,
      })),
      message: browser || result.paymentMethod === PaymentMethod.COD || result.giftCardTender.amountDueMinor === 0
        ? "Order created"
        : "Order created. Start secure payment with storefront.orders.payment.begin.",
    };

    let committed: Awaited<ReturnType<typeof commitStorefrontOrderPayload>>;
    try {
      committed = await commitStorefrontOrderPayload(
        db,
        result.commitPayload,
        {
          attempt: checkoutAttempt,
          response: responsePayload,
          storefrontContext: {
            contextId,
            grantId: call.state.row.grantId,
            expectedRevision: call.state.row.revision,
            expiresAt: call.state.row.expiresAt,
          },
        },
        checkoutReads.commitReads,
      );
    } catch (commitError) {
      // A concurrent same-key submit committed first: replay its order.
      const recoveredAttempt = await resolveExistingCheckoutAttempt<typeof responsePayload>(
        db,
        attemptIdentity,
        checkoutCustomerIdentity?.customerId ?? null,
      ).catch((recoveryError: unknown) => {
        console.warn("[Orders] Failed to resolve checkout after an uncertain commit:", recoveryError);
        return null;
      });
      if (recoveredAttempt) {
        return recoveredAttempt.response;
      }
      throw commitError;
    }
    diagnostics?.mark("commit");

    const postCommit = Promise.all([
      runStorefrontOrderPostCommitSideEffects(db, { ...c.env, sendNotifications: notificationSender(c) }, result.commitPayload),
      // An app tax provider's calculation becomes its committed document: the
      // commit wrote the command, sent now (a replay sends what is still owed)
      // and retried by the scheduled drain.
      result.taxQuote.jurisdiction?.calculationId
        ? processTaxDocumentCommandsForOrder(db, result.orderId, requestAppProviders(c)).catch((error: unknown) => {
          console.warn("[tax] document commands after checkout failed; the scheduled drain retries", {
            error: error instanceof Error ? error.name : "error",
          });
        })
        : null,
      // An order fully paid at commit (e.g. covered by gift cards) is settled now.
      result.commitPayload.orderData.paymentStatus === PaymentStatus.PAID
        ? autoFulfilAfterResponse(c, db, result.orderId, "checkout-commit")
        : null,
      // The buyer's marketing consent: recorded after the commit, never able to fail the order.
      data.marketingConsent && committed.customerId && !committed.alreadyCommitted
        ? recordCheckoutMarketingConsent(db, {
          customerId: committed.customerId,
          signedInCustomerId: result.commitPayload.existingCustomer?.id ?? null,
          order: {
            phone: result.commitPayload.orderData.customerPhone,
            email: result.commitPayload.orderData.customerEmail,
            whatsapp: result.commitPayload.orderData.customerWhatsapp ?? null,
          },
          language: data.marketingConsent.language,
          channels: data.marketingConsent.channels,
          ...(result.commitPayload.orderData.status === OrderStatus.INCOMPLETE ? { waitsForOrder: result.orderId } : {}),
        }, { env: c.env as never, send: notificationSender(c) })
        : null,
    ]);
    if (executionCtx && typeof executionCtx.waitUntil === "function") {
      executionCtx.waitUntil(postCommit);
    } else {
      await postCommit;
    }

    diagnostics?.mark("post_commit");
    diagnostics?.apply(c);
    if (sessionEnded && browser) c.header(CUSTOMER_SESSION_ENDED_HEADER, "1");

    return responsePayload;
  } catch (error: unknown) {
    if (error instanceof z.ZodError) {
      throw new ValidationError("Invalid input data", error.issues);
    }

    throw error;
  }
}
