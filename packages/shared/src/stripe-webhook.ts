// The one Stripe version (API, webhook endpoint, card form), and what a webhook
// endpoint must send for Scalius to apply payments, refunds and disputes. One
// list: the Stripe adapter handles exactly these events, and the dashboard's
// setup help names them. Browser-safe.

/** The events the adapter applies; any other is acknowledged and ignored. */
export const STRIPE_WEBHOOK_EVENTS = [
  "payment_intent.succeeded",
  "payment_intent.processing",
  "payment_intent.payment_failed",
  "payment_intent.canceled",
  "charge.refunded",
  // A refund that fails after Stripe reported it (the buyer's bank returned
  // it, up to 30 days later), or waits on the buyer's bank details again:
  // the store checks it with Stripe and gives the money back to the order.
  "refund.failed",
  "refund.updated",
  // Disputes (chargebacks): each carries the whole dispute, so any of them
  // brings the order up to date; all five keep the order's money and the
  // evidence deadline current.
  "charge.dispute.created",
  "charge.dispute.updated",
  "charge.dispute.funds_withdrawn",
  "charge.dispute.funds_reinstated",
  "charge.dispute.closed",
] as const;
export type StripeWebhookEvent = (typeof STRIPE_WEBHOOK_EVENTS)[number];

/**
 * Stripe's own "add a webhook destination" page with every event above already
 * ticked. It takes no version, payload style or address: the merchant enters those.
 */
export const STRIPE_WEBHOOK_CREATE_URL =
  `https://dashboard.stripe.com/workbench/webhooks/create?events=${encodeURIComponent(STRIPE_WEBHOOK_EVENTS.join(","))}`;

/**
 * The Stripe API version every request carries and the version to choose for
 * the webhook endpoint. A new `stripe` package whose types describe another
 * one fails the adapter's typecheck: change it here, after reading the
 * version's changelog.
 */
export const STRIPE_API_VERSION = "2026-12-16.endive";

/** The card form's script, of the same release as the API version, as Stripe asks (docs.stripe.com/sdks/stripejs-versioning). */
export const STRIPE_JS_URL = `https://js.stripe.com/${STRIPE_API_VERSION.split(".")[1]}/stripe.js`;

/**
 * The adapter reads each event's whole object (`data.object`), so the
 * endpoint must send Snapshot payloads; Thin events carry only a reference.
 */
export const STRIPE_WEBHOOK_PAYLOAD_STYLE = "Snapshot";
