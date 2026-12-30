// Stripe as the adapter meets it, in memory behind `fetch`: customers, kept
// cards, PaymentIntents, refunds, an answer lost on its way, and signed
// webhooks. No network, no account.
//
// Idempotency keys as docs.stripe.com/error-low-level and /api/idempotent_requests
// say: a key answers its first result (a 500 too) and is forgotten after a day;
// sent with other values it is an `idempotency_error`; while its first request
// still runs it is a 409 `idempotency_key_in_use`, and that answer is not kept.
//
// The cards are Stripe's published test cards (docs.stripe.com/testing), named
// by their last four digits: 4242 pays, 0341 is kept and then declined, 3184
// asks for its owner every time. 6789 is its test bank account: a debit stays
// `processing` for days (docs.stripe.com/payments/paymentintents/lifecycle).
import Stripe from "stripe";

export const STRIPE_TEST_SETTINGS = { secretKey: "sk_test_fake", publishableKey: "pk_test_fake", webhookSecret: "whsec_test_fake", enabled: true };
export type StripeTestCard = "4242" | "0341" | "3184" | "6789";

interface Intent extends Record<string, unknown> {
  id: string;
  status: string;
  amount: number;
  amount_received: number;
  currency: string;
  customer: string | null;
  payment_method: string | null;
  setup_future_usage: string | null;
  latest_charge: string | null;
  last_payment_error: Record<string, unknown> | null;
  metadata: Record<string, string>;
}

const KEY_LIFETIME_MS = 24 * 60 * 60 * 1000;
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "request-id": "req_fake" } });
const missing = (what: string, id: string) => json({ error: { type: "invalid_request_error", code: "resource_missing", message: `No such ${what}: '${id}'` } }, 404);

/** Unique across every Stripe in memory, as real ids are. */
let serial = 0;

export function createFakeStripe() {
  const customers = new Map<string, { id: string; object: "customer"; metadata: Record<string, string> }>();
  const cards = new Map<string, { id: string; object: "payment_method"; type: "card"; customer: string | null; card: Record<string, unknown> }>();
  const intents = new Map<string, Intent>();
  const refunds: Array<{ id: string; object: "refund"; status: "succeeded"; amount: number; currency: string; charge: string; payment_intent: string; metadata: Record<string, string> }> = [];
  /** `answer` is absent while the key's first request still runs. */
  const keys = new Map<string, { at: number; request: string; answer?: { body: string; status: number } }>();
  let running: (() => Promise<void>) | null = null;
  const calls: string[] = [];
  let now = Date.now();
  let fault: "lost_answer" | "lost_request" | "server_error" | "still_running" | null = null;
  let down = false;
  const id = (prefix: string) => `${prefix}_${(serial += 1).toString().padStart(4, "0")}`;

  const declineBody = (intent: Intent) => json({ error: { ...intent.last_payment_error, payment_intent: intent } }, 402);

  function pay(intent: Intent, last4: string, present: boolean) {
    if (last4 === "6789") {
      intent.status = "processing";
      return;
    }
    if (last4 === "0341") {
      intent.last_payment_error = { type: "card_error", code: "card_declined", decline_code: "insufficient_funds", message: "Your card has insufficient funds." };
    } else if (last4 === "3184" && !present) {
      intent.last_payment_error = { type: "card_error", code: "authentication_required", decline_code: "authentication_required", message: "Your card was declined. This transaction requires authentication." };
    } else {
      intent.last_payment_error = null;
      intent.status = "succeeded";
      intent.amount_received = intent.amount;
      intent.latest_charge = id("ch");
      return;
    }
    intent.status = "requires_payment_method";
  }

  function run(method: string, path: string, form: URLSearchParams): Response {
    const metadata = Object.fromEntries([...form].flatMap(([key, value]) => {
      const name = /^metadata\[(.+)\]$/.exec(key)?.[1];
      return name ? [[name, value]] : [];
    }));
    if (method === "POST" && path === "/v1/customers") {
      const customer = { id: id("cus"), object: "customer" as const, metadata };
      customers.set(customer.id, customer);
      return json(customer);
    }
    if (method === "GET" && path === "/v1/payment_intents") {
      const customer = form.get("customer")!;
      if (!customers.has(customer)) return missing("customer", customer);
      return json({ object: "list", has_more: false, data: [...intents.values()].filter((intent) => intent.customer === customer).reverse() });
    }
    if (method === "POST" && path === "/v1/payment_intents") {
      const customer = form.get("customer");
      const card = form.get("payment_method");
      if (customer && !customers.has(customer)) return missing("customer", customer);
      if (card && !cards.has(card)) return missing("payment_method", card);
      // As a Stripe test account answers it (tried Dec 30 2026): a card taken off its Customer is refused with no code.
      if (card && cards.get(card)!.customer !== customer) {
        return json({ error: { type: "invalid_request_error", message: "The provided PaymentMethod was previously used with a PaymentIntent or SetupIntent without Customer attachment, shared with a connected account without Customer attachment, or was detached from a Customer. It may not be used again. To use a PaymentMethod multiple times, you must attach it to a Customer first." } }, 400);
      }
      const intentId = id("pi");
      const intent: Intent = {
        id: intentId, object: "payment_intent", status: "requires_payment_method", amount: Number(form.get("amount")), amount_received: 0,
        currency: form.get("currency")!, customer, payment_method: card, setup_future_usage: form.get("setup_future_usage"),
        latest_charge: null, last_payment_error: null, client_secret: `${intentId}_secret`, metadata,
      };
      intents.set(intentId, intent);
      if (form.get("confirm") !== "true") return json(intent);
      pay(intent, String(cards.get(card!)!.card.last4), false);
      return intent.status === "requires_payment_method" ? declineBody(intent) : json(intent);
    }
    if (path === "/v1/refunds") {
      const charge = form.get("charge");
      const paid = [...intents.values()].find((each) => each.id === form.get("payment_intent") || (charge !== null && each.latest_charge === charge));
      if (!paid?.latest_charge) return missing("charge", charge ?? String(form.get("payment_intent")));
      const given = refunds.filter((each) => each.payment_intent === paid.id);
      if (method === "GET") return json({ object: "list", has_more: false, data: given.reverse() });
      const left = paid.amount_received - given.reduce((sum, each) => sum + each.amount, 0);
      const amount = Number(form.get("amount") ?? left);
      if (amount > left) {
        const dollars = (minor: number) => `$${(minor / 100).toFixed(2)}`;
        return json({ error: left > 0
          ? { type: "invalid_request_error", param: "amount", message: `Refund amount (${dollars(amount)}) is greater than unrefunded amount on charge (${dollars(left)})` }
          : { type: "invalid_request_error", code: "charge_already_refunded", message: `Charge ${paid.latest_charge} has already been refunded.` } }, 400);
      }
      const refund = { id: id("re"), object: "refund" as const, status: "succeeded" as const, amount, currency: paid.currency, charge: paid.latest_charge, payment_intent: paid.id, metadata };
      refunds.push(refund);
      return json(refund);
    }
    const intent = intents.get(/^\/v1\/payment_intents\/([^/]+)/.exec(path)?.[1] ?? "");
    if (path.startsWith("/v1/payment_intents/")) {
      if (!intent) return missing("payment_intent", path);
      if (path.endsWith("/cancel")) {
        if (intent.status === "succeeded") return json({ error: { type: "invalid_request_error", code: "payment_intent_unexpected_state", message: "It succeeded." } }, 400);
        intent.status = "canceled";
      }
      return json(form.has("expand[0]") && intent.payment_method ? { ...intent, payment_method: cards.get(intent.payment_method) } : intent);
    }
    const cardId = /^\/v1\/payment_methods\/([^/]+)/.exec(path)?.[1];
    const card = cards.get(cardId ?? "");
    if (!card) return missing("payment_method", cardId ?? path);
    if (path.endsWith("/detach")) {
      if (!card.customer) return json({ error: { type: "invalid_request_error", message: "The payment method you provided is not attached to a customer so detachment is impossible." } }, 400);
      card.customer = null;
    }
    return json(card);
  }

  async function fetch(input: string | URL | Request, init?: RequestInit): Promise<Response> {
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.hostname !== "api.stripe.com") throw new Error(`Unexpected call to ${url.hostname}`);
    const method = init?.method ?? "GET";
    const key = new Headers(init?.headers).get("idempotency-key");
    calls.push(`${method} ${url.pathname.replace(/\/(cus|pi|pm)_\d+/, "/:id")}`);
    if (down) throw new TypeError("fetch failed");
    if (fault === "lost_request") { fault = null; throw new TypeError("fetch failed"); }
    const body = String(init?.body ?? "");
    const request = `${url.pathname} ${body}`;
    const known = method === "POST" && key ? keys.get(key) : undefined;
    if (known && now - known.at < KEY_LIFETIME_MS) {
      if (known.request !== request) return json({ error: { type: "idempotency_error", message: "Keys for idempotent requests can only be used with the same parameters they were first used with." } }, 400);
      if (!known.answer) return json({ error: { type: "invalid_request_error", code: "idempotency_key_in_use", message: "There is currently another in-progress request using this Idempotent Key." } }, 409);
      return new Response(known.answer.body, { status: known.answer.status, headers: { "content-type": "application/json", "idempotent-replayed": "true" } });
    }
    const runNow = () => run(method, url.pathname, method === "GET" ? url.searchParams : new URLSearchParams(body));
    if (fault === "still_running" && key) {
      // Our side gave up waiting; Stripe has not.
      fault = null;
      const entry: { at: number; request: string; answer?: { body: string; status: number } } = { at: now, request };
      keys.set(key, entry);
      running = async () => { const response = runNow(); entry.answer = { body: await response.text(), status: response.status }; };
      throw new TypeError("fetch failed");
    }
    let response = runNow();
    if (fault === "server_error") response = json({ error: { type: "api_error", message: "Something went wrong." } }, 500);
    const answer = { body: await response.text(), status: response.status };
    if (method === "POST" && key) keys.set(key, { at: now, request, answer });
    const lost = fault === "lost_answer";
    fault = null;
    if (lost) throw new TypeError("fetch failed");
    return new Response(answer.body, { status: answer.status, headers: { "content-type": "application/json", "request-id": "req_fake" } });
  }

  return {
    fetch,
    calls,
    customers,
    cards,
    intents,
    refunds,
    /** What happens to the next request: it never arrives, it runs and its answer is lost, Stripe answers 500 after running it, or Stripe still runs it when we stop waiting (`finishRunning`). */
    failNext(next: NonNullable<typeof fault>) { fault = next; },
    setDown(value: boolean) { down = value; },
    async finishRunning() { await running?.(); running = null; },
    /** A bank debit clears after days. */
    clears(intentId: string) {
      const intent = intents.get(intentId)!;
      Object.assign(intent, { status: "succeeded", amount_received: intent.amount, latest_charge: id("ch") });
    },
    /** Lets time pass at Stripe: it forgets idempotency keys after a day. */
    pass(ms: number) { now += ms; },
    /** The buyer enters a card on the store's page and confirms (3-D Secure included). */
    buyerPays(intentId: string, last4: StripeTestCard): Intent {
      const intent = intents.get(intentId)!;
      const card = { id: id("pm"), object: "payment_method" as const, type: "card" as const, customer: intent.setup_future_usage ? intent.customer : null, card: { brand: "visa", last4, exp_month: 12, exp_year: 2034 } };
      cards.set(card.id, card);
      intent.payment_method = card.id;
      intent.status = "succeeded";
      intent.amount_received = intent.amount;
      intent.latest_charge = id("ch");
      return intent;
    },
    /** A signed webhook of the payment as it is now. */
    async webhook(type: "payment_intent.succeeded" | "payment_intent.payment_failed", intentId: string) {
      const rawBody = JSON.stringify({ id: id("evt"), object: "event", type, created: 1, data: { object: intents.get(intentId) } });
      return {
        method: "POST", query: {}, rawBody,
        headers: { "stripe-signature": await Stripe.webhooks.generateTestHeaderStringAsync({ payload: rawBody, secret: STRIPE_TEST_SETTINGS.webhookSecret }) },
      };
    },
  };
}
