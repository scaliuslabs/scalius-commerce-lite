// The payment page's server side (`/pay`): reading what an order owes with
// the proof this browser holds, starting a payment, and deciding what the
// page says. The proof travels in request bodies between servers only: never
// in a page URL, a log or the browser's scripts.
import type { CashDuePlace } from "@scalius/shared/order-payment-methods";
import type { PaymentRefusal } from "@scalius/shared/buyer-order-view";
import type { CheckoutLanguageData } from "@scalius/shared/checkout-language";
import { apiFetch } from "@/lib/api/transport";
import { endedCheckoutOf } from "@/lib/api/orders";
import type { CustomerPaymentRecovery } from "@/lib/api/customer-auth";
import { normalizeHostedCheckoutUrl } from "@/lib/checkout/redirect-url";
import { getPaymentSessionApiErrorCode, PAYMENT_AMOUNT_CHANGED, PAYMENT_SESSION_PROXY_TIMEOUT_MS } from "@/lib/checkout/payment-session-proxy";
import { buyerIpHeaders } from "@/lib/order-lookup-api";
import type { PayMessage, PayNotice } from "@/lib/pay-copy";

const VIEW_TIMEOUT_MS = 15_000;
/** How many times the page asks again after a buyer comes back, before it says the payment is not here yet. */
export const PAY_CHECKS = 6;
const PAY_LINK_TOKEN = /^pay_[A-Za-z0-9_-]{21}$/;
export const PAY_ORDER_ID = /^[A-Za-z0-9_-]{1,128}$/;

interface PayOrder {
  id: string;
  orderNumber: number | null;
  firstName: string | null;
  status: string;
  paymentStatus: string;
  paymentMethod: string;
  address: string | null;
  /** Absent from an API a release behind: then cash is not promised. */
  linesTakeCash?: boolean;
  shippingCountryCode?: string | null;
  phone: string | null;
  currencyCode: string;
  subtotal: number;
  shipping: number;
  discount: number;
  charges?: Array<{ title: string; amount: number }>;
  tax: number;
  total: number;
  paid: number;
  balanceDue: number;
  /** Where `balanceDue` is paid in cash; null where it is not. */
  cashDue?: CashDuePlace | null;
  returnedNotCharged?: number;
  refunded?: number;
  items: Array<{ productName: string | null; variantLabel: string | null; quantity: number; productImage: string | null }>;
}

export type PayView =
  | { link: "active"; order: PayOrder; payment: CustomerPaymentRecovery }
  | { link: "expired" | "off" | "unknown" | "unavailable" | "ended" };

async function askPaymentView(request: Request, body: { token: string; orderId?: string }): Promise<Response> {
  return apiFetch("/orders/payment-view", {
    method: "POST",
    headers: { "Content-Type": "application/json", ...buyerIpHeaders(request) },
    body: JSON.stringify(body),
    cache: "no-store",
  }, { retries: 0, timeout: VIEW_TIMEOUT_MS, auth: true });
}

/** The order a private link opens, or why it opens none. The page it leads to reads the order. */
export async function openPayLink(request: Request, token: string): Promise<{ link: "active"; orderId: string } | { link: Exclude<PayView["link"], "active"> }> {
  if (!PAY_LINK_TOKEN.test(token)) return { link: "unknown" };
  try {
    const response = await askPaymentView(request, { token });
    if (response.status === 404 || response.status === 400) return { link: "unknown" };
    if (!response.ok) return { link: "unavailable" };
    const { data } = await response.json() as { data: { link: "active"; orderId: string } | { link: "expired" | "off" } };
    return data;
  } catch (error) {
    console.error("[pay] link read failed:", error instanceof Error ? error.name : "unknown");
    return { link: "unavailable" };
  }
}

/** What the order owes, for one proof. A link the API does not know, and a proof it refuses, read the same. */
async function readPayView(request: Request, token: string, orderId: string): Promise<PayView> {
  try {
    const response = await askPaymentView(request, { token, orderId });
    if (await endedCheckoutOf(response)) return { link: "ended" };
    if (response.status === 404 || response.status === 400) return { link: "unknown" };
    if (!response.ok) return { link: "unavailable" };
    const { data } = await response.json() as { data: { link: "active" | "expired" | "off"; order: PayOrder; payment: CustomerPaymentRecovery } };
    return data.link === "active" ? { link: "active", order: data.order, payment: data.payment } : { link: data.link };
  } catch (error) {
    console.error("[pay] order read failed:", error instanceof Error ? error.name : "unknown");
    return { link: "unavailable" };
  }
}

/** The first proof that still opens the order (the link opened last, then the receipt); else why the first does not. */
export async function openPayView(request: Request, proofs: readonly string[], orderId: string): Promise<{ view: PayView; proof: string | null }> {
  let refused: PayView = { link: "unknown" };
  for (const [index, proof] of proofs.entries()) {
    const view = await readPayView(request, proof, orderId);
    if (view.link === "active" || view.link === "unavailable" || view.link === "ended") return { view, proof };
    if (index === 0) refused = view;
  }
  return { view: refused, proof: null };
}

/** What a deposit leaves to pay and when, in the payment step's own words ("Due on delivery"); null when it leaves nothing. */
export function restAfterDeposit(
  { restDue, amountDue }: Pick<CustomerPaymentRecovery, "restDue" | "amountDue">,
  balanceDue: number,
  copy: Pick<CheckoutLanguageData, "dueLaterText" | "dueOnDeliveryText" | "dueAtPickupText" | "dueAtServiceText">,
): { label: string; amount: number } | null {
  if (!restDue || balanceDue <= amountDue) return null;
  const label = { later: copy.dueLaterText, on_delivery: copy.dueOnDeliveryText, at_pickup: copy.dueAtPickupText, at_service: copy.dueAtServiceText }[restDue];
  return { label, amount: balanceDue - amountDue };
}

/** The amount the posted form showed the buyer. */
export function readShownAmount(form: FormData): { amount: number; currency: string } | null {
  const amount = Number(form.get("amount"));
  const currency = form.get("currency");
  return amount > 0 && Number.isFinite(amount) && typeof currency === "string" && /^[A-Z]{3}$/.test(currency) ? { amount, currency } : null;
}

/** Starts a hosted payment of the amount the buyer was shown: the provider's page, or why there is none. */
export async function startHostedPayment(request: Request, input: { orderId: string; proof: string; gateway: string; payment: CustomerPaymentRecovery; shown: { amount: number; currency: string } }): Promise<{ href: string } | { refused: PayNotice }> {
  try {
    const response = await apiFetch(`/payment/${input.gateway}/session`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...buyerIpHeaders(request) },
      body: JSON.stringify({
        orderId: input.orderId,
        receiptToken: input.proof,
        shown: input.shown,
        paymentType: input.payment.paymentType ?? undefined,
        ...(input.payment.paymentType === "deposit" ? { depositAmount: input.payment.amountDue } : {}),
        replaceExistingAttempt: input.payment.paymentType !== "balance",
      }),
      cache: "no-store",
    }, { retries: 0, timeout: PAYMENT_SESSION_PROXY_TIMEOUT_MS, auth: false });
    const body = await response.json() as { data?: { gatewayUrl?: unknown }; error?: unknown };
    if (getPaymentSessionApiErrorCode(body) === PAYMENT_AMOUNT_CHANGED) return { refused: "amount_changed" };
    const href = response.status === 200 && typeof body.data?.gatewayUrl === "string" ? normalizeHostedCheckoutUrl(body.data.gatewayUrl) : null;
    return href ? { href } : { refused: "start_failed" };
  } catch (error) {
    console.error("[pay] payment start failed:", error instanceof Error ? error.name : "unknown");
    return { refused: "start_failed" };
  }
}

/** Asks the provider for the payment the buyer just made (best effort: its webhook lands it too). */
export async function askProvider(input: { orderId: string; proof: string; gateway: string }): Promise<void> {
  await apiFetch(`/payment/${input.gateway}/reconcile`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ orderId: input.orderId, receiptToken: input.proof }),
    cache: "no-store",
  }, { retries: 0, timeout: VIEW_TIMEOUT_MS, auth: false }).catch(() => undefined);
}

/** Ends an unpaid online checkout with this browser's own receipt; false when it cannot end now, or the store could not say. */
export async function startCheckoutOver(request: Request, input: { orderId: string; receiptToken: string }): Promise<boolean> {
  try {
    const response = await apiFetch("/orders/start-over", {
      method: "POST",
      headers: { "Content-Type": "application/json", ...buyerIpHeaders(request) },
      body: JSON.stringify(input),
      cache: "no-store",
    }, { retries: 0, timeout: VIEW_TIMEOUT_MS, auth: true });
    if (!response.ok) return false;
    const { data } = await response.json() as { data?: { ended?: unknown } };
    return data?.ended === true;
  } catch (error) {
    console.error("[pay] starting over failed:", error instanceof Error ? error.name : "unknown");
    return false;
  }
}

export interface PayReturn {
  /** The method the buyer comes back from. */
  gateway: string | null;
  failed: boolean;
  /** What that payment was for: it tells a landed deposit from one still on its way. */
  paymentType: string | null;
  check: number;
  /** The card form was refused: the order asks for another amount than the page showed. */
  changed: boolean;
}

export function readPayReturn(params: URLSearchParams): PayReturn {
  const gateway = params.get("payment");
  const check = Number(params.get("check"));
  return {
    gateway: gateway && /^[a-z0-9][a-z0-9_.:-]{0,79}$/i.test(gateway) ? gateway : null,
    failed: params.get("result") === "failed" || params.get("result") === "cancelled",
    paymentType: params.get("paymentType"),
    check: Number.isInteger(check) && check > 0 ? check : 0,
    changed: params.get("changed") === "1",
  };
}

export type PayPageState =
  | { kind: "message"; message: PayMessage }
  | { kind: "form"; notice: PayNotice | null };

const REFUSAL_MESSAGE: Record<PaymentRefusal, PayMessage> = {
  not_payable: "closed",
  payment_held: "held",
  no_online_method: "no_online_method",
  checkout_expired: "checkout_expired",
  payment_attempts_exhausted: "attempts",
  payment_window_ended: "closed",
  payment_in_progress: "busy",
  order_busy: "busy",
  method_unavailable: "method_unavailable",
  method_not_accepted: "method_not_accepted",
};

/** What the page says, from the order as the store has it now; the return's own words are only a hint. */
export function payPageState(view: PayView, back: PayReturn): PayPageState {
  if (view.link !== "active") return { kind: "message", message: view.link === "ended" ? "closed" : view.link };
  const { order, payment } = view;
  if (order.balanceDue <= 0 && order.paid > 0) return { kind: "message", message: "paid" };
  // A card is authorized: nothing to wait for on this page, and nothing more to pay.
  if (payment.refusal === "payment_held") return { kind: "message", message: "held" };
  // A buyer back from paying: the payment lands within seconds of it, so no second one is offered meanwhile.
  const landed = back.paymentType === "deposit" ? order.paid > 0 : order.balanceDue <= 0;
  const waiting = back.gateway !== null && !back.failed && !landed;
  if (waiting && back.check < PAY_CHECKS) return { kind: "message", message: "checking" };
  if (!payment.eligible) return { kind: "message", message: payment.refusal ? REFUSAL_MESSAGE[payment.refusal] : "closed" };
  return { kind: "form", notice: back.changed ? "amount_changed" : back.failed ? "failed" : waiting ? "unconfirmed" : back.gateway ? "received" : null };
}
