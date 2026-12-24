import type { BuyerOrderDetailView, BuyerOrderView } from "@scalius/shared/buyer-order-view";
import { buyerApiErrorKind, buyerApiErrorText } from "../buyer-api-errors";
import { currentPresence } from "../presence-url";
import { STOREFRONT_PRESENCE_HEADER } from "@scalius/shared/markets";
import { refusalWaitSeconds } from "../rate-limit-wait";
import { clearBuyerAttributes } from "../buyer-ui/state";
// src/lib/api/customer-auth.ts
// API client for storefront customer sign-in (one-time codes by email, SMS or WhatsApp).
//
// All auth requests go through a same-origin proxy (/api/customer-auth/*)
// so Set-Cookie headers are processed by the browser. Cross-origin
// Cross-origin Set-Cookie is silently dropped
// by modern browsers.
import {
  PaymentSessionProcessingTimeoutError,
  fetchPaymentSessionWithProcessingRetry,
  unwrapPaymentSessionPayload,
  type PaymentSessionRetryOptions,
} from "../checkout/payment-session-retry";
import type {
  BuyerOrderFulfilment,
  OrderFulfilmentFacts,
  OrderLineFulfilmentFacts,
  OrderReceiptDiscount,
} from "./types";
import type { DeliveryMethodKind } from "@scalius/shared/fulfilment";
import { isCodeStillValidRefusal } from "@scalius/shared/customer-auth-policy";
import type { BuyerUiBlock } from "@scalius/shared/plugins/buyer-ui";
import type { ReturnableOrderLine } from "./types";
import { buyerUiLocaleHeaders } from "@/lib/buyer-ui/locale";
import type { OrderLineExtras } from "../order-line-extras";
import { reconcileCheckoutAfterSignIn } from "../checkout/session-state";

// ---------------------------------------------------------------------------
// Response shapes for customer auth API endpoints
// ---------------------------------------------------------------------------

/** Envelope for send-otp / verify-otp / profile responses */
interface AuthApiEnvelope<T = unknown> {
  success: boolean;
  data?: T;
  error?: string | { code?: string; message?: string; details?: { retryAfterSeconds?: number; attemptsLeft?: number; reason?: string; field?: string } };
}

interface SendOtpData {
  resendAfterSeconds?: number;
}

interface VerifyOtpData {
  status?: "signed_in" | "needs_account_details";
  customer?: CustomerInfo;
  isNewUser?: boolean;
  suggestion?: unknown;
}

interface ProfileData {
  customer?: CustomerInfo;
}

interface OrdersData {
  orders: CustomerOrder[];
  customer?: CustomerInfo;
  pagination?: CustomerOrdersPagination;
  phoneVerification?: unknown;
}

interface SessionData {
  authenticated: boolean;
  customer?: CustomerInfo;
}

interface CustomerOrderPaymentSessionData {
  gateway: string;
  paymentType: "full" | "deposit" | "balance";
  amount: number;
  currency: string;
  stripe?: {
    clientSecret?: string;
    paymentIntentId?: string;
    publishableKey: string;
    amount: number;
    currency: string;
  };
  hosted?: {
    gatewayUrl?: string;
    sessionKey?: string;
    checkoutId?: string;
  };
}

interface CustomerOrderPaymentSessionProcessingData {
  status: "processing";
  retryable?: boolean;
  retryAfterSeconds?: number;
  message?: string;
}

function isCustomerOrderPaymentSession(value: unknown): value is CustomerOrderPaymentSessionData {
  if (!value || typeof value !== "object") return false;
  const session = value as Partial<CustomerOrderPaymentSessionData>;
  return (
    typeof session.gateway === "string" && session.gateway.length > 0 &&
    (session.paymentType === "full" || session.paymentType === "deposit" || session.paymentType === "balance")
  );
}

export type CustomerOtpChannel = "email" | "sms" | "whatsapp";

export interface SendCustomerOtpInput {
  method: "email" | "phone";
  channel: CustomerOtpChannel;
  identifier: string;
}

export interface NewCustomerAccountDetails {
  name: string;
  phone?: string;
  email?: string;
  /** Copy the suggested order's delivery address; the server reads it itself. */
  saveOrderAddress?: boolean;
}

/** What the store knows from the latest order placed with the proven contact. */
export interface NewCustomerSuggestion {
  name: string | null;
  phone: string | null;
  email: string | null;
  /** One line to show ("House 1, Road 2, Mirpur, Dhaka"); never sent back. */
  address: { orderNumber: number | null; text: string } | null;
}

export interface VerifyCustomerOtpInput extends SendCustomerOtpInput {
  code: string;
  /** Only after the server answered `needs_account_details`. */
  account?: NewCustomerAccountDetails;
}

export type SendCustomerOtpResult =
  | { success: true; resendAfterSeconds: number }
  | { success: false; error: string; retryAfterSeconds?: number; codeStillValid?: boolean };

export type VerifyCustomerOtpResult =
  | { success: true; status: "signed_in"; customer: CustomerInfo; isNewUser: boolean }
  | { success: true; status: "needs_account_details"; suggestion: NewCustomerSuggestion | null }
  | { success: false; error: string; attemptsLeft?: number };

function optionalText(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function readSuggestion(value: unknown): NewCustomerSuggestion | null {
  if (!value || typeof value !== "object") return null;
  const raw = value as Record<string, unknown>;
  const address = raw.address && typeof raw.address === "object" ? raw.address as Record<string, unknown> : null;
  const addressText = optionalText(address?.text);
  const orderNumber = address?.orderNumber;
  return {
    name: optionalText(raw.name),
    phone: optionalText(raw.phone),
    email: optionalText(raw.email),
    address: addressText
      ? { orderNumber: typeof orderNumber === "number" && Number.isSafeInteger(orderNumber) ? orderNumber : null, text: addressText }
      : null,
  };
}

/**
 * Build a same-origin customer auth URL.
 * On the client, uses a relative path (same-origin proxy).
 * On SSR, also uses relative path (resolved by the Astro route).
 */
function authUrl(subpath: string): string {
  return `/api/customer-auth/${subpath}`;
}

const CUSTOMER_AUTH_READ_TIMEOUT_MS = 8_000;
const CUSTOMER_AUTH_WRITE_TIMEOUT_MS = 12_000;
let inFlightCustomerSessionRead: Promise<AuthState> | null = null;

async function customerAuthFetch(
  input: string,
  init: RequestInit = {},
  timeoutMs = CUSTOMER_AUTH_READ_TIMEOUT_MS,
): Promise<Response> {
  const controller = new AbortController();
  const timeoutId = globalThis.setTimeout(() => controller.abort(), timeoutMs);

  // The page's presence (`bn`): a code or message the request sends speaks its language.
  const presence = currentPresence();
  const headers = presence ? new Headers(init.headers) : init.headers;
  if (presence) (headers as Headers).set(STOREFRONT_PRESENCE_HEADER, presence);
  try {
    return await fetch(input, {
      ...init,
      ...(headers ? { headers } : {}),
      signal: controller.signal,
    });
  } finally {
    globalThis.clearTimeout(timeoutId);
  }
}

async function readEnvelope<T>(res: Response): Promise<AuthApiEnvelope<T>> {
  try {
    return (await res.json()) as AuthApiEnvelope<T>;
  } catch {
    return {
      success: false,
      error: {
        message: res.ok
          ? "Invalid account response. Please try again."
          : `Request failed with status ${res.status}`,
      },
    };
  }
}

function errorDetails(raw: AuthApiEnvelope): { retryAfterSeconds?: number; attemptsLeft?: number; reason?: string; field?: string } {
  return typeof raw.error === "object" && raw.error.details ? raw.error.details : {};
}

/**
 * Refusals use stable codes and the page language; backend prose stays
 * internal. A rate limit says its wait, unless the caller counts it down.
 */
function failureMessage(res: Response, raw: AuthApiEnvelope, options: { showWait?: boolean } = {}): string {
  return buyerApiErrorText(raw, { status: res.status, headers: res.headers, showWait: options.showWait });
}

function isTemporaryReadFailure(status: number): boolean {
  return status === 0 || status === 408 || status === 429 || status >= 500;
}

function isFailedEnvelope(raw: AuthApiEnvelope): boolean {
  return raw.success === false;
}

/** Timeouts and network failures read the same to a buyer. */
function networkErrorMessage(_error: unknown): string {
  return buyerApiErrorText(null, { status: 0 });
}

function clearInFlightCustomerSessionRead(): void {
  inFlightCustomerSessionRead = null;
}

function clearReadableCustomerAuthMirrorCookie(): void {
  if (typeof document === "undefined") return;
  document.cookie = "cs_auth=; expires=Thu, 01 Jan 1970 00:00:00 UTC; path=/;";
}

/** One address of the account's address book (MARKETS-DESIGN D7). */
export interface CustomerAddress {
  id: string;
  isDefault: boolean;
  /** The default billing address (none: the default address bills). */
  isDefaultBilling?: boolean;
  /** ISO 3166-1 alpha-2. */
  countryCode: string;
  /** The recipient when not the account holder (null: the account's name). */
  name: string | null;
  company: string | null;
  line1: string | null;
  line2: string | null;
  dependentLocality: string | null;
  locality: string | null;
  adminArea: string | null;
  postalCode: string | null;
  /** E.164; null: the account's phone. */
  phone: string | null;
  /** Bangladesh: the delivery locations (ids and names). */
  city: string | null;
  zone: string | null;
  area: string | null;
  cityName: string | null;
  zoneName: string | null;
  areaName: string | null;
  validationSkipped: boolean;
}

export interface CustomerInfo {
  email: string;
  name: string;
  phone?: string;
  /** The WhatsApp number when it is not the phone (null: the phone). */
  whatsapp?: string | null;
  /** The account signs in with its phone (proven by code). */
  phoneVerified?: boolean;
  customerId?: string;
  /** The address book's default address (checkout prefills it), or null. */
  defaultAddress?: CustomerAddress | null;
  /** A complete default delivery address is saved (checkout can prefill it). */
  profileComplete?: boolean;
}

export interface AuthState {
  authenticated: boolean;
  customer?: CustomerInfo;
  unavailable?: boolean;
  error?: string;
  status?: number;
}

/**
 * Send a sign-in code. The same call for new and returning buyers.
 */
export async function sendCustomerOtp(input: SendCustomerOtpInput): Promise<SendCustomerOtpResult> {
  try {
    const res = await customerAuthFetch(authUrl("send-otp"), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      credentials: "include",
      body: JSON.stringify(input),
    }, CUSTOMER_AUTH_WRITE_TIMEOUT_MS);
    const raw = await readEnvelope<SendOtpData>(res);
    if (!res.ok || isFailedEnvelope(raw)) {
      return {
        success: false,
        // The dialog counts this wait down beside the message.
        error: failureMessage(res, raw, { showWait: false }),
        retryAfterSeconds: refusalWaitSeconds(raw, res.headers),
        // The cooldown or the contact's ceiling: the code already sent still works.
        codeStillValid: isCodeStillValidRefusal(errorDetails(raw).reason),
      };
    }
    return { success: true, resendAfterSeconds: raw.data?.resendAfterSeconds ?? 60 };
  } catch (error: unknown) {
    return { success: false, error: networkErrorMessage(error) };
  }
}

/**
 * Check a code: signs in, or reports that a new buyer must add details.
 */
export async function verifyCustomerOtp(input: VerifyCustomerOtpInput): Promise<VerifyCustomerOtpResult> {
  try {
    const res = await customerAuthFetch(authUrl("verify-otp"), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      credentials: "include",
      body: JSON.stringify(input),
    }, CUSTOMER_AUTH_WRITE_TIMEOUT_MS);
    const raw = await readEnvelope<VerifyOtpData>(res);
    const data = raw.data;
    if (!res.ok || isFailedEnvelope(raw) || !data?.status) {
      return { success: false, error: failureMessage(res, raw), attemptsLeft: errorDetails(raw).attemptsLeft };
    }
    if (data.status === "needs_account_details") {
      return { success: true, status: data.status, suggestion: readSuggestion(data.suggestion) };
    }
    if (!data.customer) return { success: false, error: buyerApiErrorText(null) };
    if (data.customer.customerId) reconcileCheckoutAfterSignIn(data.customer.customerId);
    clearInFlightCustomerSessionRead();
    if (data.isNewUser === true) {
      // Meta and TikTok CompleteRegistration, GA4 sign_up (consent permitting).
      const customerId = data.customer.customerId;
      void import("../analytics").then(({ trackCompleteRegistration }) => trackCompleteRegistration({ customerId })).catch(() => undefined);
    }
    return { success: true, status: "signed_in", customer: data.customer, isNewUser: data.isNewUser === true };
  } catch (error: unknown) {
    return { success: false, error: networkErrorMessage(error) };
  }
}

/**
 * Get current customer session info.
 */
export async function getCustomerSession(): Promise<AuthState> {
  if (inFlightCustomerSessionRead) {
    return inFlightCustomerSessionRead;
  }

  inFlightCustomerSessionRead = (async (): Promise<AuthState> => {
    try {
      const res = await customerAuthFetch(authUrl("me"), {
        credentials: "include",
        cache: "no-store",
      });
      const raw = await readEnvelope<SessionData>(res);
      const data = raw.data ?? (raw as unknown as SessionData);
      if (!res.ok || isFailedEnvelope(raw) || typeof data.authenticated !== "boolean") {
        const unavailable = isTemporaryReadFailure(res.status) || res.ok;
        if (!unavailable) clearReadableCustomerAuthMirrorCookie();
        return {
          authenticated: false,
          unavailable,
          status: res.status,
          error: failureMessage(res, raw),
        };
      }
      if (!data.authenticated) clearReadableCustomerAuthMirrorCookie();
      return data as AuthState;
    } catch (error: unknown) {
      return {
        authenticated: false,
        unavailable: true,
        status: 0,
        error: networkErrorMessage(error),
      };
    }
  })();

  try {
    return await inFlightCustomerSessionRead;
  } finally {
    clearInFlightCustomerSessionRead();
  }
}

/**
 * Log out the current customer.
 * Uses a same-origin proxy (/api/auth/logout) to guarantee the browser
 * processes the Set-Cookie headers that clear the HttpOnly cs_tok cookie.
 * Cross-origin Set-Cookie from a different domain is
 * silently dropped by modern browsers.
 */
export async function logoutCustomer(): Promise<void> {
  clearBuyerAttributes();
  clearInFlightCustomerSessionRead();
  clearReadableCustomerAuthMirrorCookie();
  try {
    await fetch("/api/auth/logout", {
      method: "POST",
      credentials: "include",
      cache: "no-store",
    });
  } catch {
    // Ignore errors — client-side cs_auth clear is a fallback
  }
}

export interface CustomerOrderItem {
  productId: string;
  variantId: string | null;
  quantity: number;
  price: number;
  productName: string | null;
  productSlug: string | null;
  productImage: string | null;
  variantLabel: string | null;
  unitPriceMinor?: number | null;
  lineSubtotalMinor?: number | null;
  discountAmountMinor?: number | null;
  taxableAmountMinor?: number | null;
  taxAmountMinor?: number;
  /** The bundle the row was bought in (rows of one bundle share its id); null for a plain row. */
  bundle?: { id: string; title: string; units: number | null; perUnit: number | null } | null;
}

export interface CustomerOrderShipment {
  id: string;
  providerType: string;
  providerName: string | null;
  status: string;
  rawStatus: string | null;
  trackingId: string | null;
  trackingUrl: string | null;
  courierName: string | null;
  /** Buyer words for the courier state ("On its way"); never provider states. */
  statusLabel: string;
  lastChecked: string | null;
  updatedAt: string | null;
  createdAt: string | null;
}

export interface CustomerOrder {
  id: string;
  /** Short sequential number ("#1001"); null until the store has one. */
  orderNumber?: number | null;
  status: string;
  statusLabel: string;
  /** What the buyer is shown of the order, decided by the API (lib/buyer-order-words.ts words it). */
  buyerView: BuyerOrderView;
  currencyCode: string;
  openSupportRequestType: string | null;
  totalAmount: number;
  paidAmount: number;
  balanceDue: number;
  shippingCharge: number;
  shippingMethodId: string | null;
  shippingMethodName: string | null;
  shippingMethodDescription: string | null;
  shippingMethodBaseAmountMinor: number | null;
  shippingFeeWaived: boolean | null;
  discountAmount: number | null;
  paymentStatus: string;
  paymentMethod: string;
  fulfillmentStatus: string;
  /** Null when nothing ships (pickup, service-only or digital orders). */
  shippingAddress: string | null;
  /** The rest of the shipping snapshot (MARKETS-DESIGN D7); a Bangladesh order adds City/Thana/Area. */
  shippingCountryCode?: string | null;
  shippingAddressLine2?: string | null;
  shippingDependentLocality?: string | null;
  shippingLocality?: string | null;
  shippingAdminArea?: string | null;
  shippingPostalCode?: string | null;
  requiresShipping?: boolean;
  shippingMethodKind?: DeliveryMethodKind | null;
  cityName: string | null;
  zoneName: string | null;
  areaName: string | null;
  notes: string | null;
  createdAt: string | null;
  latestShipment: CustomerOrderShipment | null;
  items: CustomerOrderItem[];
}

export interface CustomerOrdersPagination {
  limit: number;
  returned: number;
  hasMore: boolean;
  nextCursor: string | null;
}

export interface CustomerOrderDetailPayment {
  id: string;
  amount: number;
  currency: string;
  paymentMethod: string;
  paymentType: string;
  status: string;
  codReceiptUrl: string | null;
  createdAt: string | null;
  updatedAt: string | null;
}

export interface CustomerOrderDetailPaymentPlan {
  totalAmount: number;
  depositAmount: number;
  balanceDue: number;
  balanceDueDate: string | null;
  status: string;
  depositPaidAt: string | null;
  balancePaidAt: string | null;
  createdAt: string | null;
  updatedAt: string | null;
}

export interface CustomerOrderDetailCod {
  codStatus: string;
  deliveryAttempts: number;
  failureReason: string | null;
  collectedAmount: number | null;
  receiptUrl: string | null;
  lastAttemptAt: string | null;
  collectedAt: string | null;
  updatedAt: string | null;
}

export interface CustomerOrderTimelineEvent {
  id: string;
  type: "order" | "payment" | "refund" | "request";
  requestType?: string;
  status: string;
  label: string;
  happenedAt: string | null;
  details?: string | null;
}

export interface CustomerOrderRefundAttempt {
  id: string;
  orderId: string;
  amount: number;
  currency: string;
  gateway: string;
  status: "queued" | "checking" | "processing" | "settled" | "failed";
  providerStatus: null;
  active: boolean;
  severity: "info" | "success" | "warning" | "danger";
  label: string;
  message: string;
  createdAt: string | null;
  updatedAt: string | null;
  nextProbeAt: string | null;
  lastProbeAt: string | null;
  refundedAt: string | null;
  failedAt: string | null;
}

export interface CustomerActiveRefundOperation {
  active: true;
  status: string;
  severity: "info" | "success" | "warning" | "danger";
  label: string;
  message: string;
  amount: number;
  currency: string;
  gateway: string;
  attemptCount: number;
  nextProbeAt: string | null;
  lastProbeAt: string | null;
  providerStatus: null;
}

/** The payment the buyer may make, or why the session route would start none (the receipt sends the same). */
export interface CustomerPaymentRecovery {
  eligible: boolean;
  /** The method a payment starts first. */
  gateway: string | null;
  /** Every method a session would be accepted for, the order's own first. */
  gateways: string[];
  paymentType: "full" | "deposit" | "balance" | null;
  amountDue: number;
  /** Why not, a code the page words (lib/buyer-order-words.ts); null exactly when eligible. */
  refusal: import("@scalius/shared/buyer-order-view").PaymentRefusal | null;
  requiresCardForm: boolean;
  hostedRedirect: boolean;
}

export type CustomerOrderSupportRequestType = "cancel_pre_shipment" | "return" | "refund";

export interface CustomerOrderSupportRequest {
  id: string;
  orderId: string;
  customerId: string;
  type: CustomerOrderSupportRequestType;
  status: string;
  active: boolean;
  severity: "info" | "success" | "warning" | "danger";
  label: string;
  actionLabel: string;
  reason: string;
  submittedAt: string | null;
  resolvedAt: string | null;
  createdAt: string | null;
  updatedAt: string | null;
}

export interface CustomerOrderSupportRequestAction {
  type: CustomerOrderSupportRequestType;
  label: string;
  description: string;
  eligible: boolean;
  disabledReason: string | null;
  /** A return: the delivered lines to choose from. */
  returnableItems?: ReturnableOrderLine[];
}

export interface CreateCustomerOrderSupportRequestInput {
  type: CustomerOrderSupportRequestType;
  reason: string;
  message?: string | null;
  /** A return: the lines and how many of each come back. */
  items?: Array<{ orderItemId: string; quantity: number }>;
}

interface CustomerOrderSupportRequestData {
  request: CustomerOrderSupportRequest;
  supportRequests: CustomerOrderSupportRequest[];
  supportRequestActions: CustomerOrderSupportRequestAction[];
  supportRequestIntro: string;
}

export type CustomerOrderPaymentSession = CustomerOrderPaymentSessionData;

export interface CustomerOrderProgress {
  steps: Array<{ key: "placed" | "confirmed" | "shipped" | "delivered"; label: string; done: boolean; happenedAt: string | null }>;
  outcome: { key: string; label: string; happenedAt: string | null } | null;
}

export interface CustomerOrderDetailOrder {
  id: string;
  orderNumber?: number | null;
  invoiceNumber: number | null;
  status: string;
  statusLabel: string;
  customerName: string;
  customerPhone: string;
  totalAmount: number;
  paidAmount: number;
  balanceDue: number;
  shippingCharge: number;
  discountAmount: number | null;
  currencyCode?: string | null;
  currencyDecimalPlaces?: number | null;
  subtotalAmountMinor?: number | null;
  shippingAmountMinor?: number | null;
  shippingMethodId?: string | null;
  shippingMethodName?: string | null;
  shippingMethodDescription?: string | null;
  shippingMethodBaseAmountMinor?: number | null;
  shippingFeeWaived?: boolean | null;
  discountAmountMinor?: number | null;
  taxAmountMinor?: number;
  totalAmountMinor?: number | null;
  taxLabel?: string | null;
  pricesIncludeTax?: boolean;
  paymentStatus: string;
  paymentMethod: string;
  /** An invoice's terms (pay later by its due date); null when the order is not paid by invoice. */
  paymentTerms?: { kind: "net"; days: number; dueAt: string; overdue: boolean } | null;
  fulfillmentStatus: string;
  expectedDelivery: string | null;
  /** Null when nothing ships (pickup, service-only or digital orders). */
  shippingAddress: string | null;
  /** The rest of the shipping snapshot (MARKETS-DESIGN D7); a Bangladesh order adds City/Thana/Area. */
  shippingCountryCode?: string | null;
  shippingAddressLine2?: string | null;
  shippingDependentLocality?: string | null;
  shippingLocality?: string | null;
  shippingAdminArea?: string | null;
  shippingPostalCode?: string | null;
  city: string | null;
  zone: string | null;
  area: string | null;
  cityName: string | null;
  zoneName: string | null;
  areaName: string | null;
  notes: string | null;
  createdAt: string | null;
  updatedAt: string | null;
  /** The order thread, once the buyer or the store has written on it. */
  conversationId?: string | null;
}

export interface CustomerOrderDetail {
  buyerUi?: BuyerUiBlock[];
  /** The apps' add-on rows, folded by the server from the order's frozen lines (`readAddOnRows`). */
  addOns?: unknown;
  /** The apps' checkout answers the buyer gave (`<app id>.<key>`), worded with `attributeApps`. */
  appAnswers?: Record<string, string>;
  attributeApps?: import("@scalius/shared/plugins/checkout-attribute-text").CheckoutAttributeApp[];
  order: CustomerOrderDetailOrder & OrderFulfilmentFacts;
  /** Each handed-over action: a parcel sent, a pickup, a performed service. */
  fulfillments?: BuyerOrderFulfilment[];
  items: Array<CustomerOrderItem & OrderLineFulfilmentFacts & {
    id: string;
    productSlug: string | null;
    unitPrice: number;
    lineTotal: number;
    createdAt: string | null;
    /** Wave B facts about the line (review, downloads, gift cards, warranty); absent until each feature ships. */
    extras?: OrderLineExtras | null;
  }>;
  shipments: Array<CustomerOrderShipment & {
    note: string | null;
    shipmentAmount: number | null;
    isFinalShipment: boolean;
  }>;
  payments: CustomerOrderDetailPayment[];
  refundAttempts: CustomerOrderRefundAttempt[];
  activeRefundOperation: CustomerActiveRefundOperation | null;
  supportRequests: CustomerOrderSupportRequest[];
  supportRequestActions: CustomerOrderSupportRequestAction[];
  /** The store's own words over the requests; null: the storefront's, in the page language. */
  supportRequestIntro: string | null;
  paymentPlan: CustomerOrderDetailPaymentPlan | null;
  cod: CustomerOrderDetailCod | null;
  progress: CustomerOrderProgress;
  paymentRecovery: CustomerPaymentRecovery;
  /** What the buyer is shown of the order, decided by the API: the receipt sends the same. */
  buyerView: BuyerOrderDetailView;
  timeline: CustomerOrderTimelineEvent[];
  /** Each discount used, as on the receipt: `amount` off the items, `shippingAmount` off delivery. */
  discounts?: OrderReceiptDiscount[];
}

/** The profile is the name; addresses are in the address book. */
export interface ProfileUpdateData {
  name?: string;
}

/**
 * Update customer profile. Requires active session (cs_tok cookie).
 */
export async function updateCustomerProfile(data: ProfileUpdateData): Promise<{
  success: boolean;
  customer?: CustomerInfo;
  error?: string;
  status?: number;
  unavailable?: boolean;
}> {
  try {
    const res = await customerAuthFetch(authUrl("profile"), {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      credentials: "include",
      body: JSON.stringify(data),
    }, CUSTOMER_AUTH_WRITE_TIMEOUT_MS);
    const raw = await readEnvelope<ProfileData>(res);
    const result = raw.data ?? (raw as unknown as ProfileData); // Unwrap envelope
    if (!res.ok || isFailedEnvelope(raw)) {
      return {
        success: false,
        error: failureMessage(res, raw),
        status: res.status,
        unavailable: isTemporaryReadFailure(res.status) || res.ok,
      };
    }
    clearInFlightCustomerSessionRead();
    return { success: true, customer: result.customer };
  } catch (error: unknown) {
    return { success: false, error: networkErrorMessage(error), status: 0, unavailable: true };
  }
}

/**
 * Get customer order history. Requires active session (cs_tok cookie).
 */
export async function getCustomerOrders(options: {
  cursor?: string | null;
  limit?: number;
} = {}): Promise<{
  success: boolean;
  orders: CustomerOrder[];
  customer?: CustomerInfo;
  pagination?: CustomerOrdersPagination;
  /** Set only when the account's own phone is unverified and the store can text it a code. */
  phoneVerification?: PhoneVerificationPrompt | null;
  error?: string;
  status?: number;
  unavailable?: boolean;
}> {
  try {
    const params = new URLSearchParams();
    if (options.cursor) params.set("cursor", options.cursor);
    if (options.limit) params.set("limit", String(options.limit));
    const path = params.size > 0 ? `orders?${params.toString()}` : "orders";
    const res = await customerAuthFetch(authUrl(path), {
      credentials: "include",
      cache: "no-store",
    });
    const raw = await readEnvelope<OrdersData>(res);
    const data = raw.data ?? (raw as unknown as OrdersData); // Unwrap envelope
    if (!res.ok || isFailedEnvelope(raw) || !Array.isArray(data.orders)) {
      return {
        success: false,
        orders: [],
        error: failureMessage(res, raw),
        status: res.status,
        unavailable: isTemporaryReadFailure(res.status) || res.ok,
      };
    }
    return {
      success: true,
      orders: data.orders || [],
      customer: data.customer,
      ...(data.pagination ? { pagination: data.pagination } : {}),
      phoneVerification: readPhoneVerification(data.phoneVerification),
    };
  } catch (error: unknown) {
    return {
      success: false,
      orders: [],
      error: networkErrorMessage(error),
      status: 0,
      unavailable: true,
    };
  }
}

/** The account's own phone, still unverified, when the store can text it a code. */
export interface PhoneVerificationPrompt {
  /** E.164 phone of this account ("+8801712345678"); shown formatted, never put in a URL. */
  phone: string;
}

function readPhoneVerification(value: unknown): PhoneVerificationPrompt | null {
  if (!value || typeof value !== "object") return null;
  const phone = (value as Record<string, unknown>).phone;
  return typeof phone === "string" && phone.trim() ? { phone: phone.trim() } : null;
}

/**
 * Where the confirming code of a phone change went: how the account signs in
 * now (its proven email, else its proven phone). The verify call sends that
 * code as `currentCode`.
 */
export type PhoneCodeConfirmWith = "email" | "phone";

/**
 * Why a phone route refused, for the prompt to word; absent, `error` (the
 * catalogue's words) says it.
 * - `no_sign_in_to_confirm`: no code can reach how the account signs in now: only the store can help.
 * - `phone_on_another_account`: the number is proven on another account: sign in with it.
 * - `current_sign_in_code_required`: the code sent to `confirmWith` is missing.
 * - `codes_still_valid`: too soon for new codes; the codes already sent still work.
 * - `wrong_code` / `expired_code`: one of the two codes is wrong, or can't be used anymore.
 * - `codes_unavailable`: the store can't send text codes right now.
 * - `invalid_phone` / `bd_mobile_required` / `country_not_accepted`: the new number can't be read, isn't a Bangladesh mobile, or is from a country the store doesn't take.
 */
export type PhoneCodeRefusal =
  | "no_sign_in_to_confirm"
  | "phone_on_another_account"
  | "current_sign_in_code_required"
  | "codes_still_valid"
  | "wrong_code"
  | "expired_code"
  | "codes_unavailable"
  | "invalid_phone"
  | "bd_mobile_required"
  | "country_not_accepted";

export type SendPhoneVerificationCodeResult =
  | { success: true; resendAfterSeconds: number; confirmWith: PhoneCodeConfirmWith }
  | { success: false; error: string; status: number; retryAfterSeconds?: number; refusal?: PhoneCodeRefusal };

export type VerifyPhoneResult =
  | { success: true; movedOrders: number }
  | { success: false; error: string; status: number; attemptsLeft?: number; refusal?: PhoneCodeRefusal };

const NAMED_PHONE_REFUSALS: ReadonlySet<string> = new Set(["no_sign_in_to_confirm", "phone_on_another_account", "current_sign_in_code_required"]);
/** How the API reads a typed number (`parseContactPhone`'s reasons) on the `phone` field. */
const PHONE_NUMBER_REFUSALS: Readonly<Record<string, PhoneCodeRefusal>> = {
  too_short: "invalid_phone", invalid: "invalid_phone", bd_mobile_required: "bd_mobile_required", country_not_accepted: "country_not_accepted",
};

/** The API's refusal of a phone route as the prompt words it, from machine fields only. */
function phoneCodeRefusal(res: Response, raw: AuthApiEnvelope): PhoneCodeRefusal | undefined {
  const { reason, field } = errorDetails(raw);
  if (reason && NAMED_PHONE_REFUSALS.has(reason)) return reason as PhoneCodeRefusal;
  if (reason && field === "phone" && Object.hasOwn(PHONE_NUMBER_REFUSALS, reason)) return PHONE_NUMBER_REFUSALS[reason];
  if (isCodeStillValidRefusal(reason)) return "codes_still_valid";
  const kind = buyerApiErrorKind(raw, res.status);
  if (kind === "wrongCode") return "wrong_code";
  if (kind === "expiredCode") return "expired_code";
  return undefined;
}

/**
 * Start proving a sign-in phone: without `phone`, the account's own (the
 * server reads it from the session, no body); with it, a new number the
 * account's phone moves to (in the body, never a URL). Two codes go out: one
 * to `confirmWith`, one to the number.
 */
export async function sendPhoneVerificationCode(phone?: string): Promise<SendPhoneVerificationCodeResult> {
  try {
    const res = await customerAuthFetch(authUrl("phone/send-code"), {
      method: "POST",
      credentials: "include",
      ...(phone ? { headers: { "Content-Type": "application/json" }, body: JSON.stringify({ phone }) } : {}),
    }, CUSTOMER_AUTH_WRITE_TIMEOUT_MS);
    const raw = await readEnvelope<{ resendAfterSeconds?: number; confirmWith?: string }>(res);
    const data = raw.data;
    if (!res.ok || isFailedEnvelope(raw) || !data || (data.confirmWith !== "email" && data.confirmWith !== "phone")) {
      // Only send-code answers 503 for the store's text codes.
      const refusal = phoneCodeRefusal(res, raw) ?? (res.status === 503 ? "codes_unavailable" : undefined);
      // The account page counts this wait down beside the message.
      return {
        success: false,
        error: failureMessage(res, raw, { showWait: false }),
        status: res.status,
        retryAfterSeconds: refusalWaitSeconds(raw, res.headers),
        ...(refusal ? { refusal } : {}),
      };
    }
    return { success: true, resendAfterSeconds: data.resendAfterSeconds ?? 60, confirmWith: data.confirmWith };
  } catch (error: unknown) {
    return { success: false, error: networkErrorMessage(error), status: 0 };
  }
}

/**
 * Prove the phone with both codes: `code` sent to the number (the account's
 * own, or `phone` when it moves to a new one), `currentCode` sent to
 * `confirmWith`. On success the API has signed out every session of the
 * account and set a new session cookie: the caller reloads.
 */
export async function verifyPhone(codes: { code: string; currentCode: string; phone?: string }): Promise<VerifyPhoneResult> {
  try {
    const res = await customerAuthFetch(authUrl("phone/verify"), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      credentials: "include",
      body: JSON.stringify({ code: codes.code, currentCode: codes.currentCode, ...(codes.phone ? { phone: codes.phone } : {}) }),
    }, CUSTOMER_AUTH_WRITE_TIMEOUT_MS);
    const raw = await readEnvelope<{ movedOrders?: number }>(res);
    const data = raw.data;
    if (!res.ok || isFailedEnvelope(raw) || !data) {
      const refusal = phoneCodeRefusal(res, raw);
      return {
        success: false,
        error: failureMessage(res, raw),
        status: res.status,
        attemptsLeft: errorDetails(raw).attemptsLeft,
        ...(refusal ? { refusal } : {}),
      };
    }
    return { success: true, movedOrders: typeof data.movedOrders === "number" && data.movedOrders > 0 ? data.movedOrders : 0 };
  } catch (error: unknown) {
    return { success: false, error: networkErrorMessage(error), status: 0 };
  }
}

/**
 * Get one customer order detail/timeline. Requires active session (cs_tok cookie).
 */
export async function getCustomerOrderDetail(orderId: string, options: { buyerUi?: boolean } = {}): Promise<{
  success: boolean;
  detail?: CustomerOrderDetail;
  error?: string;
  status?: number;
  unavailable?: boolean;
}> {
  if (!orderId) {
    return { success: false, error: buyerApiErrorText(null, { status: 400 }), status: 400 };
  }

  try {
    // The account order page's own read asks the apps to draw (`buyerUi=run`); Buy again does not.
    const res = await customerAuthFetch(authUrl(`orders/${encodeURIComponent(orderId)}${options.buyerUi ? "?buyerUi=run" : ""}`), {
      credentials: "include",
      cache: "no-store",
      headers: await buyerUiLocaleHeaders(),
    });
    const raw = await readEnvelope<CustomerOrderDetail>(res);
    const detail = raw.data ?? (raw as unknown as CustomerOrderDetail);
    if (!res.ok || isFailedEnvelope(raw) || !detail.order) {
      return {
        success: false,
        error: failureMessage(res, raw),
        status: res.status,
        unavailable: isTemporaryReadFailure(res.status) || res.ok,
      };
    }
    return { success: true, detail };
  } catch (error: unknown) {
    return { success: false, error: networkErrorMessage(error), status: 0, unavailable: true };
  }
}

/**
 * Create a support request for an order owned by the signed-in customer.
 * This records buyer intent only; it never changes order, shipment, or payment state.
 */
export async function createCustomerOrderSupportRequest(
  orderId: string,
  input: CreateCustomerOrderSupportRequestInput,
): Promise<{
  success: boolean;
  data?: CustomerOrderSupportRequestData;
  error?: string;
  status?: number;
}> {
  if (!orderId) {
    return { success: false, error: buyerApiErrorText(null, { status: 400 }), status: 400 };
  }

  try {
    const res = await customerAuthFetch(authUrl(`orders/${encodeURIComponent(orderId)}/support-requests`), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      credentials: "include",
      cache: "no-store",
      body: JSON.stringify(input),
    }, CUSTOMER_AUTH_WRITE_TIMEOUT_MS);
    const raw = await readEnvelope<CustomerOrderSupportRequestData>(res);
    const data = raw.data ?? (raw as unknown as CustomerOrderSupportRequestData);
    if (!res.ok || isFailedEnvelope(raw) || !data.request) {
      return {
        success: false,
        error: failureMessage(res, raw),
        status: res.status,
      };
    }
    return { success: true, data };
  } catch (error: unknown) {
    return { success: false, error: networkErrorMessage(error), status: 0 };
  }
}

/**
 * Create a payment session for an order owned by the signed-in customer.
 * This endpoint never accepts or returns receipt tokens.
 */
type CreateCustomerOrderPaymentSessionOptions = Pick<PaymentSessionRetryOptions, "onProcessing"> & {
  gateway?: string;
  replaceExistingAttempt?: boolean;
};

export async function createCustomerOrderPaymentSession(orderId: string, options: CreateCustomerOrderPaymentSessionOptions = {}): Promise<{
  success: boolean;
  session?: CustomerOrderPaymentSession;
  error?: string;
  status?: number;
}> {
  if (!orderId) {
    return { success: false, error: buyerApiErrorText(null, { status: 400 }), status: 400 };
  }

  try {
    const { data: rawResponse, response: res } = await fetchPaymentSessionWithProcessingRetry(() => customerAuthFetch(authUrl(`orders/${encodeURIComponent(orderId)}/payment-session`), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      credentials: "include",
      cache: "no-store",
      body: JSON.stringify({
        ...(options.gateway ? { gateway: options.gateway } : {}),
        ...(options.replaceExistingAttempt !== undefined
          ? { replaceExistingAttempt: options.replaceExistingAttempt }
          : {}),
      }),
    }, CUSTOMER_AUTH_WRITE_TIMEOUT_MS), {
      onProcessing: options?.onProcessing,
    });
    const raw = rawResponse as unknown as AuthApiEnvelope<CustomerOrderPaymentSessionData | CustomerOrderPaymentSessionProcessingData>;
    const session = unwrapPaymentSessionPayload(rawResponse) as unknown as CustomerOrderPaymentSessionData | CustomerOrderPaymentSessionProcessingData;
    if (!res.ok || isFailedEnvelope(raw) || !isCustomerOrderPaymentSession(session)) {
      return {
        success: false,
        error: failureMessage(res, raw),
        status: res.status,
      };
    }
    return { success: true, session: session as CustomerOrderPaymentSessionData };
  } catch (error: unknown) {
    if (error instanceof PaymentSessionProcessingTimeoutError) {
      return { success: false, error: buyerApiErrorText({ code: "payment_session_processing" }), status: error.status };
    }
    return { success: false, error: networkErrorMessage(error), status: 0 };
  }
}
