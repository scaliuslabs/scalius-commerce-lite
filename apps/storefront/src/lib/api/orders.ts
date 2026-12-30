// src/lib/api/orders.ts

import type { DateUnavailableProblem } from "@scalius/shared/line-date-input";
import type { DeliveryPromise } from "@scalius/shared/delivery-promise";
import { apiFetch } from "./transport";
import { runStorefrontContextStep } from "../checkout/context-session";
import { checkoutVisit } from "../tracking/checkout-signals";
import { CUSTOMER_SESSION_ENDED_HEADER } from "@scalius/shared/customer-auth-policy";
import type { BuyerUiBlock } from "@scalius/shared/plugins/buyer-ui";
import { buyerUiLocaleHeaders } from "@/lib/buyer-ui/locale";
import type { OrderLineProperty, OrderReceipt, CreateOrderPayload } from "./types";
import type {
  DeliveryMethodKind,
  FulfillmentKind,
  FulfillmentType,
} from "@scalius/shared/fulfilment";
import { unwrapData } from "./unwrap";
import { getCheckoutErrorMessage } from "@/lib/checkout/error-messages";
import { parseCartRuleErrors } from "@/lib/cart/rule-errors";
import { apiAnswerWaitSeconds } from "@/lib/rate-limited";
import { isRecord } from "@/lib/is-record";

/** A checkout that ended unpaid (`checkout_ended`): its number and what became of the buyer's money. */
export interface EndedCheckout {
  orderNumber: number | null;
  money: "none" | "returned" | "open";
}

/** The ended checkout an API refusal names, or null. */
export async function endedCheckoutOf(response: Response): Promise<EndedCheckout | null> {
  if (response.status !== 404) return null;
  const body = await response.clone().json().catch(() => null) as { error?: { code?: unknown; details?: EndedCheckout } } | null;
  return body?.error?.code === "checkout_ended" && body.error.details ? body.error.details : null;
}

export class OrderReceiptAccessError extends Error {
  constructor(public readonly status: number, public readonly ended: EndedCheckout | null = null) {
    super(status === 404 ? "Order receipt proof is invalid or expired." : "Order receipt is unavailable.");
    this.name = "OrderReceiptAccessError";
  }
}

type CreateOrderResult = {
  success: boolean;
  orderId?: string;
  receiptToken?: string;
  statusToken?: string;
  totalAmount?: number;
  paymentMethod?: string;
  status?: number;
  errorCode?: string;
  error?: string;
  details?: unknown;
  /** The wait the API named for its rate limit (a 429). */
  retryAfterSeconds?: number;
  /** The session sent no longer signs anyone in: the order is a guest's; clear the session cookies. */
  customerSessionEnded?: boolean;
  /** The storefront context the order ran on, when it started one: the response sets its cookie. */
  setCookie?: string | null;
};

export type CartValidationIssue = {
  index: number;
  cartKey?: string | null;
  productId: string;
  variantId: string | null;
  code:
    | "product_unavailable"
    | "variant_required"
    | "variant_unavailable"
    | "variant_mismatch"
    | "quantity_unavailable"
    | "price_changed"
    | "properties_required"
    | "properties_invalid"
    /** A choice that needs the buyer's agreement was not agreed to at the words shown now: agree again. */
    | "confirmation_required"
    /** A chosen date can't be had now: too soon by now, a closed weekday, a time not offered. */
    | "date_unavailable"
    /** An app input needs a decision on the line before the order (placing only). */
    | "decision_required"
    | "fulfilment_unavailable"
    | "purchase_option_unavailable";
  action: "remove" | "select_variant" | "reduce_quantity" | "refresh_item" | "edit_properties";
  message: string;
  productName: string | null;
  variantLabel: string | null;
  requestedQuantity: number;
  availableQuantity?: number;
  /** On a stock issue: the cart's other lines hold units of this SKU. */
  heldInCart?: boolean;
  submittedPrice?: number;
  currentPrice?: number;
  /** The buyer input a PROPERTIES_* issue is about, when it is one field. */
  propertyKey?: string | null;
  /** On `date_unavailable`: why the day can't be had now (`dateProblemText` says it in the page's language). */
  dateProblem?: DateUnavailableProblem;
};

/**
 * A store app's checkout rule that blocks the order ("At most 10 per order").
 * `message` is the app's own buyer-facing text: shown as text, never markup,
 * and never translated. `index`/`cartKey` name the line like `issues[]` do;
 * both null mean the whole cart.
 */
export type CartRuleError = {
  code: string;
  message: string;
  index: number | null;
  cartKey: string | null;
};

export type CartValidationRequestItem = {
  cartKey?: string | null;
  productId: string;
  variantId: string;
  quantity: number;
  /**
   * The unit price the buyer saw: base plus the surcharges of its buyer inputs.
   * Absent: the store answers today's price and never says it changed (a line
   * put back from an order or a recovery link, lib/cart/restore-lines.ts).
   */
  price?: number;
  productName?: string | null;
  variantLabel?: string | null;
  /** Buyer inputs, body only (never a URL); an app answer may carry its `revision`. */
  properties?: Array<{ key: string; value: string; revision?: string }>;
  /** The apps' purchase options for the line (`<app id>.<key>`, one per app, sorted); absent: one-time. */
  purchaseOptions?: string[];
};

export type CartValidationItem = {
  index: number;
  cartKey?: string | null;
  productId: string;
  variantId: string;
  quantity: number;
  /** One unit: base plus surcharges. */
  unitPrice: number;
  /** One unit before the surcharges of its buyer inputs. */
  baseUnitPrice?: number;
  propertiesPrice?: number;
  propertiesPriceMinor?: number;
  /** The inputs as the order will keep them (labels frozen). */
  properties?: OrderLineProperty[];
  /** Apps' add-ons to each unit, in `unitPrice` ("Add-on: …"); never sent back. */
  adjustments?: OrderLineProperty[];
  /** A kit or an app's bundle sold as one line: each add-on is once per bundle unit. */
  bundle?: boolean;
  /** The apps' purchase options the line is bought with, sorted by id, and their titles. */
  purchaseOptions?: Array<{ id: string; title: string }>;
  /** Canonical identity hash (inputs, then purchase option) for the v3 line key; "none" without either. */
  propertiesHash?: string;
  /** The app line inputs (`<app id>.<key>`) that apply to the line, answered or not. Absent from older APIs. */
  lineInputs?: string[];
  fulfillmentKind?: FulfillmentKind;
  /** Null for a physical line until a delivery or pickup method is chosen. */
  fulfillmentType?: FulfillmentType | null;
  productName: string;
  variantLabel: string | null;
  /** The line's own product and options in the page's language. */
  words?: { name: string; options: Array<{ name: string; value: string }> } | null;
  freeDelivery: boolean;
  availableQuantity: number | null;
  productImageMediaId: string | null;
  productImage: string | null;
};

export type CartValidationResult = {
  buyerUi?: import("@scalius/shared/plugins/buyer-ui").BuyerUiBlock[];
  /** The active apps' line inputs some line takes, in the buyer's language (what `items[].lineInputs` name). */
  lineInputs?: import("@scalius/shared/line-properties").AppLineInputs[];
  valid: boolean;
  issues: CartValidationIssue[];
  /**
   * Store app rules that block checkout; checked only when `issues` is empty
   * (`valid` is false whenever there is one). Absent from older APIs.
   */
  ruleErrors?: CartRuleError[];
  items: CartValidationItem[];
  subtotal: number;
  /** The cart's currency: its market's (MARKETS-DESIGN step 6). Absent from older APIs. */
  currencyCode?: string;
  hasFreeDeliveryProduct: boolean;
  /** Some line is physical: the buyer chooses delivery or pickup. */
  requiresDeliveryMethod?: boolean;
  /** The chosen method's kind; null until one is chosen or when nothing is physical. */
  deliveryMethodKind?: DeliveryMethodKind | null;
  /** Some line ships to an address. */
  requiresShipping?: boolean;
  /** Payment methods this cart may use (no cash on delivery when nothing is handed over). */
  allowedPaymentMethods?: string[];
  /** Why none of them can pay it (`readNoPaymentMethod`); null when one can. */
  noPaymentMethod?: unknown;
  /** The cart's discounts, answered when the check sent `discountCodes` (read by `readCartCheckDiscount`). */
  discount?: unknown;
  delivery?: {
    kind?: DeliveryMethodKind;
    shippingCharge: number;
    shippingMethod: {
      id: string;
      name: string;
      description: string | null;
      expectedDelivery?: DeliveryPromise | null;
      baseAmountMinor: number;
      feeWaived: boolean;
    };
    /** Null for pickup. */
    cityName: string | null;
    zoneName: string | null;
    areaName: string | null;
    pickup?: { address: string | null; hours: string | null } | null;
  };
};

export type CartValidationOptions = {
  attributes?: Record<string, string>;
  inventoryPool?: "regular" | "preorder" | "backorder";
  /** Another country's delivery (absent: Bangladesh, with City/Thana/Area). */
  shippingCountryCode?: string | null;
  city?: string | null;
  zone?: string | null;
  area?: string | null;
  /** Another country's region and postal code: its shipping zone matches on them. */
  shippingAdminArea?: string | null;
  shippingPostalCode?: string | null;
  shippingMethodId?: string | null;
  shippingRateToken?: string | null;
  cod?: boolean;
  /** The billing country of a cart that ships nothing: its market prices it. */
  billingCountryCode?: string | null;
  /** The page's subfolder presence (`en-in`): before an address, its market prices the cart. */
  presence?: string | null;
  /** The buyer's applied codes: sent (even empty), the check answers the cart's discounts. */
  discountCodes?: string[];
  /** The buyer's phone, for codes limited per customer. */
};

type CreateOrderOptions = {
  customerSessionToken?: string | null;
  /** The buyer's request cookies: the order is placed from their storefront context. */
  cookieHeader?: string | null;
  /** The buyer's own request: the order speaks the page's language, as its quote did. */
  buyerHeaders?: Headers | null;
  /** The context revision of the quote the buyer reviewed (absent: the revision this request's cart leaves). */
  expectedRevision?: number;
};

/** The storefront context the call ran on, when it started one: the response sets its cookie. */
type ContextCookie = { setCookie?: string | null };

function getApiErrorDetails(data: unknown): unknown {
  if (!isRecord(data)) return undefined;
  if (isRecord(data.error) && "details" in data.error) return data.error.details;
  // A body the route's schema refused: its issues are the message, as JSON.
  if (isRecord(data.error) && data.error.name === "ZodError" && typeof data.error.message === "string") {
    try {
      return JSON.parse(data.error.message);
    } catch {
      return undefined;
    }
  }
  return data.details;
}

function getApiErrorCode(data: unknown): string | undefined {
  if (!isRecord(data) || !isRecord(data.error)) return undefined;
  return typeof data.error.code === "string" ? data.error.code : undefined;
}

/**
 * Submits a new order to the backend. The request carries no store
 * credential (`auth: false`); a signed-in buyer's customer session, when
 * given, goes in `X-Customer-Session`.
 *
 * @param payload The data for the new order, including customer info and items.
 * @returns A promise resolving to an object with the new order's ID or an error.
 */
export async function createOrder(
  // `trackingSignals` is set only on the storefront's server, from the buyer's request.
  payload: CreateOrderPayload,
  options: CreateOrderOptions = {},
): Promise<CreateOrderResult> {
  try {
    // Placed from the buyer's storefront context, never retried here: the
    // order commits synchronously and a resubmit replays it by its key.
    const { response, setCookie } = await runStorefrontContextStep(
      "submit",
      // Read here, where the page's script and its plain form meet.
      { ...payload, visit: checkoutVisit(options.cookieHeader) },
      {
        cookieHeader: options.cookieHeader,
        headers: {
          ...await buyerUiLocaleHeaders(options.buyerHeaders ?? undefined),
          ...(options.customerSessionToken ? { "X-Customer-Session": options.customerSessionToken } : {}),
        },
        ...(options.expectedRevision !== undefined ? { expectedRevision: options.expectedRevision } : {}),
        timeout: 15_000,
      },
    );

    const data = await response.json() as {
      success?: boolean;
      error?: unknown;
      details?: unknown;
      message?: unknown;
      data?: {
        id?: string;
        orderId?: string;
        checkoutToken?: string;
        receiptToken?: string;
        statusToken?: string;
        totalAmount?: number;
        paymentMethod?: string;
      };
    };

    if (!response.ok || !data.success) {
      const errorMsg = getCheckoutErrorMessage(data);
      const details = getApiErrorDetails(data);
      const errorCode = getApiErrorCode(data);

      console.error("Failed to create order:", errorMsg);
      const retryAfterSeconds = response.status === 429 ? apiAnswerWaitSeconds(response, data) : undefined;
      return { success: false, error: errorMsg, errorCode, status: response.status, details, setCookie, ...(retryAfterSeconds ? { retryAfterSeconds } : {}) };
    }

    return {
      success: true,
      setCookie,
      orderId: data.data?.id || data.data?.orderId,
      receiptToken: data.data?.receiptToken,
      statusToken: data.data?.statusToken,
      totalAmount: typeof data.data?.totalAmount === "number" ? data.data.totalAmount : undefined,
      paymentMethod: data.data?.paymentMethod,
      status: response.status,
      customerSessionEnded: response.headers.get(CUSTOMER_SESSION_ENDED_HEADER) === "1",
    };
  } catch (error: unknown) {
    console.error("Error creating order:", error);
    return {
      success: false,
      status: 500,
      error: "Order creation failed",
    };
  }
}

/**
 * Checks the buyer's cart as checkout will charge it: the cart (with the
 * delivery selection and codes) goes into the buyer's storefront context,
 * which the check reads. `buyerHeaders` are the buyer's own request's: their
 * cookies name the context, their language the app words.
 */
export async function validateCartItems(
  items: CartValidationRequestItem[],
  options: CartValidationOptions = {},
  customerSessionToken?: string | null,
  buyerHeaders?: Headers,
): Promise<({ success: true; data: CartValidationResult } | { success: false; error: string; status?: number; details?: unknown; retryAfterSeconds?: number }) & ContextCookie> {
  try {
    const { response, setCookie } = await runStorefrontContextStep(
      "validate",
      { items, ...options },
      {
        cookieHeader: buyerHeaders?.get("cookie"),
        headers: {
          ...await buyerUiLocaleHeaders(buyerHeaders),
          ...(customerSessionToken ? { "X-Customer-Session": customerSessionToken } : {}),
        },
      },
    );

    const json = await response.json() as {
      success?: boolean;
      data?: CartValidationResult;
      error?: unknown;
      details?: unknown;
    };

    if (!response.ok || !json.success || !json.data) {
      const retryAfterSeconds = response.status === 429 ? apiAnswerWaitSeconds(response, json) : undefined;
      return {
        success: false,
        status: response.status,
        error: getCheckoutErrorMessage(json, "We couldn't check your cart. Try again."),
        details: getApiErrorDetails(json),
        setCookie,
        ...(retryAfterSeconds ? { retryAfterSeconds } : {}),
      };
    }

    // App rule messages are bounded and checked here, once, for every reader.
    const data = json.data.ruleErrors === undefined
      ? json.data
      : { ...json.data, ruleErrors: parseCartRuleErrors(json.data.ruleErrors) };
    return { success: true, data, setCookie };
  } catch (error: unknown) {
    console.error("Error validating cart:", error);
    return {
      success: false,
      status: 500,
      error: "We couldn't check your cart. Try again.",
    };
  }
}

/**
 * Server-side only: a signed-in account owner who lacks this browser's receipt
 * cookie (the order email's link, another device) gets a fresh private proof.
 * Returns null when the session does not own the order.
 */
export async function getAccountOwnerReceiptProof(
  orderId: string,
  customerSessionToken: string,
): Promise<string | null> {
  const response = await apiFetch(
    `/orders/receipt/${encodeURIComponent(orderId)}/owner-proof`,
    {
      method: "POST",
      headers: { "X-Customer-Session": customerSessionToken },
      cache: "no-store",
    },
    { retries: 0, timeout: 5000, auth: true },
  );
  if (!response.ok) return null;
  const data = unwrapData<{ receiptToken?: unknown }>(await response.json());
  return typeof data?.receiptToken === "string" ? data.receiptToken : null;
}

export async function getOrderReceipt(
  orderId: string,
  receiptToken: string,
): Promise<(OrderReceipt & { buyerUi?: BuyerUiBlock[] }) | null> {
  if (!orderId || !receiptToken) {
    console.error("getOrderReceipt: orderId and receiptToken are required.");
    return null;
  }

  const response = await apiFetch(
    // The page's own read: the apps draw their blocks (a status poll never asks).
    `/orders/receipt/${encodeURIComponent(orderId)}?buyerUi=run`,
    {
      headers: { "X-Receipt-Token": receiptToken, ...await buyerUiLocaleHeaders() },
      cache: "no-store",
    },
    { retries: 2, timeout: 5000, auth: false },
  );
  if (!response.ok) throw new OrderReceiptAccessError(response.status, await endedCheckoutOf(response));

  const data = await response.json();
  const receipt = unwrapData<{ order: OrderReceipt & { buyerUi?: BuyerUiBlock[] } }>(data)?.order ?? null;
  if (!receipt) throw new OrderReceiptAccessError(502);
  return receipt;
}
