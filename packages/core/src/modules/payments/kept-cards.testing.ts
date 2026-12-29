// Cards the built-in Stripe gateway keeps, charged later without the buyer:
// the same cases on SQLite and on PostgreSQL (kept-cards.d1.test.ts,
// kept-cards.postgres-native.test.ts), against Stripe in memory.
import { expect, it, vi } from "vitest";
import type { Database } from "@scalius/database/client";
import { createFakeStripe, STRIPE_TEST_SETTINGS, type StripeTestCard } from "./gateways/stripe-fake.testing";
import { stripeGateway } from "./gateways/stripe";
import { BUILT_IN_PAYMENT_PROVIDERS } from "./gateways/registry";
import type { PaymentEvent } from "./gateways/port";
import { refundLatePayment } from "./late-payment";
import { processPaymentConfirmed, processPaymentFailed } from "./process-payment";
import { chargeSavedPaymentMethod, reconcilePaymentCommand, type ApplyProviderPaymentEvent } from "./saved-method-charges";
import { COMMAND_EXPIRY_SECONDS } from "./command-attempts";
import { removeCustomerPaymentMethod } from "./saved-payment-methods";
import { stripeDocument } from "../settings";

const APP = { kind: "app", pluginId: "acme.subs" } as const;
const OPTION = JSON.stringify([{ key: "_purchase_option", type: "text", label: "Purchase option", value: "acme.subs.monthly", displayValue: "Every month", priceMinor: 0 }]);
const ENCRYPTION_KEY = Buffer.from("kept-cards-test-key-32-bytes-abc").toString("base64");
const DAY_MS = 24 * 60 * 60 * 1000;

export interface KeptCardsStore {
  db: Database;
  exec(sql: string): Promise<void>;
  rows(sql: string): Promise<Array<Record<string, unknown>>>;
}

export function keptCardsCases(open: () => KeptCardsStore) {
  let serial = 0;

  /** One buyer whose first order kept a card, and an invoice for the next month. */
  async function subscribed(last4: StripeTestCard, firstOrder: "open" | "cancelled" = "open") {
    const { db, exec, rows } = open();
    const stripe = createFakeStripe();
    vi.stubGlobal("fetch", stripe.fetch);
    await stripeDocument.write(db, STRIPE_TEST_SETTINGS, { encryptionKey: ENCRYPTION_KEY });
    const deps = { providers: BUILT_IN_PAYMENT_PROVIDERS, encryptionKey: ENCRYPTION_KEY };
    const call = { settings: STRIPE_TEST_SETTINGS, signal: AbortSignal.timeout(20_000) };
    const n = `${last4}_${(serial += 1)}`;
    const [first, renewal] = [`first_${n}`, `next_${n}`];
    const order = (id: string, method: string) => `INSERT INTO orders (id, order_number, customer_id, account_owner_customer_id, customer_name, customer_phone, requires_shipping, currency_code, currency_decimal_places,
      subtotal_amount_minor, total_amount_minor, status, payment_method, payment_status, paid_amount_minor, balance_due_minor, version)
      VALUES ('${id}', ${9000 + serial * 2 + (id === first ? 0 : 1)}, 'cust_1', 'cust_1', 'Rahima', '+8801712345678', 0, 'USD', 2, 2500, 2500, 'pending', '${method}', 'unpaid', 0, 2500, 1);`;
    await exec(`${order(first, "stripe")} ${order(renewal, "net_terms")}
      INSERT INTO order_items (id, order_id, product_id, quantity, product_name, unit_price_minor, line_subtotal_minor, discount_amount_minor, taxable_amount_minor, tax_amount_minor, properties)
      VALUES ('item_${n}', '${first}', 'p_coffee', 1, 'Coffee club', 2500, 2500, 0, 0, 0, '${OPTION}');`);

    const apply = async (event: PaymentEvent) => {
      if (event.kind === "failed") {
        const { failureCode, failureMessage } = event.details ?? {};
        return processPaymentFailed(db, {
          orderId: event.orderId, provider: "stripe", providerRef: event.providerRef, correlationId: event.correlationId,
          failure: failureCode ? { code: String(failureCode), reason: String(failureMessage) } : null,
        });
      }
      return processPaymentConfirmed(db, {
        orderId: event.orderId, provider: "stripe", amountMinor: event.amountMinor!, currency: event.currency!, paymentType: event.paymentType,
        providerRef: event.providerRef, secondaryRef: event.secondaryRef, correlationId: event.correlationId, savedPaymentMethod: event.savedPaymentMethod ?? null,
      });
    };
    const applyEvent: ApplyProviderPaymentEvent = async ({ event }) => {
      const result = await apply(event);
      return "success" in result && !result.success ? "retrying" : "processed";
    };
    const hears = async (type: "payment_intent.succeeded" | "payment_intent.payment_failed", intentId: string) => {
      const heard = await stripeGateway.verifyWebhook(await stripe.webhook(type, intentId), call);
      if (heard.status !== "event") throw new Error(`Stripe webhook ${heard.status}`);
      return apply(heard.event);
    };

    const session = await stripeGateway.createSession({
      attemptKey: `payment_session:stripe:${n}`, correlationId: `c_${n}`, orderId: first, paymentType: "full", amountMinor: 2500, currency: "USD",
      wireAmount: { minor: 2500, decimal: "25.00" }, buyer: { name: "Rahima", email: "rahima@example.test" },
      urls: { success: "https://shop.test/s", fail: "https://shop.test/f", cancel: "https://shop.test/c", webhook: "https://shop.test/w" },
      requestTimeoutMs: 10_000, savePaymentMethod: { customerId: "cust_1", usage: "off_session" },
    }, call);
    await exec(`INSERT INTO payment_session_attempts (id, attempt_key, order_id, gateway, payment_type, amount_minor, currency, request_hash, status, provider_session_id)
      VALUES ('psa_${n}', 'payment_session:stripe:${n}', '${first}', 'stripe', 'full', 2500, 'usd', 'h', 'created', '${session.providerRef}')`);
    const paid = stripe.buyerPays(session.providerRef!, last4);
    if (firstOrder === "cancelled") await exec(`UPDATE orders SET status = 'cancelled' WHERE id = '${first}'`);
    expect(await hears("payment_intent.succeeded", paid.id)).toMatchObject({ success: true });
    const [method] = await rows(`SELECT * FROM customer_payment_methods WHERE source_order_id = '${first}'`);

    const charge = (requestKey: string) => chargeSavedPaymentMethod(db, {
      ...deps, orderId: renewal, paymentMethodId: String(method!.id), actor: APP, requestKey, applyEvent,
    });
    const remove = (actor: Parameters<typeof removeCustomerPaymentMethod>[1]["actor"]) => removeCustomerPaymentMethod(db, { ...deps, methodId: String(method!.id), actor });
    /** Every payment Stripe made for the renewal, and what the store recorded of it. */
    const taken = () => [...stripe.intents.values()].filter((intent) => intent.metadata.orderId === renewal);
    const recorded = () => rows(`SELECT status, amount_minor FROM order_payments WHERE order_id = '${renewal}' AND status = 'succeeded'`);
    const money = async () => (await rows(`SELECT payment_method, payment_status, paid_amount_minor, balance_due_minor FROM orders WHERE id = '${renewal}'`))[0];
    /** Lets a repeat ask Stripe again now. */
    const later = () => exec(`UPDATE payment_session_attempts SET claim_expires_at = 1 WHERE order_id = '${renewal}'`);
    /** The scheduled look, three days after the charge was last answered. */
    const sweep = async (days = 3) => {
      await exec(`UPDATE payment_session_attempts SET claim_expires_at = 1, updated_at = unixepoch() - ${Math.round(days * COMMAND_EXPIRY_SECONDS / 3) + 1} WHERE order_id = '${renewal}'`);
      const [open] = await rows(`SELECT id FROM payment_session_attempts WHERE order_id = '${renewal}' AND status IN ('uncertain', 'pending')`);
      return reconcilePaymentCommand(db, { ...deps, applyEvent }, String(open!.id));
    };
    /** The buyer pays the renewal by its link, at Stripe too, before the app repeats its charge. */
    const paysByLink = () => processPaymentConfirmed(db, { orderId: renewal, provider: "stripe", amountMinor: 2500, currency: "USD", paymentType: "full", providerRef: `pi_link_${n}`, secondaryRef: `ch_link_${n}` });
    return { stripe, first, renewal, method: method!, charge, remove, hears, taken, recorded, money, later, sweep, paysByLink, exec };
  }
  const PAID = { payment_method: "stripe", payment_status: "paid", paid_amount_minor: 2500, balance_due_minor: 0 };

  it("keeps the card of the first payment, charges it later, and removes it at Stripe too", async () => {
    const shop = await subscribed("4242");
    expect(shop.method).toMatchObject({ customer_id: "cust_1", provider_id: "stripe", brand: "visa", last4: "4242", expiry_month: 12, expiry_year: 2034, status: "active", owner_plugin_id: "acme.subs" });
    // Stripe holds the store's id of the buyer and nothing else of them.
    expect([...shop.stripe.customers.values()]).toEqual([{ id: expect.any(String), object: "customer", metadata: { customerId: "cust_1" } }]);

    expect(await shop.charge("renewal-0001")).toMatchObject({ outcome: "succeeded", amountMinor: 2500, currency: "USD" });
    expect(await shop.money()).toEqual(PAID);
    expect(await shop.charge("renewal-0001")).toMatchObject({ outcome: "succeeded", replayed: true });
    expect(shop.taken()).toHaveLength(1);

    expect(await shop.remove({ kind: "customer", customerId: "cust_1" })).toMatchObject({ status: "removed" });
    expect([...shop.stripe.cards.values()]).toEqual([expect.objectContaining({ customer: null })]);
    await expect(shop.charge("renewal-0002")).rejects.toThrow();
  });

  it("removes a card its owner's Stripe already let go, and keeps it while Stripe cannot be asked", async () => {
    const shop = await subscribed("4242");
    shop.stripe.setDown(true);
    await expect(shop.remove({ kind: "staff" })).rejects.toMatchObject({ status: 503 });
    shop.stripe.setDown(false);
    for (const card of shop.stripe.cards.values()) card.customer = null;
    expect(await shop.charge("renewal-gone")).toMatchObject({ outcome: "declined", declineCode: "payment_method_removed" });
    expect(await shop.remove({ kind: "staff" })).toMatchObject({ status: "removed" });
  });

  it("ends a refund Stripe plainly refuses, in Stripe's own words, and leaves only a lost answer unknown", async () => {
    const shop = await subscribed("4242");
    await shop.charge("renewal-back");
    const [paid] = shop.taken();
    const secondaryRef = String(paid!.latest_charge);
    const refund = (amountMinor: number, reference: string) => stripeGateway.refund!({
      attemptKey: reference, idempotencyKey: reference, reference, providerRef: paid!.id, secondaryRef, orderId: shop.renewal, amountMinor, currency: "USD",
      wireAmount: { minor: amountMinor, decimal: (amountMinor / 100).toFixed(2) }, reason: "requested_by_customer", metadata: { refundReference: reference },
    } as unknown as Parameters<NonNullable<typeof stripeGateway.refund>>[0], { settings: STRIPE_TEST_SETTINGS, signal: AbortSignal.timeout(20_000) });
    // $10 went back in Stripe's own dashboard, which the store has not heard yet.
    await refund(1000, "made-at-stripe");

    await expect(refund(2500, "too-much")).rejects.toMatchObject({
      category: "declined", uncertain: false, message: "Refund amount ($25.00) is greater than unrefunded amount on charge ($15.00)",
    });
    shop.stripe.failNext("server_error");
    await expect(refund(500, "no-answer")).rejects.toMatchObject({ name: "PaymentProviderError" });
  });

  it("ends as declined with authentication_required when the bank asks for the buyer, whichever way the store hears it", async () => {
    const shop = await subscribed("3184");
    const declined = { outcome: "declined", declineCode: "authentication_required" };
    expect(await shop.charge("renewal-3ds-1")).toMatchObject(declined);
    await shop.hears("payment_intent.payment_failed", shop.taken()[0]!.id);
    expect(await shop.charge("renewal-3ds-1")).toMatchObject({ ...declined, replayed: true });
    expect(await shop.money()).toMatchObject({ payment_status: "unpaid", balance_due_minor: 2500 });

    // The answer is lost and only the webhook says it: the same words, without asking Stripe again.
    shop.stripe.failNext("lost_answer");
    await expect(shop.charge("renewal-3ds-2")).rejects.toMatchObject({ code: "payment_outcome_unknown" });
    await shop.hears("payment_intent.payment_failed", shop.taken()[1]!.id);
    expect(await shop.charge("renewal-3ds-2")).toMatchObject({ ...declined, replayed: true });
    expect(shop.taken()).toHaveLength(2);
    expect(await shop.recorded()).toEqual([]);
  });

  it("tells an ordinary decline by its code", async () => {
    const shop = await subscribed("0341");
    expect(await shop.charge("renewal-poor")).toMatchObject({ outcome: "declined", declineCode: "insufficient_funds" });
  });

  it.each([["the answer was lost", "lost_answer"], ["Stripe answered 500 after charging", "server_error"]] as const)(
    "charges once when %s, even when the same request comes back after Stripe forgot its key", async (_name, fault) => {
      const shop = await subscribed("4242");
      shop.stripe.failNext(fault);
      await expect(shop.charge("renewal-lost")).rejects.toMatchObject({ code: "payment_outcome_unknown" });
      expect(shop.taken()).toHaveLength(1);
      await expect(shop.charge("renewal-other")).rejects.toMatchObject({ code: "payment_not_possible" });

      shop.stripe.pass(2 * DAY_MS);
      await shop.later();
      expect(await shop.charge("renewal-lost")).toMatchObject({ outcome: "succeeded" });
      expect(shop.taken()).toHaveLength(1);
      expect(await shop.recorded()).toHaveLength(1);
      expect(await shop.money()).toEqual(PAID);
    });

  it("charges on the repeat when the first request never reached Stripe", async () => {
    const shop = await subscribed("4242");
    shop.stripe.failNext("lost_request");
    await expect(shop.charge("renewal-unsent")).rejects.toMatchObject({ code: "payment_outcome_unknown" });
    await shop.later();
    expect(await shop.charge("renewal-unsent")).toMatchObject({ outcome: "succeeded" });
    expect(shop.taken()).toHaveLength(1);
  });

  it.each([
    ["the buyer paid by link", async (shop: Awaited<ReturnType<typeof subscribed>>) => { await shop.paysByLink(); }],
    ["staff cancelled the order", async (shop: Awaited<ReturnType<typeof subscribed>>) => { await shop.exec(`UPDATE orders SET status = 'cancelled' WHERE id = '${shop.renewal}'`); }],
    ["the order owes another amount", async (shop: Awaited<ReturnType<typeof subscribed>>) => { await shop.exec(`UPDATE orders SET balance_due_minor = 1500, total_amount_minor = 1500, version = version + 1 WHERE id = '${shop.renewal}'`); }],
  ])("sends nothing on the repeat of a charge Stripe never got when %s meanwhile, and says so", async (_name, meanwhile) => {
    const shop = await subscribed("4242");
    shop.stripe.failNext("lost_request");
    await expect(shop.charge("renewal-owed-no-more")).rejects.toMatchObject({ code: "payment_outcome_unknown" });
    await meanwhile(shop);
    await shop.later();
    const said = { outcome: "declined", declineCode: "charge_not_sent" };
    expect(await shop.charge("renewal-owed-no-more")).toMatchObject(said);
    expect(await shop.charge("renewal-owed-no-more")).toMatchObject({ ...said, replayed: true });
    expect(shop.taken()).toEqual([]);
  });

  it("lets an earlier charge stand on the repeat, whatever the order became", async () => {
    const shop = await subscribed("4242");
    shop.stripe.failNext("lost_answer");
    await expect(shop.charge("renewal-stands")).rejects.toMatchObject({ code: "payment_outcome_unknown" });
    await shop.exec(`UPDATE orders SET status = 'cancelled' WHERE id = '${shop.renewal}'`);
    await shop.later();
    // The money was taken: it is recorded, and goes back as any payment of a closed order does.
    expect(await shop.charge("renewal-stands")).toMatchObject({ outcome: "succeeded" });
    expect(shop.taken()).toHaveLength(1);
    expect(await shop.recorded()).toHaveLength(1);
  });

  it("sends one of two repeats at the same moment, and none beside a payment that lands then", async () => {
    const shop = await subscribed("4242");
    shop.stripe.failNext("lost_request");
    await expect(shop.charge("renewal-twice")).rejects.toMatchObject({ code: "payment_outcome_unknown" });
    await shop.later();
    await Promise.allSettled([shop.charge("renewal-twice"), shop.charge("renewal-twice")]);
    expect(shop.taken()).toHaveLength(1);

    const rival = await subscribed("4242");
    rival.stripe.failNext("lost_request");
    await expect(rival.charge("renewal-rival")).rejects.toMatchObject({ code: "payment_outcome_unknown" });
    await rival.later();
    const [charged] = await Promise.allSettled([rival.charge("renewal-rival"), rival.paysByLink()]);
    // Whichever came first, the order is paid once; a charge sent before the link's payment landed is given back by the kernel.
    expect(await rival.money()).toMatchObject({ payment_status: "paid", balance_due_minor: 0 });
    if (charged.status === "fulfilled" && charged.value.outcome === "declined") expect(rival.taken()).toEqual([]);
  });

  it("stays unknown while Stripe still runs the first request, and then takes its answer", async () => {
    const shop = await subscribed("4242");
    shop.stripe.failNext("still_running");
    await expect(shop.charge("renewal-running")).rejects.toMatchObject({ code: "payment_outcome_unknown" });
    await shop.later();
    await expect(shop.charge("renewal-running")).rejects.toMatchObject({ code: "payment_outcome_unknown" });
    await shop.stripe.finishRunning();
    await shop.later();
    expect(await shop.charge("renewal-running")).toMatchObject({ outcome: "succeeded" });
    expect(shop.taken()).toHaveLength(1);
    expect(await shop.recorded()).toHaveLength(1);
  });

  it("sets money aside to go back that Stripe still took after the repeat closed as not sent", async () => {
    const shop = await subscribed("4242");
    shop.stripe.failNext("still_running");
    await expect(shop.charge("renewal-overtaken")).rejects.toMatchObject({ code: "payment_outcome_unknown" });
    await shop.paysByLink();
    await shop.later();
    // Stripe does not know the running charge yet, and the order owes nothing: nothing more goes out.
    expect(await shop.charge("renewal-overtaken")).toMatchObject({ outcome: "declined", declineCode: "charge_not_sent" });
    await shop.stripe.finishRunning();
    const landed = await shop.hears("payment_intent.succeeded", shop.taken()[0]!.id) as { latePayment?: { paymentId: string } };
    expect(landed).toMatchObject({ success: true, latePayment: { paymentId: expect.any(String) } });
    // As the payment drain sends it back: the order is left paid once.
    expect(await refundLatePayment(open().db, { orderId: shop.renewal, paymentId: landed.latePayment!.paymentId }, { encryptionKey: ENCRYPTION_KEY, providers: BUILT_IN_PAYMENT_PROVIDERS })).toMatchObject({ status: "refunded" });
    expect(shop.taken()).toHaveLength(1);
    expect(shop.stripe.refunds).toEqual([expect.objectContaining({ amount: 2500, payment_intent: shop.taken()[0]!.id })]);
    expect(await shop.money()).toEqual(PAID);
  });

  it("reads a key Stripe knows with other values as unknown, never as declined", async () => {
    const shop = await subscribed("4242");
    const call = { settings: STRIPE_TEST_SETTINGS, signal: AbortSignal.timeout(20_000) };
    const send = (minor: number) => stripeGateway.chargeSavedMethod!({
      attemptKey: `pcharge_other_${shop.renewal}`, correlationId: "c", orderId: shop.renewal, paymentType: "full", amountMinor: minor, currency: "USD",
      wireAmount: { minor, decimal: String(minor / 100) }, methodRef: String(shop.method.provider_method_ref), capture: "automatic", requestTimeoutMs: 10_000,
    }, call);
    expect(await send(2500)).toMatchObject({ status: "event" });
    await expect(send(2000)).rejects.toMatchObject({ uncertain: true });
    expect(shop.taken()).toHaveLength(1);
  });

  it("waits for a payment Stripe is still processing, charges nothing else, and records it once when it clears", async () => {
    const shop = await subscribed("6789");
    expect(await shop.charge("renewal-debit")).toMatchObject({ outcome: "pending" });
    await shop.later();
    expect(await shop.charge("renewal-debit")).toMatchObject({ outcome: "pending" });
    await expect(shop.charge("renewal-beside")).rejects.toMatchObject({ code: "payment_not_possible" });
    shop.stripe.clears(shop.taken()[0]!.id);
    await shop.later();
    expect(await shop.charge("renewal-debit")).toMatchObject({ outcome: "succeeded" });
    expect(shop.taken()).toHaveLength(1);
    expect(await shop.money()).toEqual(PAID);
  });

  it.each(["requires_confirmation", "requires_payment_method"])("reads a payment nobody tried yet (%s) as unknown, never as declined", async (status) => {
    const shop = await subscribed("4242");
    shop.stripe.failNext("lost_answer");
    await expect(shop.charge(`renewal-${status}`)).rejects.toMatchObject({ code: "payment_outcome_unknown" });
    Object.assign(shop.taken()[0]!, { status, last_payment_error: null, amount_received: 0 });
    await shop.later();
    await expect(shop.charge(`renewal-${status}`)).rejects.toMatchObject({ code: "payment_outcome_unknown" });
  });

  it("asks Stripe before it gives a charge up after three days", async () => {
    const paid = await subscribed("4242");
    paid.stripe.failNext("lost_answer");
    await expect(paid.charge("renewal-swept")).rejects.toMatchObject({ code: "payment_outcome_unknown" });
    // Stripe cannot be asked: not given up yet, and the order takes no other charge.
    paid.stripe.setDown(true);
    expect(await paid.sweep()).toBe("open");
    paid.stripe.setDown(false);
    expect(await paid.sweep()).toBe("settled");
    expect(await paid.charge("renewal-swept")).toMatchObject({ outcome: "succeeded", replayed: true });
    expect(await paid.money()).toEqual(PAID);

    const unsent = await subscribed("4242");
    unsent.stripe.failNext("lost_request");
    await expect(unsent.charge("renewal-gone")).rejects.toMatchObject({ code: "payment_outcome_unknown" });
    expect(await unsent.sweep(1)).toBe("open");
    expect(await unsent.sweep()).toBe("expired");
    expect(await unsent.charge("renewal-gone")).toMatchObject({ outcome: "declined", declineCode: "payment_expired" });
    expect(unsent.taken()).toEqual([]);
  });

  it("knows the card a payment kept for an order cancelled meanwhile: its buyer removes it, and no app charges it", async () => {
    const shop = await subscribed("4242", "cancelled");
    expect(shop.method).toMatchObject({ customer_id: "cust_1", last4: "4242", status: "active", owner_plugin_id: null });
    await expect(shop.charge("renewal-of-nothing")).rejects.toMatchObject({ status: 404 });
    expect(await shop.remove({ kind: "customer", customerId: "cust_1" })).toMatchObject({ status: "removed" });
    expect([...shop.stripe.cards.values()]).toEqual([expect.objectContaining({ customer: null })]);
  });

  it("leaves a charge unknown, and takes no other, when a repeat cannot ask Stripe", async () => {
    const shop = await subscribed("4242");
    shop.stripe.failNext("lost_answer");
    await expect(shop.charge("renewal-key")).rejects.toMatchObject({ code: "payment_outcome_unknown" });
    shop.stripe.setDown(true);
    await shop.later();
    await expect(shop.charge("renewal-key")).rejects.toMatchObject({ code: "payment_outcome_unknown" });
    shop.stripe.setDown(false);
    await expect(shop.charge("renewal-second")).rejects.toMatchObject({ code: "payment_not_possible" });
    expect(shop.taken()).toHaveLength(1);
  });

  it("credits one payment when the webhook settles a lost answer, and comes again", async () => {
    const shop = await subscribed("4242");
    shop.stripe.failNext("lost_answer");
    await expect(shop.charge("renewal-hook")).rejects.toMatchObject({ code: "payment_outcome_unknown" });
    const id = shop.taken()[0]!.id;
    expect(await shop.hears("payment_intent.succeeded", id)).toMatchObject({ success: true });
    expect(await shop.hears("payment_intent.succeeded", id)).toMatchObject({ success: true });
    expect(await shop.charge("renewal-hook")).toMatchObject({ outcome: "succeeded", replayed: true });
    expect(shop.taken()).toHaveLength(1);
    expect(await shop.recorded()).toHaveLength(1);
    expect(await shop.money()).toEqual(PAID);
  });

  it("charges once when the same request is sent twice at the same moment, beside the webhook", async () => {
    const shop = await subscribed("4242");
    const answers = await Promise.allSettled([shop.charge("renewal-race"), shop.charge("renewal-race"), shop.charge("renewal-rival")]);
    expect(shop.taken()).toHaveLength(1);
    await Promise.allSettled([1, 2].map(() => shop.hears("payment_intent.succeeded", shop.taken()[0]!.id)));
    expect(answers.some((answer) => answer.status === "fulfilled")).toBe(true);
    expect(await shop.recorded()).toHaveLength(1);
    expect(await shop.money()).toEqual(PAID);
  });
}
