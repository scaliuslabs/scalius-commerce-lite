/**
 * Creates an order via the server-side proxy.
 * Shared by all gateway handlers.
 */
import { currentPresence } from "@/lib/presence-url";
import { CheckoutCopyError, getCheckoutErrorMessage } from "./error-messages";
import type { CreateOrderPayload } from "../api/types";
import type { CartValidationIssue } from "../api/orders";
import { checkoutOrderRefusal, type CheckoutOrderRefusal } from "./tax-quote-error-contract";
import { cartItemVariantLabel } from "../cart/item-options";
import { cartLineInputs, readDiscountCodes } from "./tax-quote-client";
import { purchaseOptionsField } from "../cart/purchase-option";
import { checkoutAddressForMode, isCheckoutDeliveryMode } from "./delivery-mode";
import { storedCheckoutBillingFields } from "./billing-address";
import { giftCardRequestFields } from "./gift-card-storage";
import { parseCheckoutAttributes } from "./tax-quote-contract";
import { marketingConsentOrderField } from "./marketing-consent";
import { termsAcceptedOrderField } from "./terms-text";

/**
 * The order body the storefront sends: the generated request plus the
 * gift-card tender (apply handles and the amount due the buyer was shown).
 * `paymentMethod` may also be `gift_card` when the cards cover everything.
 */
export type CheckoutOrderRequest = Omit<CreateOrderPayload, "paymentMethod"> & {
  paymentMethod: string;
  /** The storefront context revision of the reviewed quote. */
  expectedRevision?: number;
  shippingRateToken?: string;
  giftCards?: Array<{ handle: string }>;
  expectedAmountDueMinor?: number;
};

/** The tender fields of an order body; none without cards (the old payload). */
export function giftCardOrderFields(
  checkoutData: Record<string, unknown>,
): Pick<CheckoutOrderRequest, "giftCards" | "expectedAmountDueMinor"> {
  const { giftCards } = giftCardRequestFields(checkoutData.giftCards);
  if (!giftCards) return {};
  const expected = checkoutData.expectedAmountDueMinor;
  if (typeof expected !== "number" || !Number.isSafeInteger(expected) || expected < 0) {
    throw new CheckoutCopyError("totalVerificationFailedText", "gift card tender has no verified amount due");
  }
  return { giftCards, expectedAmountDueMinor: expected };
}

/** Card gateways return a client secret; hosted gateways return the provider URL. */
export type InitialPaymentSession = {
  gateway: string;
  clientSecret?: string;
  paymentIntentId?: string;
  publishableKey?: string;
  amount?: number;
  currency?: string;
  gatewayUrl?: string;
  sessionKey?: string;
};

type CheckoutCartLine = {
  id: string;
  variantId: string;
  quantity: number;
  price: number;
  name?: string;
  options?: unknown;
  properties?: unknown;
  purchaseOptions?: unknown;
};

type ErrorPayload = {
  error?: unknown;
  errorCode?: unknown;
  details?: unknown;
};

const QUOTE_FINGERPRINT_PATTERN = /^taxq_[A-Za-z0-9_-]{22}$/;

export class CheckoutOrderError extends Error {
  readonly status: number;
  readonly errorCode?: string;
  readonly details: unknown;
  readonly cartIssues: CartValidationIssue[];
  /** A store app's rule, a hidden payment method or a hidden delivery option. */
  readonly refusal: CheckoutOrderRefusal | null;

  constructor(message: string, options: {
    status: number;
    errorCode?: string;
    details: unknown;
    cartIssues: CartValidationIssue[];
  }) {
    super(message);
    this.name = "CheckoutOrderError";
    this.status = options.status;
    this.errorCode = options.errorCode;
    this.details = options.details;
    this.cartIssues = options.cartIssues;
    this.refusal = checkoutOrderRefusal({ details: options.details });
  }
}

function readString(value: unknown): string {
  return typeof value === "string" ? value : String(value ?? "");
}

function readOptionalString(value: unknown): string | null {
  const str = readString(value).trim();
  return str ? str : null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function variantLabelForCartLine(item: CheckoutCartLine): string | null {
  return cartItemVariantLabel(item.options);
}

function readPersistedVariantId(value: unknown): string {
  if (typeof value !== "string" || value.trim() === "" || value.trim() === "default") {
    throw new CheckoutCopyError("checkoutDetailsUnreadableText", "a cart line has no saved variant");
  }
  return value.trim();
}

function extractCartIssues(payload: ErrorPayload): CartValidationIssue[] {
  const details = payload.details;
  if (isRecord(details) && Array.isArray(details.itemIssues)) {
    return details.itemIssues as CartValidationIssue[];
  }
  const error = payload.error;
  if (isRecord(error) && isRecord(error.details) && Array.isArray(error.details.itemIssues)) {
    return error.details.itemIssues as CartValidationIssue[];
  }
  return [];
}

export async function createOrder(
  checkoutData: Record<string, unknown>,
  paymentMethod: string,
): Promise<{
  orderId: string;
  totalAmount?: number;
  paymentMethod?: string;
  initialPaymentSession?: InitialPaymentSession;
  initialPaymentSessionError?: string;
}> {
  let cartItems: Record<string, CheckoutCartLine> = {};
  try {
    cartItems = JSON.parse((checkoutData.cartItems as string) || "{}");
  } catch {
    // ignore parse errors
  }

  const items = Object.entries(cartItems).map(([cartKey, item]) => {
    const properties = cartLineInputs(item.properties);
    return {
      cartKey,
      productId: item.id,
      variantId: readPersistedVariantId(item.variantId),
      quantity: item.quantity,
      price: item.price,
      productName: typeof item.name === "string" ? item.name : null,
      variantLabel: variantLabelForCartLine(item),
      ...(properties ? { properties } : {}),
      ...purchaseOptionsField(item),
    };
  });
  // The address goes with the order only when something ships.
  const deliveryMode = isCheckoutDeliveryMode(checkoutData.deliveryMode)
    ? checkoutData.deliveryMode
    : "delivery";
  const address = checkoutAddressForMode(deliveryMode, checkoutData);
  const checkoutRequestId = readString(
    checkoutData.checkoutRequestId ?? checkoutData.checkoutId,
  ).trim();

  if (!checkoutRequestId) {
    throw new CheckoutCopyError("checkoutDetailsUnreadableText", "checkout has no request id");
  }
  const expectedQuoteFingerprint = readString(
    checkoutData.expectedQuoteFingerprint,
  ).trim();
  if (!QUOTE_FINGERPRINT_PATTERN.test(expectedQuoteFingerprint)) {
    throw new CheckoutCopyError("totalVerificationFailedText", "checkout has no verified quote fingerprint");
  }

  const tender = giftCardOrderFields(checkoutData);
  // The storefront context revision of the reviewed quote (the server places the order at it).
  const expectedRevision = typeof checkoutData.expectedRevision === "number" && Number.isSafeInteger(checkoutData.expectedRevision)
    ? checkoutData.expectedRevision
    : undefined;
  const attributes = parseCheckoutAttributes(checkoutData.attributes);

  const presence = currentPresence();
  const payload: CheckoutOrderRequest = {
    // The page's presence: the order's emails and SMS speak its language.
    ...(presence ? { presence } : {}),
    checkoutRequestId,
    expectedQuoteFingerprint,
    customerName: readString(checkoutData.customerName),
    // Empty only when the shared contact rule lets this order go without a phone (the API decides).
    customerPhone: readOptionalString(checkoutData.customerPhone),
    customerEmail: readOptionalString(checkoutData.customerEmail),
    customerWhatsapp: readOptionalString(checkoutData.customerWhatsapp),
    ...address,
    // Only what the cart page asked for (Shopify's rule): none, "same as shipping" or a billing address.
    ...storedCheckoutBillingFields(checkoutData),
    notes: readOptionalString(checkoutData.notes),
    ...(attributes ? { attributes } : {}),
    items,
    shippingCharge: deliveryMode === "none"
      ? 0
      : parseFloat((checkoutData.shippingCharge as string) || "0"),
    shippingMethodId: deliveryMode === "none"
      ? null
      : readOptionalString(checkoutData.shippingMethodId),
    ...(deliveryMode === "delivery" && typeof checkoutData.shippingRateToken === "string"
      ? { shippingRateToken: checkoutData.shippingRateToken }
      : {}),
    discountCodes: readDiscountCodes(checkoutData),
    paymentMethod,
    ...tender,
    // Only when the buyer ticked the marketing consent box on the cart page.
    ...marketingConsentOrderField(checkoutData),
    // The terms box beside Pay, when the store asks for it.
    ...termsAcceptedOrderField(checkoutData),
    ...(expectedRevision !== undefined ? { expectedRevision } : {}),
  };

  const res = await fetch("/api/checkout/create-order", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });

  if (!res.ok) {
    const err = await res.json().catch(() => ({} as ErrorPayload)) as ErrorPayload;
    throw new CheckoutOrderError(
      getCheckoutErrorMessage(err, ""),
      {
        status: res.status,
        errorCode: typeof err.errorCode === "string" ? err.errorCode : undefined,
        details: err.details,
        cartIssues: extractCartIssues(err),
      },
    );
  }

  const data = await res.json() as {
      data?: {
        id?: string;
        orderId?: string;
        checkoutToken?: string;
        totalAmount?: number;
        paymentMethod?: string;
        initialPaymentSession?: unknown;
        initialPaymentSessionError?: unknown;
      };
    orderId?: string;
    id?: string;
    order?: { id?: string };
    totalAmount?: number;
    paymentMethod?: string;
    initialPaymentSession?: unknown;
    initialPaymentSessionError?: unknown;
  };
  const orderId = data.data?.id || data.orderId || data.id || data.order?.id;
  const totalAmount = typeof data.data?.totalAmount === "number"
    ? data.data.totalAmount
    : typeof data.totalAmount === "number"
      ? data.totalAmount
      : undefined;
  const resolvedPaymentMethod = typeof data.data?.paymentMethod === "string"
    ? data.data.paymentMethod
    : typeof data.paymentMethod === "string"
      ? data.paymentMethod
      : undefined;
  const initialPaymentSession = isRecord(data.data?.initialPaymentSession)
    ? data.data.initialPaymentSession as InitialPaymentSession
    : isRecord(data.initialPaymentSession)
      ? data.initialPaymentSession as InitialPaymentSession
      : undefined;
  const initialPaymentSessionError = typeof data.data?.initialPaymentSessionError === "string"
    ? data.data.initialPaymentSessionError
    : typeof data.initialPaymentSessionError === "string"
      ? data.initialPaymentSessionError
      : undefined;
  if (!orderId) throw new CheckoutCopyError("orderProcessingFailedText", "order response has no id");
  return {
    orderId: orderId as string,
    totalAmount,
    paymentMethod: resolvedPaymentMethod,
    initialPaymentSession,
    initialPaymentSessionError,
  };
}
