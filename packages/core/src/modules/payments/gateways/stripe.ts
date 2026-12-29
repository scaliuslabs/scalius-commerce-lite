// Stripe adapter: card flow (PaymentIntents confirmed in the browser),
// signed webhooks, charge refunds. Stripe SDK v17+ uses fetch natively.

import Stripe from "stripe";
import { ValidationError } from "@scalius/core/errors";
import { getStripeCredentialEnvironment } from "@scalius/shared/payment-gateway-environment";
import type { ProviderAmountCodecs } from "@scalius/shared/plugins/providers";
import { decodeProviderAmount } from "@scalius/shared/plugins/providers/amount";
import { ProviderError } from "@scalius/shared/plugins/providers/kinds";
import { STRIPE_API_VERSION } from "@scalius/shared/stripe-webhook";
import {
  getStripeCheckoutReadiness,
  getStripeSettings,
  type StripeSettings,
} from "../gateway-settings";
import {
  PaymentProviderError,
  isProviderTimeoutError,
  type GatewayAmountLimits,
  type GatewayProviderRefund,
  type GatewayRefundProbe,
  type PaymentEvent,
  type PaymentGateway,
  type PaymentType,
} from "./port";
import { PROVIDER_TIMEOUT_MS } from "../../../integrations/provider-fetch";
import { safeProviderText } from "../../../integrations/provider-text";
import type { ServiceCheck } from "../../../integrations/service-check";
import type { PaymentCharge, PaymentChargeInput, PaymentDispute, PaymentFindCharge, PaymentFindChargeInput, PaymentDisputeStatus, SavedPaymentMethod } from "@scalius/shared/plugins/providers";

/**
 * Stripe's wire forms where they differ from ISO 4217 (Stripe's currency
 * special cases): ISK and UGX are sent as two-decimal values, the
 * three-decimal currencies only in multiples of ten, MGA without decimals.
 */
const STRIPE_AMOUNT_CODECS: ProviderAmountCodecs = {
  ISK: { wireExponent: 2 },
  UGX: { wireExponent: 2 },
  BHD: { minorIncrement: 10 },
  JOD: { minorIncrement: 10 },
  KWD: { minorIncrement: 10 },
  OMR: { minorIncrement: 10 },
  TND: { minorIncrement: 10 },
  MGA: { wireExponent: 0 },
};

/**
 * Stripe's published minimum charge per currency (ISO minor units), from
 * https://docs.stripe.com/currencies#minimum-and-maximum-charge-amounts.
 * Another currency's minimum is the equivalent of 0.50 USD in the account's
 * settlement currency, which Scalius cannot know before the call, so none is
 * claimed for it.
 */
const STRIPE_MINIMUM_CHARGE_MINOR: Readonly<Record<string, number>> = {
  USD: 50, AED: 200, AUD: 50, BGN: 100, BRL: 50, CAD: 50, CHF: 50, CZK: 1_500, DKK: 250, EUR: 50,
  GBP: 30, HKD: 400, HUF: 17_500, INR: 50, JPY: 50, MXN: 1_000, MYR: 200, NOK: 300, NZD: 50, PLN: 200,
  RON: 200, SEK: 300, SGD: 50, THB: 1_000,
};
/** Stripe takes amounts of at most eight digits in the currency's smallest unit. */
const STRIPE_MAXIMUM_CHARGE_MINOR = 99_999_999;

function stripeAmountLimits(currency: string): GatewayAmountLimits | null {
  const minMinor = STRIPE_MINIMUM_CHARGE_MINOR[currency];
  return minMinor === undefined ? null : { currency, minMinor, maxMinor: STRIPE_MAXIMUM_CHARGE_MINOR };
}

/**
 * A Stripe amount back in ISO minor units. NaN when it is not a value the
 * codec could have sent: the kernel refuses it (never a wrong amount).
 */
function isoMinor(wireMinor: number, currency: string): number {
  return decodeProviderAmount(wireMinor, currency, STRIPE_AMOUNT_CODECS) ?? Number.NaN;
}

function stripeClient(secretKey: string): Stripe {
  // The client holds credentials and transport state: keep it per request.
  // Its transport is the runtime's fetch, as in the Worker, everywhere.
  return new Stripe(secretKey, { apiVersion: STRIPE_API_VERSION, httpClient: Stripe.createFetchHttpClient() });
}

/** Stripe's own sentence: its library puts the request's id before it ("[req_…] Your card was declined."). */
const stripeWords = (message: string | null | undefined) => message?.replace(/^\[req_\w+\]\s*/, "");

function providerError(error: unknown, fallback: string): PaymentProviderError {
  if (isProviderTimeoutError(error)) {
    return new PaymentProviderError("Stripe did not respond before the payment timeout. Please try again.", { timedOut: true });
  }
  return new PaymentProviderError((error instanceof Stripe.errors.StripeError && stripeWords(error.message)) || fallback);
}

/** Stripe read the request and refused it, so nothing happened. A 409 is no answer: the first request under its key still runs. */
const refusedByStripe = (error: unknown): error is InstanceType<typeof Stripe.errors.StripeInvalidRequestError> =>
  error instanceof Stripe.errors.StripeInvalidRequestError && error.statusCode !== 409 && error.code !== "idempotency_key_in_use";

/** A refusal that came before anything ran (the store's key, too many requests); null for any other error. */
function notStarted(error: unknown): ProviderError | null {
  const { errors } = Stripe;
  if (error instanceof errors.StripeAuthenticationError || error instanceof errors.StripePermissionError) {
    return new ProviderError("misconfigured", "Stripe refused the store's key.", { code: "stripe_key_refused" });
  }
  return error instanceof errors.StripeRateLimitError ? new ProviderError("retryable", "Stripe is busy.", { code: "stripe_rate_limited" }) : null;
}

export interface StripeKeyCheck {
  success: boolean;
  /** Which of Stripe's two worlds the keys belong to; null while that is unclear. */
  mode: "test" | "live" | null;
  message: string;
}

/** One read with one key: whether Stripe knows it. A key it knows without the right to this read is known. */
async function askStripe(name: string, key: string, read: (stripe: Stripe) => Promise<unknown>): Promise<ServiceCheck> {
  try {
    await read(stripeClient(key));
  } catch (error) {
    const { errors } = Stripe;
    if (error instanceof errors.StripeAuthenticationError) {
      return { ok: false, // Stripe quotes the key it refused.
        reason: `${name}: ${safeProviderText(stripeWords(error.message), [key]) ?? "Stripe does not know this key."}` };
    }
    if (!(error instanceof errors.StripePermissionError || error instanceof errors.StripeInvalidRequestError)) {
      return { ok: false, reason: "", timedOut: true };
    }
  }
  return { ok: true, reason: "" };
}

/**
 * Whether Stripe takes payments with these keys, by two reads that change and
 * charge nothing: the balance with the secret key, and a payment that does not
 * exist with the publishable one (the read a card form makes). Stripe has no
 * read for a webhook secret, so that one is only known by its form.
 */
export async function askStripeAboutKeys(settings: Pick<StripeSettings, "secretKey" | "publishableKey" | "webhookSecret">): Promise<ServiceCheck> {
  if (!settings.webhookSecret.startsWith("whsec_")) {
    return { ok: false, reason: "Webhook secret: it starts with whsec_ (Stripe > Developers > Webhooks > your endpoint > Signing secret)." };
  }
  const once = { timeout: PROVIDER_TIMEOUT_MS, maxNetworkRetries: 0 };
  const [secret, publishable] = await Promise.all([
    askStripe("Secret key", settings.secretKey, (stripe) => stripe.balance.retrieve({}, once)),
    askStripe("Publishable key", settings.publishableKey, (stripe) => stripe.paymentIntents.retrieve("pi_check", { client_secret: "pi_check_secret_check" }, once)),
  ]);
  return secret.ok ? publishable : secret;
}

/** What the saved keys are worth, for "check the Stripe keys": Stripe's answer in the merchant's words. */
export async function checkStripeKeys(settings: Partial<StripeSettings> | null): Promise<StripeKeyCheck> {
  const readiness = getStripeCheckoutReadiness(settings);
  const environment = getStripeCredentialEnvironment(settings);
  const mode = environment === "test" || environment === "live" ? environment : null;
  if (!settings?.secretKey || !readiness.configured) {
    return { success: false, mode, message: readiness.blockedReason ?? "Save the Stripe keys first." };
  }
  const check = await askStripeAboutKeys(settings as StripeSettings);
  if (!check.ok) {
    return {
      success: false,
      mode,
      message: check.timedOut
        ? "Stripe did not answer, so the keys are not checked. Try again in a minute."
        : `Stripe does not accept these keys. ${check.reason} Copy them again from Stripe > Developers.`,
    };
  }
  return {
    success: true,
    mode,
    message: mode === "test"
      ? "Stripe accepted the keys, in test mode: no real money moves. Place an order with a Stripe test card to try checkout, then save the live keys."
      : "Stripe accepted the keys, in live mode: checkout charges real cards.",
  };
}

function paymentTypeOf(metadata: Record<string, string> | null | undefined): PaymentType | undefined {
  const value = metadata?.paymentType;
  return value === "full" || value === "deposit" || value === "balance" ? value : undefined;
}

function idOf(value: string | { id?: string } | null | undefined): string | undefined {
  return typeof value === "string" ? value : value?.id ?? undefined;
}

/** What is left of a call's time: two requests to Stripe share one deadline. */
function timeLeft(startedAt: number, budgetMs: number) {
  return { timeout: Math.max(1, budgetMs - (Date.now() - startedAt)), maxNetworkRetries: 0 };
}

// ── Kept cards ──────────────────────────────────────────────────────────────

/** How long reading a kept card's brand and last four digits may hold up the payment that kept it. */
const KEPT_CARD_READ_TIMEOUT_MS = 5_000;

/** Declines Stripe asks a store to report only as declined: the word itself would warn a thief. */
const DISCREET_DECLINES = new Set(["fraudulent", "lost_card", "merchant_blacklist", "stolen_card"]);

/**
 * A kept card's reference: the Stripe Customer it hangs on and its
 * PaymentMethod, because Stripe charges the two only together. Worth nothing
 * without the store's secret key.
 */
function readCardRef(ref: string): { customer: string; method: string } | null {
  const [customer, method, ...rest] = ref.split("/");
  return customer?.startsWith("cus_") && method && rest.length === 0 ? { customer, method } : null;
}

/**
 * The card a payment kept, when its session asked for that. The payment names
 * it; what buyers see of it (brand, last four digits, expiry) is read from
 * Stripe. A read that fails keeps the card without them, so the money never waits.
 */
async function keptCardOf(intent: Stripe.PaymentIntent, stripe: Stripe): Promise<SavedPaymentMethod | undefined> {
  const customer = idOf(intent.customer);
  const method = idOf(intent.payment_method);
  if (intent.setup_future_usage !== "off_session" || !customer || !method) return undefined;
  const ref = `${customer}/${method}`;
  let kept: Stripe.PaymentMethod;
  try {
    kept = typeof intent.payment_method === "object" && intent.payment_method !== null
      ? intent.payment_method
      : await stripe.paymentMethods.retrieve(method, {}, { timeout: KEPT_CARD_READ_TIMEOUT_MS, maxNetworkRetries: 0 });
  } catch {
    return { ref };
  }
  const card = kept.card;
  if (!card) return { ref };
  return {
    ref,
    ...(/^[a-z0-9_-]{1,40}$/.test(card.brand) && card.brand !== "unknown" ? { brand: card.brand } : {}),
    ...(/^\d{4}$/.test(card.last4) ? { last4: card.last4 } : {}),
    expiryMonth: card.exp_month,
    expiryYear: card.exp_year,
  };
}

type StripeDecline = { code?: string | null; decline_code?: string | null; message?: string | null };

/** Why Stripe declined, as the port says it; `authentication_required` whichever way Stripe words it. */
function declineOf(error: StripeDecline | null | undefined): { reason: string; code: string } {
  if (error?.code === "authentication_required" || error?.decline_code === "authentication_required") {
    return { code: "authentication_required", reason: "The buyer's bank asks them to confirm this payment themselves." };
  }
  const code = error?.decline_code ?? error?.code ?? "card_declined";
  if (DISCREET_DECLINES.has(code) || !/^[a-z][a-z0-9_.-]{0,63}$/.test(code)) return { code: "card_declined", reason: "The card was declined." };
  return { code, reason: safeProviderText(stripeWords(error?.message))?.slice(0, 300) || "The card was declined." };
}

/** What an off-session PaymentIntent became. Nobody holds its secret, so one that waits for the buyer never completes. */
function chargeOutcome(intent: Stripe.PaymentIntent): PaymentCharge {
  switch (intent.status) {
    case "succeeded": {
      const event = confirmedEvent(intent, "payment_intent.succeeded", `charge:${intent.id}`);
      if (event) return { status: "event", event };
      throw new ProviderError("retryable", "Stripe answered with a payment of no order.", { uncertain: true, code: "stripe_invalid_response" });
    }
    case "processing":
    case "requires_capture":
      return { status: "pending", providerRef: intent.id };
    case "requires_action":
      return { status: "declined", ...declineOf({ code: "authentication_required" }) };
    case "canceled":
      return { status: "declined", ...declineOf(intent.last_payment_error) };
    default:
      // A failed try leaves its error here. Without one nobody has tried it yet, so nothing is decided.
      if (intent.last_payment_error) return { status: "declined", ...declineOf(intent.last_payment_error) };
      throw new ProviderError("retryable", "Stripe has not tried this payment yet.", { uncertain: true, code: "stripe_undecided" });
  }
}

const CARD_REMOVED: PaymentCharge = { status: "declined", code: "payment_method_removed", reason: "Stripe no longer keeps this card." };

/** Why no payment came of an off-session charge: declined, not sent, or not known (`uncertain`). */
async function chargeRefusal(error: unknown, stripe: Stripe, method: string): Promise<PaymentCharge> {
  if (error instanceof ProviderError) throw error;
  if (error instanceof Stripe.errors.StripeCardError) return { status: "declined", ...declineOf(error) };
  const refusal = notStarted(error);
  if (refusal) throw refusal;
  if (refusedByStripe(error)) {
    // Stripe refuses a card it let go in words alone, with no code: the card itself says it.
    return await cardIsKept(stripe, method).catch(() => true) ? { status: "declined", ...declineOf(error) } : CARD_REMOVED;
  }
  // No answer, a fault at Stripe, or the first request under this key still running: it may have charged.
  throw new ProviderError("retryable", "Stripe did not answer.", { uncertain: true, code: "stripe_no_answer" });
}

/**
 * What became of the request sent under this key, if Stripe got it. Stripe
 * forgets an idempotency key after 24 hours and repeats a fault it answered
 * under one, so the payments themselves are read: the list is complete at
 * once, unlike Stripe's search, and newest first, so the 100 latest of one
 * card's Customer hold every charge of the last days.
 */
async function findKeptCardCharge(input: PaymentFindChargeInput, settings: StripeSettings): Promise<PaymentFindCharge> {
  const card = readCardRef(input.methodRef);
  if (!card) return { status: "not_found" };
  let intents: Stripe.PaymentIntent[];
  try {
    ({ data: intents } = await stripeClient(settings.secretKey).paymentIntents.list({ customer: card.customer, limit: 100 }, timeLeft(Date.now(), input.requestTimeoutMs)));
  } catch {
    throw new ProviderError("retryable", "Stripe did not say whether it took this payment.", { uncertain: true, code: "stripe_no_answer" });
  }
  const earlier = intents.find((intent) => intent.metadata?.attemptKey === input.attemptKey);
  return earlier ? chargeOutcome(earlier) : { status: "not_found" };
}

async function chargeKeptCard(input: PaymentChargeInput, settings: StripeSettings): Promise<PaymentCharge> {
  const card = readCardRef(input.methodRef);
  if (!card) return CARD_REMOVED;
  const stripe = stripeClient(settings.secretKey);
  try {
    return chargeOutcome(await stripe.paymentIntents.create({
      amount: input.wireAmount.minor,
      currency: input.currency.toLowerCase(),
      customer: card.customer,
      payment_method: card.method,
      // No page to come back to: the buyer is not here.
      automatic_payment_methods: { enabled: true, allow_redirects: "never" },
      confirm: true,
      off_session: true,
      metadata: { orderId: input.orderId, paymentType: input.paymentType, correlationId: input.correlationId, attemptKey: input.attemptKey },
    }, { idempotencyKey: input.attemptKey, ...timeLeft(Date.now(), input.requestTimeoutMs) }));
  } catch (error) {
    return chargeRefusal(error, stripe, card.method);
  }
}

/** Whether Stripe still has the card on its Customer. */
async function cardIsKept(stripe: Stripe, method: string): Promise<boolean> {
  try {
    return Boolean((await stripe.paymentMethods.retrieve(method, {}, { timeout: PROVIDER_TIMEOUT_MS, maxNetworkRetries: 0 })).customer);
  } catch (error) {
    if (error instanceof Stripe.errors.StripeInvalidRequestError && error.code === "resource_missing") return false;
    throw error;
  }
}

/** The merchant reference of an off-session charge: it settles a charge whose answer was lost. */
function correlationOf(intent: Stripe.PaymentIntent): { correlationId?: string } {
  const correlationId = intent.metadata?.correlationId;
  return correlationId ? { correlationId } : {};
}

function confirmedEvent(intent: Stripe.PaymentIntent, eventType: string, eventId: string, savedPaymentMethod?: SavedPaymentMethod): PaymentEvent | null {
  const orderId = intent.metadata?.orderId;
  if (!orderId) return null;
  return {
    kind: "confirmed",
    eventType,
    eventId,
    orderId,
    providerRef: intent.id,
    secondaryRef: idOf(intent.latest_charge),
    amountMinor: isoMinor(intent.amount_received, intent.currency),
    currency: intent.currency.toUpperCase(),
    paymentType: paymentTypeOf(intent.metadata),
    ...correlationOf(intent),
    ...(savedPaymentMethod ? { savedPaymentMethod } : {}),
  };
}

/** The payment events applied (`STRIPE_WEBHOOK_EVENTS`, the list setup help names, with the dispute events above); any other is ignored. */
async function toEvent(event: Stripe.Event, secretKey: string): Promise<PaymentEvent | null> {
  switch (event.type) {
    case "payment_intent.succeeded":
      return confirmedEvent(event.data.object, event.type, event.id, await keptCardOf(event.data.object, stripeClient(secretKey)));
    case "payment_intent.processing": {
      // A delayed method (a bank debit) is being completed: the order waits for it.
      const intent = event.data.object;
      if (!intent.metadata?.orderId) return null;
      return { kind: "processing", eventType: event.type, eventId: event.id, orderId: intent.metadata.orderId, providerRef: intent.id };
    }
    case "payment_intent.payment_failed":
    case "payment_intent.canceled": {
      const intent = event.data.object;
      if (!intent.metadata?.orderId) return null;
      const decline = intent.last_payment_error ? declineOf(intent.last_payment_error) : null;
      return {
        kind: event.type === "payment_intent.canceled" ? "cancelled" : "failed",
        eventType: event.type,
        eventId: event.id,
        orderId: intent.metadata.orderId,
        providerRef: intent.id,
        ...correlationOf(intent),
        details: { failureCode: decline?.code ?? null, failureMessage: decline?.reason ?? null },
      };
    }
    case "charge.refunded": {
      const charge = event.data.object;
      const paymentIntentId = idOf(charge.payment_intent);
      if (!charge.metadata?.orderId || !paymentIntentId) return null;
      return {
        kind: "refund_observed",
        eventType: event.type,
        eventId: event.id,
        orderId: charge.metadata.orderId,
        providerRef: paymentIntentId,
        secondaryRef: charge.id,
        details: { amountRefunded: isoMinor(charge.amount_refunded, charge.currency), currency: charge.currency.toUpperCase() },
      };
    }
    default:
      return null;
  }
}

/**
 * Stripe's dispute states as the platform's. An inquiry (`warning_*`) and an
 * appeal (`appeal_*`, where the merchant turned appeals on) are answered like
 * a dispute; an inquiry that closed without becoming a chargeback,
 * or a dispute Stripe prevented, leaves the merchant the money: `won`. Money
 * moves only by the withdrawal and reinstatement Stripe reports.
 */
const STRIPE_DISPUTE_STATUS: Readonly<Record<string, PaymentDisputeStatus>> = {
  needs_response: "needs_response",
  warning_needs_response: "needs_response",
  under_review: "under_review",
  warning_under_review: "under_review",
  appeal_needs_response: "needs_response",
  appeal_under_review: "under_review",
  won: "won",
  warning_closed: "won",
  prevented: "won",
  lost: "lost",
};

/** How long the order lookup of a dispute webhook may take. */
const DISPUTE_LOOKUP_TIMEOUT_MS = 10_000;

function balanceTransactionsOf(dispute: Stripe.Dispute): Stripe.BalanceTransaction[] {
  return (dispute.balance_transactions ?? []).filter((entry): entry is Stripe.BalanceTransaction => typeof entry === "object" && entry !== null);
}

/** The dispute's facts from the whole dispute Stripe sends with every `charge.dispute.*` event. */
function disputeOf(dispute: Stripe.Dispute, eventType: string): PaymentDispute | null {
  const status = STRIPE_DISPUTE_STATUS[dispute.status];
  if (!status) return null;
  const transactions = balanceTransactionsOf(dispute);
  const withdrawal = transactions.find((entry) => entry.amount < 0);
  const dueBy = dispute.evidence_details?.due_by;
  return {
    ref: dispute.id,
    status,
    amountMinor: isoMinor(dispute.amount, dispute.currency),
    currency: dispute.currency.toUpperCase(),
    fundsWithdrawn: eventType === "charge.dispute.funds_withdrawn" || withdrawal !== undefined,
    fundsReinstated: eventType === "charge.dispute.funds_reinstated" || transactions.some((entry) => entry.amount > 0),
    ...(dispute.reason ? { reason: dispute.reason.slice(0, 300) } : {}),
    ...(typeof dueBy === "number" && dueBy > 0 ? { evidenceDueAt: new Date(dueBy * 1000).toISOString() } : {}),
    // Stripe's dispute fee, in the account's settlement currency: information only.
    ...(withdrawal && withdrawal.fee > 0
      ? { fee: { amountMinor: isoMinor(withdrawal.fee, withdrawal.currency), currency: withdrawal.currency.toUpperCase() } }
      : {}),
    dashboardUrl: `https://dashboard.stripe.com/${dispute.livemode ? "" : "test/"}disputes/${encodeURIComponent(dispute.id)}`,
  };
}

/** The order a PaymentIntent was created for; "retry" when Stripe did not answer. */
async function orderOfIntent(paymentIntentId: string, secretKey: string): Promise<string | null | "retry"> {
  let intent: Stripe.PaymentIntent;
  try {
    intent = await stripeClient(secretKey).paymentIntents.retrieve(paymentIntentId, {}, {
      timeout: DISPUTE_LOOKUP_TIMEOUT_MS,
      maxNetworkRetries: 0,
    });
  } catch {
    return "retry";
  }
  return intent.id === paymentIntentId ? intent.metadata?.orderId ?? null : null;
}

/**
 * A `charge.dispute.*` event as the kernel's dispute event. Stripe's dispute
 * names its PaymentIntent but not the order, so the intent is read for the
 * order it was created for (a failed read asks Stripe to send it again).
 */
async function disputeEvent(event: Stripe.Event, secretKey: string): Promise<PaymentEvent | "retry" | null> {
  const dispute = event.data.object as Stripe.Dispute;
  const paymentIntentId = idOf(dispute.payment_intent);
  const facts = disputeOf(dispute, event.type);
  if (!paymentIntentId || !facts) return null;
  const orderId = await orderOfIntent(paymentIntentId, secretKey);
  if (orderId === "retry") return "retry";
  if (!orderId) return null;
  return {
    kind: "dispute",
    eventType: event.type,
    eventId: event.id,
    orderId,
    providerRef: paymentIntentId,
    ...(idOf(dispute.charge) ? { secondaryRef: idOf(dispute.charge) } : {}),
    dispute: facts,
  };
}

/** A refund Stripe no longer reports completed or on its way: failed, cancelled, or back to the buyer's bank details. */
const TURNED_BACK_REFUND_STATUSES = new Set(["failed", "canceled", "requires_action"]);

/**
 * A `refund.failed` or `refund.updated` event as the kernel's
 * `refund_observed`: the store asks Stripe for the charge's refunds and
 * settles its own from the answer. Only a refund that turned back is
 * passed on; the refund names its intent, which is read for the order.
 */
async function refundChangeEvent(event: Stripe.Event, secretKey: string): Promise<PaymentEvent | "retry" | null> {
  const refund = event.data.object as Stripe.Refund;
  const paymentIntentId = idOf(refund.payment_intent);
  const chargeId = idOf(refund.charge);
  if (!paymentIntentId || !chargeId || !TURNED_BACK_REFUND_STATUSES.has(refund.status ?? "")) return null;
  const orderId = await orderOfIntent(paymentIntentId, secretKey);
  if (orderId === "retry") return "retry";
  if (!orderId) return null;
  return {
    kind: "refund_observed",
    eventType: event.type,
    eventId: event.id,
    orderId,
    providerRef: paymentIntentId,
    secondaryRef: chargeId,
    details: { refundId: refund.id, refundStatus: refund.status ?? null, failureReason: refund.failure_reason ?? null },
  };
}

const REFUND_CHANGE_EVENT_TYPES = new Set<string>(["refund.failed", "refund.updated"]);

const DISPUTE_EVENT_TYPES = new Set<string>([
  "charge.dispute.created",
  "charge.dispute.updated",
  "charge.dispute.funds_withdrawn",
  "charge.dispute.funds_reinstated",
  "charge.dispute.closed",
]);

/** The port's most refunds per list (`providerRefundsSchema`). */
const STRIPE_LISTED_REFUNDS_MAX = 100;
/**
 * Pages of a charge's refunds one list reads (100 each, 500 refunds): five
 * Stripe requests, read once per event, beside the intent lookup and a status
 * check per refund turned back, well inside small capacity's 50 subrequests
 * per invocation. A charge with more refunds than that is very rare.
 */
const STRIPE_REFUND_LIST_PAGES = 5;

function refundOf(refund: Stripe.Refund): GatewayProviderRefund {
  return {
    id: refund.id,
    succeeded: refund.status === "succeeded",
    amountMinor: isoMinor(refund.amount, refund.currency),
    currency: refund.currency.toUpperCase(),
    sourceRef: idOf(refund.charge) ?? null,
    status: refund.status,
  };
}

function refundMatchesAttempt(refund: Stripe.Refund, input: { reference: string; idempotencyKey: string }): boolean {
  const metadata = refund.metadata ?? {};
  return metadata.refundReference === input.reference ||
    metadata.providerIdempotencyKey === input.idempotencyKey ||
    metadata.idempotencyKey === input.idempotencyKey;
}

export const stripeGateway: PaymentGateway<StripeSettings> = {
  id: "stripe",
  label: "Stripe",
  checkoutName: "Card Payment",
  flow: "card",
  chargeCurrencies: "any",
  amountLimitsFor: stripeAmountLimits,
  amountCodecs: STRIPE_AMOUNT_CODECS,
  supportsRefund: true,
  // It keeps cards for charges without the buyer, and its dispute webhooks (`charge.dispute.*`) report every dispute.
  capabilities: ["vault", "disputes"],

  loadSettings: getStripeSettings,
  readiness: getStripeCheckoutReadiness,
  canVerify: (settings) => Boolean(settings.secretKey && settings.webhookSecret),
  environment: (settings) => getStripeCredentialEnvironment(settings),
  publicConfig: (settings) => ({
    publishableKey: settings.publishableKey.trim(),
    testMode: getStripeCredentialEnvironment(settings) === "test",
  }),

  async createSession(input, { settings }) {
    const startedAt = Date.now();
    const stripe = stripeClient(settings.secretKey);
    try {
      // Stripe keeps a card only on a Customer. It gets the store's customer id
      // and no name or address: nothing of the buyer is left there to erase.
      const customer = input.savePaymentMethod
        ? await stripe.customers.create(
          { metadata: { customerId: input.savePaymentMethod.customerId } },
          { idempotencyKey: `customer:${input.attemptKey}`, ...timeLeft(startedAt, input.requestTimeoutMs) },
        )
        : null;
      const intent = await stripe.paymentIntents.create({
        amount: input.wireAmount.minor,
        currency: input.currency.toLowerCase(),
        capture_method: "automatic",
        ...(customer ? { customer: customer.id, setup_future_usage: "off_session" as const } : {}),
        metadata: { orderId: input.orderId, paymentType: input.paymentType },
      }, { idempotencyKey: input.attemptKey, ...timeLeft(startedAt, input.requestTimeoutMs) });
      return {
        providerRef: intent.id,
        clientSecret: intent.client_secret ?? undefined,
        publishableKey: settings.publishableKey,
      };
    } catch (error) {
      throw providerError(error, "Failed to create payment intent");
    }
  },

  async verifyWebhook(request, { settings }) {
    let event: Stripe.Event;
    try {
      event = await stripeClient(settings.secretKey).webhooks.constructEventAsync(
        request.rawBody,
        request.headers["stripe-signature"] ?? "",
        settings.webhookSecret,
      );
    } catch {
      return { status: "invalid", reason: "Invalid signature" };
    }
    if (DISPUTE_EVENT_TYPES.has(event.type)) {
      const dispute = await disputeEvent(event, settings.secretKey);
      if (dispute === "retry") return { status: "retry", reason: "Stripe did not answer which order the disputed payment belongs to" };
      return dispute
        ? { status: "event", event: dispute }
        : { status: "ignored", reason: `Stripe ${event.type} names no payment of a Scalius order` };
    }
    if (REFUND_CHANGE_EVENT_TYPES.has(event.type)) {
      const change = await refundChangeEvent(event, settings.secretKey);
      if (change === "retry") return { status: "retry", reason: "Stripe did not answer which order the refunded payment belongs to" };
      return change
        ? { status: "event", event: change }
        : { status: "ignored", reason: `Stripe ${event.type} names no refund that turned back on a Scalius order` };
    }
    const normalized = await toEvent(event, settings.secretKey);
    return normalized
      ? { status: "event", event: normalized }
      : { status: "ignored", reason: `Unhandled Stripe event ${event.type}` };
  },

  async queryPayment(input, { settings }) {
    const stripe = stripeClient(settings.secretKey);
    let intent: Stripe.PaymentIntent;
    try {
      intent = await stripe.paymentIntents.retrieve(
        input.providerRef,
        { expand: ["payment_method"] },
        { timeout: input.requestTimeoutMs },
      );
    } catch (error) {
      throw providerError(error, "Failed to retrieve Stripe payment intent");
    }
    if (intent.id !== input.providerRef || intent.metadata?.orderId !== input.orderId) {
      throw new ValidationError("Stripe payment verification did not match this order.");
    }
    if (intent.status !== "succeeded") return { providerStatus: intent.status };
    return {
      providerStatus: intent.status,
      event: confirmedEvent(intent, "payment_intent.succeeded", `buyer-reconcile:${intent.id}`, await keptCardOf(intent, stripe)) ?? undefined,
    };
  },

  chargeSavedMethod: (input, { settings }) => chargeKeptCard(input, settings),
  findCharge: (input, { settings }) => findKeptCardCharge(input, settings),

  async deleteSavedMethod({ ref, idempotencyKey }, { settings }) {
    const card = readCardRef(ref);
    if (!card) return { status: "not_found" };
    const stripe = stripeClient(settings.secretKey);
    try {
      await stripe.paymentMethods.detach(card.method, {}, { idempotencyKey, timeout: PROVIDER_TIMEOUT_MS, maxNetworkRetries: 0 });
      return { status: "deleted" };
    } catch {
      // Refused, or an old refusal repeated under its key: what Stripe has now decides.
      const kept = await cardIsKept(stripe, card.method).catch(() => true);
      if (!kept) return { status: "not_found" };
      throw new ProviderError("retryable", "Stripe did not confirm removing the card.", { code: "stripe_detach_failed" });
    }
  },

  async cancelSession(input, { settings, signal }) {
    const stripe = stripeClient(settings.secretKey);
    /** What the intent's own status says about it, once a cancel was refused or answered. */
    const outcomeOf = (intent: Stripe.PaymentIntent) => {
      if (intent.metadata?.orderId !== input.orderId) throw new ValidationError("Stripe payment intent does not belong to this order.");
      if (intent.status === "canceled") return { status: "cancelled" as const };
      if (intent.status === "succeeded" || intent.status === "requires_capture") return { status: "paid" as const };
      if (intent.status === "processing") return { status: "not_cancellable" as const, reason: "Stripe is completing a payment on it" };
      return null;
    };
    try {
      const cancelled = await stripe.paymentIntents.cancel(input.providerRef, {}, {
        idempotencyKey: input.idempotencyKey,
        timeout: input.requestTimeoutMs,
        maxNetworkRetries: 0,
      });
      return outcomeOf(cancelled) ?? { status: "cancelled" };
    } catch (error) {
      if (signal.aborted || !(error instanceof Stripe.errors.StripeInvalidRequestError)) throw providerError(error, "Failed to cancel payment intent");
      // Refused: the intent is in a state that cannot be cancelled. Its own status says which.
      try {
        const intent = await stripe.paymentIntents.retrieve(input.providerRef, {}, { timeout: input.requestTimeoutMs });
        const outcome = outcomeOf(intent);
        if (outcome) return outcome;
      } catch (lookupError) {
        throw providerError(lookupError, "Failed to retrieve Stripe payment intent");
      }
      throw providerError(error, "Failed to cancel payment intent");
    }
  },

  async refund(input, { settings }) {
    if (!input.secondaryRef) throw new ValidationError("No Stripe charge ID found on payment record");
    const reason = input.reason === "duplicate" || input.reason === "fraudulent"
      ? input.reason
      : "requested_by_customer";
    let refund: Stripe.Refund;
    try {
      refund = await stripeClient(settings.secretKey).refunds.create({
        charge: input.secondaryRef,
        amount: input.wireAmount.minor,
        reason,
        metadata: input.metadata,
      }, { idempotencyKey: input.idempotencyKey });
    } catch (error) {
      // Its plain no (more than is left of the charge, a disputed one) ends the refund: only a lost answer is unknown.
      throw notStarted(error) ?? (refusedByStripe(error)
        ? new ProviderError("declined", safeProviderText(stripeWords(error.message)) ?? "Stripe refused the refund.", { code: "stripe_refund_refused" })
        : providerError(error, "Failed to create refund"));
    }
    // Only `succeeded` is done. `pending` (it waits on the balance, up to 45 days)
    // and `requires_action` (it waits on the buyer's bank details) may still fail.
    if (refund.status === "failed" || refund.status === "canceled") {
      throw new ProviderError("declined", `Stripe did not make the refund (${refund.failure_reason ?? refund.status}).`, { code: "stripe_refund_failed" });
    }
    return {
      refundId: refund.id,
      outcome: refund.status === "succeeded" ? "accepted" : "processing",
      providerStatus: refund.status ?? "unknown",
    };
  },

  async refundStatus(input, { settings }): Promise<GatewayRefundProbe> {
    const stripe = stripeClient(settings.secretKey);
    let refund: Stripe.Refund | undefined;
    try {
      if (input.providerRefundId) {
        refund = await stripe.refunds.retrieve(input.providerRefundId);
      } else if (input.sourceRef) {
        const listed = await stripe.refunds.list({ charge: input.sourceRef, limit: 20 });
        refund = listed.data.find((candidate) =>
          refundMatchesAttempt(candidate, input) &&
          candidate.currency.toUpperCase() === input.currency &&
          isoMinor(candidate.amount, candidate.currency) === input.amountMinor
        );
      }
    } catch (error) {
      return { outcome: "unknown", error: error instanceof Error ? error.message : "Stripe refund probe failed" };
    }

    if (!refund) {
      return { outcome: "unknown", error: "No Stripe refund matched this attempt. Manual review required before retrying.", manualReview: true };
    }
    const payload = { id: refund.id, status: refund.status, amount: refund.amount, currency: refund.currency, charge: idOf(refund.charge) ?? null };
    if (input.sourceRef && payload.charge !== input.sourceRef) {
      return { outcome: "unknown", providerRefundId: refund.id, providerStatus: refund.status ?? "unknown", error: "Stripe refund source charge does not match the local refund attempt.", manualReview: true };
    }
    if (refund.currency.toUpperCase() !== input.currency) {
      return { outcome: "unknown", error: "Stripe refund currency does not match the immutable order currency.", manualReview: true };
    }
    if (isoMinor(refund.amount, refund.currency) !== input.amountMinor) {
      return { outcome: "unknown", providerRefundId: refund.id, providerStatus: refund.status ?? "unknown", error: "Stripe refund amount does not match the immutable local refund attempt.", responsePayload: payload, manualReview: true };
    }
    if (refund.status === "succeeded") {
      return { outcome: "accepted", providerRefundId: refund.id, providerStatus: refund.status, responsePayload: payload };
    }
    if (refund.status === "failed" || refund.status === "canceled") {
      return { outcome: "rejected", providerRefundId: refund.id, providerStatus: refund.status, responsePayload: payload };
    }
    const pending = refund.status === "pending" || refund.status === "requires_action";
    return { outcome: pending ? "processing" : "unknown", providerRefundId: refund.id, providerStatus: refund.status ?? "unknown", responsePayload: payload };
  },

  // The charge's refunds, newest first, at most STRIPE_REFUND_LIST_PAGES
  // pages, those not completed first: the port answers at most 100. A refund
  // past the last page read is not listed, and nothing acts on an unlisted one.
  async listRefunds({ sourceRef }, { settings }) {
    const stripe = stripeClient(settings.secretKey);
    const listed: Stripe.Refund[] = [];
    let startingAfter: string | undefined;
    for (let page = 0; page < STRIPE_REFUND_LIST_PAGES; page += 1) {
      const result = await stripe.refunds.list({ charge: sourceRef, limit: 100, ...(startingAfter ? { starting_after: startingAfter } : {}) });
      listed.push(...result.data);
      if (!result.has_more || result.data.length === 0) break;
      startingAfter = result.data.at(-1)!.id;
    }
    const refunds = listed.map(refundOf);
    return [...refunds.filter((refund) => !refund.succeeded), ...refunds.filter((refund) => refund.succeeded)].slice(0, STRIPE_LISTED_REFUNDS_MAX);
  },
};
