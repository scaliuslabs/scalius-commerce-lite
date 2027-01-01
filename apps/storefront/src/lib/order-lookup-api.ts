import type { DeliveryPromise } from "@scalius/shared/delivery-promise";
import { buyerApiErrorCopy } from "./buyer-api-error-copy";
import { pageLanguage } from "./store-time-zone";
// Server side of Track your order's codes: the
// API calls, used both by the pages' no-JavaScript form posts and by the JSON
// proxies their scripts call. The receipt token only ever becomes an httpOnly
// cookie; it is never returned to the browser or logged.
import { getAccountOwnerReceiptProof } from "@/lib/api/orders";
import type { OrderReceiptTracking } from "@/lib/api/types";
import { apiFetch } from "@/lib/api/transport";
import { createOrderReceiptCookieHeader } from "@/lib/order-receipt-cookie";
import {
  DEFAULT_RESEND_AFTER_SECONDS,
  positiveSeconds,
  type OrderCodeFailure,
} from "@/lib/order-lookup";
import { FORM_REQUEST_MAX_BYTES, readBoundedForm, readBoundedJson } from "@/lib/bounded-body";
import { isRecord } from "@/lib/is-record";

const ORDER_CODE_TIMEOUT_MS = 8_000;

export type OrderCodeResult<T> = { ok: true; data: T } | { ok: false; failure: OrderCodeFailure };

/** A verified order: where to go and the proof to store as a cookie. */
export interface VerifiedOrderReceipt {
  orderId: string;
  receiptToken: string;
  redirectUrl: string;
}

function trimmedString(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

/** String fields of a JSON body or a form post; null when unreadable. */
export async function readOrderCodeFields(request: Request): Promise<Record<string, string> | null> {
  try {
    const isJson = request.headers.get("Content-Type")?.includes("application/json");
    const read = isJson ? await readBoundedJson(request, FORM_REQUEST_MAX_BYTES) : await readBoundedForm(request, FORM_REQUEST_MAX_BYTES);
    if (!read.ok) return null;
    const body: unknown = read.value instanceof FormData ? Object.fromEntries(read.value) : read.value;
    if (!isRecord(body)) return null;
    return Object.fromEntries(
      Object.entries(body).flatMap(([key, value]) => (typeof value === "string" ? [[key, value.trim()]] : [])),
    );
  } catch {
    return null;
  }
}

async function postOrderCodeApi(
  path: string,
  body: Record<string, string>,
  options: { auth: boolean; fallbackCode: string },
): Promise<OrderCodeResult<Record<string, unknown>>> {
  try {
    const response = await apiFetch(
      path,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
        cache: "no-store",
      },
      { retries: 0, timeout: ORDER_CODE_TIMEOUT_MS, auth: options.auth },
    );
    const json: unknown = await response.json().catch(() => null);
    if (response.ok && isRecord(json) && json.success !== false) {
      return { ok: true, data: isRecord(json.data) ? json.data : {} };
    }
    const error = isRecord(json) && isRecord(json.error) ? json.error : {};
    const details = isRecord(error.details) ? error.details : {};
    const retryAfterSeconds = positiveSeconds(details.retryAfterSeconds ?? response.headers.get("Retry-After"));
    return {
      ok: false,
      failure: {
        status: response.ok ? 502 : response.status,
        errorCode: trimmedString(error.code) || options.fallbackCode,
        ...(retryAfterSeconds ? { retryAfterSeconds } : {}),
        ...(trimmedString(details.reason) ? { reason: trimmedString(details.reason) } : {}),
      },
    };
  } catch (error) {
    console.error("[order-code] API request failed:", error instanceof Error ? error.name : typeof error);
    return { ok: false, failure: { status: 502, errorCode: options.fallbackCode } };
  }
}

/** A send the API accepted. `sent` is false when nothing went out (a neutral answer). */
export interface OrderCodeSent {
  sent: boolean;
  /** One goes out, and no sender has taken it yet. */
  onItsWay?: boolean;
  /** Catalogue confirmation or neutral answer in the page language. */
  message: string;
  resendAfterSeconds: number;
  orderNumber: number | null;
}

function sentResult(result: OrderCodeResult<Record<string, unknown>>): OrderCodeResult<OrderCodeSent> {
  if (!result.ok) return result;
  const { data } = result;
  const sent = Boolean(trimmedString(data.destination));
  const onItsWay = sent && data.sent === false;
  return {
    ok: true,
    data: {
      sent,
      ...(onItsWay ? { onItsWay } : {}),
      message: buyerApiErrorCopy(pageLanguage())[onItsWay ? "orderCodeOnItsWay" : sent ? "orderCodeSent" : "orderCodeRequested"],
      resendAfterSeconds: positiveSeconds(data.resendAfterSeconds) ?? DEFAULT_RESEND_AFTER_SECONDS,
      orderNumber: typeof data.orderNumber === "number" && Number.isSafeInteger(data.orderNumber) ? data.orderNumber : null,
    },
  };
}

function verifiedResult(
  result: OrderCodeResult<Record<string, unknown>>,
  unavailableCode: string,
): OrderCodeResult<VerifiedOrderReceipt> {
  if (!result.ok) return result;
  const orderId = trimmedString(result.data.orderId);
  const receiptToken = trimmedString(result.data.receiptToken);
  if (!orderId || !receiptToken) {
    return { ok: false, failure: { status: 502, errorCode: unavailableCode } };
  }
  return { ok: true, data: { orderId, receiptToken, redirectUrl: trackedReceiptUrl(orderId) } };
}

/** A tracked order opens as a status page, not the checkout confirmation. */
function trackedReceiptUrl(orderId: string): string {
  return `/order-success?${new URLSearchParams({ orderId, view: "status" })}`;
}

/** The API's per-IP limit must see the buyer, not the storefront Worker. */
export function buyerIpHeaders(request: Request): Record<string, string> {
  const ip = request.headers.get("cf-connecting-ip")?.trim();
  return ip ? { "cf-connecting-ip": ip } : {};
}

export type OrderCodeChannel = "email" | "sms" | "whatsapp";

/** Track your order with the number and a contact: no address, phone, email or surname. */
export interface OrderLookupStatus {
  orderNumber: number | null;
  firstName: string | null;
  status: string;
  paymentStatus: string;
  /** Older APIs omit it; then the status reads as stored. */
  paymentMethod?: string | null;
  createdAt: string | null;
  requiresShipping: boolean;
  shippingMethodKind: "delivery" | "pickup" | null;
  shippingMethodName: string | null;
  /** The delivery days promised when the order got its delivery method. */
  expectedDelivery?: DeliveryPromise | null;
  currencyCode: string | null;
  subtotal: number;
  shipping: number;
  discount: number;
  charges?: Array<{ title: string; amount: number }>;
  tax: number;
  total: number;
  paid: number;
  balanceDue: number;
  returnedNotCharged?: number;
  refunded?: number;
  items: Array<{ productName: string | null; variantLabel: string | null; quantity: number; productImage: string | null }>;
  tracking: OrderReceiptTracking;
  /** Where a code for the full order can go: the store's chosen channels, masked contacts. */
  codeOptions: Array<{ channel: OrderCodeChannel; destination: string }>;
  /** The order's status and payment words, as the receipt and the account say them. */
  buyerView: import("@scalius/shared/buyer-order-view").BuyerOrderView;
}

export async function getOrderLookupStatus(
  request: Request,
  reference: string,
  contact: string,
): Promise<OrderCodeResult<OrderLookupStatus>> {
  try {
    const response = await apiFetch(
      "/orders/lookup/status",
      {
        method: "POST",
        headers: { "Content-Type": "application/json", ...buyerIpHeaders(request) },
        body: JSON.stringify({ reference, contact }),
        cache: "no-store",
      },
      { retries: 0, timeout: ORDER_CODE_TIMEOUT_MS, auth: true },
    );
    const json: unknown = await response.json().catch(() => null);
    const order = isRecord(json) && isRecord(json.data) && isRecord(json.data.order) ? json.data.order : null;
    if (response.ok && order) return { ok: true, data: order as unknown as OrderLookupStatus };
    const error = isRecord(json) && isRecord(json.error) ? json.error : {};
    const details = isRecord(error.details) ? error.details : {};
    const retryAfterSeconds = positiveSeconds(details.retryAfterSeconds ?? response.headers.get("Retry-After"));
    return {
      ok: false,
      failure: {
        status: response.ok ? 502 : response.status,
        errorCode: trimmedString(error.code) || "order_lookup_failed",
        ...(retryAfterSeconds ? { retryAfterSeconds } : {}),
        ...(trimmedString(details.reason) ? { reason: trimmedString(details.reason) } : {}),
      },
    };
  } catch (error) {
    console.error("[order-lookup] status request failed:", error instanceof Error ? error.name : typeof error);
    return { ok: false, failure: { status: 502, errorCode: "order_lookup_failed" } };
  }
}

/** Track your order: a code to the contact saved on the order, through a channel the store chose. */
export async function sendOrderLookupCode(input: { reference: string; contact: string; channel?: OrderCodeChannel }) {
  return sentResult(await postOrderCodeApi(
    "/orders/lookup/send-otp",
    { reference: input.reference, contact: input.contact, ...(input.channel ? { channel: input.channel } : {}) },
    { auth: false, fallbackCode: "order_lookup_send_failed" },
  ));
}

export async function verifyOrderLookupCode(input: { reference: string; code: string }) {
  return verifiedResult(
    await postOrderCodeApi("/orders/lookup/verify-otp", input, {
      auth: true,
      fallbackCode: "order_lookup_verification_failed",
    }),
    "order_lookup_receipt_unavailable",
  );
}

function orderCodeHeaders(extra?: Record<string, string>): Headers {
  return new Headers({ "Content-Type": "application/json", "Cache-Control": "no-store", ...extra });
}

/** JSON for page scripts: machine facts only; the page chooses localized refusal copy. */
function orderCodeFailureResponse(failure: OrderCodeFailure): Response {
  const { status, errorCode, retryAfterSeconds, reason } = failure;
  return new Response(JSON.stringify({
    success: false,
    errorCode,
    ...(retryAfterSeconds ? { retryAfterSeconds } : {}),
    ...(reason ? { reason } : {}),
  }), {
    status,
    headers: orderCodeHeaders(retryAfterSeconds ? { "Retry-After": String(retryAfterSeconds) } : undefined),
  });
}

function orderCodeJsonResponse(body: Record<string, unknown>, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: orderCodeHeaders() });
}

/** Verified: store the proof as the receipt cookie and say where to go. */
export function verifiedReceiptResponse(receipt: VerifiedOrderReceipt, mode: "json" | "redirect"): Response {
  const headers = mode === "json"
    ? orderCodeHeaders()
    : new Headers({ Location: receipt.redirectUrl, "Cache-Control": "no-store" });
  const cookie = createOrderReceiptCookieHeader(receipt.orderId, receipt.receiptToken);
  if (cookie) headers.append("Set-Cookie", cookie);
  return mode === "json"
    ? new Response(JSON.stringify({ success: true, redirectUrl: receipt.redirectUrl }), { status: 200, headers })
    : new Response(null, { status: 303, headers });
}
