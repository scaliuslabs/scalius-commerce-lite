// Stripe adapter: card flow (PaymentIntents confirmed in the browser),
// signed webhooks, charge refunds. Stripe SDK v17+ uses fetch natively.

import Stripe from "stripe";
import { ValidationError } from "@scalius/core/errors";
import { getStripeCredentialEnvironment } from "@scalius/shared/payment-gateway-environment";
import type { ProviderAmountCodecs } from "@scalius/shared/plugins/providers";
import { decodeProviderAmount } from "@scalius/shared/plugins/providers/amount";
import { ProviderError } from "@scalius/shared/plugins/providers/kinds";
import { STRIPE_API_VERSION as PINNED_STRIPE_API_VERSION } from "@scalius/shared/stripe-webhook";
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
import type { PaymentDispute, PaymentDisputeStatus } from "@scalius/shared/plugins/providers";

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

/**
 * The Stripe API version every request carries (`@scalius/shared/stripe-webhook`,
 * where the dashboard's webhook setup help reads it too). The package's types
 * describe its own latest version (`2026-09-30.endive` in stripe 23); this is
 * the version the payment flows were built and tested on.
 */
const STRIPE_API_VERSION = PINNED_STRIPE_API_VERSION as Stripe.LatestApiVersion;

function stripeClient(secretKey: string): Stripe {
  // The client holds credentials and transport state: keep it per request.
  // Its transport is the runtime's fetch, as in the Worker, everywhere.
  return new Stripe(secretKey, { apiVersion: STRIPE_API_VERSION, httpClient: Stripe.createFetchHttpClient() });
}

function providerError(error: unknown, fallback: string): PaymentProviderError {
  if (isProviderTimeoutError(error)) {
    return new PaymentProviderError("Stripe did not respond before the payment timeout. Please try again.", { timedOut: true });
  }
  return new PaymentProviderError(error instanceof Stripe.errors.StripeError ? error.message : fallback);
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
        reason: `${name}: ${safeProviderText(error.message.split(key).join("…")) ?? "Stripe does not know this key."}` };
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

function confirmedEvent(intent: Stripe.PaymentIntent, eventType: string, eventId: string): PaymentEvent | null {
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
  };
}

/** The payment events applied (`STRIPE_WEBHOOK_EVENTS`, the list setup help names, with the dispute events above); any other is ignored. */
function toEvent(event: Stripe.Event): PaymentEvent | null {
  switch (event.type) {
    case "payment_intent.succeeded":
      return confirmedEvent(event.data.object, event.type, event.id);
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
      return {
        kind: event.type === "payment_intent.canceled" ? "cancelled" : "failed",
        eventType: event.type,
        eventId: event.id,
        orderId: intent.metadata.orderId,
        providerRef: intent.id,
        details: {
          failureCode: intent.last_payment_error?.code ?? null,
          failureMessage: intent.last_payment_error?.message ?? null,
        },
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
 * Stripe's dispute states as the platform's. An inquiry (`warning_*`) is
 * answered like a dispute; one that closed without becoming a chargeback,
 * or a dispute Stripe prevented, leaves the merchant the money: `won`. Money
 * moves only by the withdrawal and reinstatement Stripe reports.
 */
const STRIPE_DISPUTE_STATUS: Readonly<Record<string, PaymentDisputeStatus>> = {
  needs_response: "needs_response",
  warning_needs_response: "needs_response",
  under_review: "under_review",
  warning_under_review: "under_review",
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
  // Its dispute webhooks (`charge.dispute.*`) report every dispute.
  capabilities: ["disputes"],

  loadSettings: getStripeSettings,
  readiness: getStripeCheckoutReadiness,
  canVerify: (settings) => Boolean(settings.secretKey && settings.webhookSecret),
  environment: (settings) => getStripeCredentialEnvironment(settings),
  publicConfig: (settings) => ({
    publishableKey: settings.publishableKey.trim(),
    testMode: getStripeCredentialEnvironment(settings) === "test",
  }),

  async createSession(input, { settings }) {
    try {
      const intent = await stripeClient(settings.secretKey).paymentIntents.create({
        amount: input.wireAmount.minor,
        currency: input.currency.toLowerCase(),
        capture_method: "automatic",
        metadata: { orderId: input.orderId, paymentType: input.paymentType },
      }, {
        idempotencyKey: input.attemptKey,
        timeout: input.requestTimeoutMs,
        maxNetworkRetries: 0,
      });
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
    const normalized = toEvent(event);
    return normalized
      ? { status: "event", event: normalized }
      : { status: "ignored", reason: `Unhandled Stripe event ${event.type}` };
  },

  async queryPayment(input, { settings }) {
    let intent: Stripe.PaymentIntent;
    try {
      intent = await stripeClient(settings.secretKey).paymentIntents.retrieve(
        input.providerRef,
        {},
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
      event: confirmedEvent(intent, "payment_intent.succeeded", `buyer-reconcile:${intent.id}`) ?? undefined,
    };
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
      throw providerError(error, "Failed to create refund");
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
