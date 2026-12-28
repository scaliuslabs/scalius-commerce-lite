// What happens to a limited discount code when an online checkout is never paid, through the real order
// routes, the stale-checkout sweep and the staff cancel, on D1, Turso and PostgreSQL
// (unpaid-code.d1.test.ts, unpaid-code.postgres-native.test.ts).
import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { sql } from "drizzle-orm";
import type { Database } from "@scalius/database/client";
import { promotionUsageDriftSql } from "@scalius/database/derived-projections";
import { archiveStaleIncompleteOrders, readEndedCheckout, startCheckoutOver, updateOrderStatus } from "@scalius/core/modules/orders";
import { processPaymentConfirmed, processPaymentFailed } from "@scalius/core/modules/payments";
import { activatePromotion, createPromotionDraft, getPromotionOrderUsage } from "@scalius/core/modules/promotions";
import { checkoutDocument, currencyDocument, paymentMethodsDocument, stripeDocument } from "@scalius/core/modules/settings";
import { storefrontBrowser, storefrontCheckoutApp } from "../../testing/storefront-checkout";

const CREDENTIAL_KEY = btoa("u".repeat(32));
const LIMITER = { limit: async () => ({ success: true }) };
/** The hold of an unpaid checkout, and an order long past every hold. */
const HOLD_SECONDS = 60 * 60;
const LONG_AGO_SECONDS = 4 * 60 * 60;

/** Everything of the store's environment but its database. */
export const UNPAID_CODE_ENV = {
  RL_STANDARD: LIMITER, RL_STRICT: LIMITER, CREDENTIAL_ENCRYPTION_KEY: CREDENTIAL_KEY,
  SCALIUS_SECRET: "unpaid-code-master-secret-0123456789abcdefghijkl",
  PUBLIC_API_BASE_URL: "https://api.shop.test", STOREFRONT_URL: "https://shop.test",
};

export const UNPAID_CODE_SEED = `
  INSERT INTO places (id, name, country_code, level, parent_id, external_ids, metadata, is_active) VALUES
    ('city_1', 'Dhaka', 'BD', 1, NULL, '{}', '{}', 1), ('zone_1', 'Gulshan', 'BD', 2, 'city_1', '{}', '{}', 1);
  INSERT INTO delivery_zones (id, name) VALUES ('dz_bd', 'Bangladesh');
  INSERT INTO delivery_zone_regions (country_code, zone_id) VALUES ('BD', 'dz_bd');
  INSERT INTO shipping_methods (id, name, fee_minor, kind, zone_id) VALUES ('m_std', 'Courier', 6000, 'delivery', 'dz_bd');
  INSERT INTO products (id, name, slug, price_minor, is_active) VALUES ('p_tea', 'Tea', 'tea', 50000, 1);
  INSERT INTO product_variants (id, product_id, sku, price_minor, stock, is_default, track_inventory, fulfillment_kind)
    VALUES ('v_tea', 'p_tea', 'TEA-1', 50000, 50, 1, 1, 'physical');
`;

export interface UnpaidCodeStore {
  db: Database;
  env: Env;
  /** A statement outside the application. */
  run(statement: string): Promise<unknown> | unknown;
}

interface Tried { status: number; discountMinor: number; orderId?: string; said?: string; reason?: string }
type Limits = { maxRedemptions?: number; maxRedemptionsPerCustomer?: number; maxDiscountSpendMinor?: number; budgetCurrencyCode?: string };

/** The migration's own statement for the checkouts cleaned up before it. */
const PAST_RELEASES = readFileSync(new URL("../../../../../packages/database/migrations/0256_unpaid_code_release.sql", import.meta.url), "utf8")
  .split("--> statement-breakpoint").find((statement) => statement.trim().startsWith("INSERT INTO promotion_redemption_releases"))!;

const RINA = "+8801711000001";
const KARIM = "+8801711000002";
const MINA = "+8801711000003";
const ACCEPTED = { status: 201, discountMinor: 5_000 };
const REFUSED = { status: 400 };

export async function openShop(store: UnpaidCodeStore) {
  const { db, env } = store;
  await currencyDocument.write(db, { currencyCode: "BDT" });
  await checkoutDocument.write(db, { checkoutMode: "all", partialPaymentEnabled: false, partialPaymentAmount: 0 });
  await paymentMethodsDocument.write(db, { enabledMethods: ["cod", "stripe"], defaultMethod: "cod" });
  // Test-mode keys made per run, never sent to a provider.
  const key = (...prefix: string[]) => `${prefix.join("_")}_${crypto.randomUUID().replaceAll("-", "")}`;
  await stripeDocument.write(db, { enabled: true, secretKey: key("sk", "test"), publishableKey: key("pk", "test"), webhookSecret: key("whsec") }, { encryptionKey: CREDENTIAL_KEY });
  const app = () => storefrontCheckoutApp(env, (routes) => routes.use("*", async (c, next) => { c.set("db", db); await next(); }));

  /** A new browser with the tea (৳500) and the code in its cart: the answer to its quote, and the press on Pay. */
  async function browse(phone: string, code: string) {
    const browser = storefrontBrowser(env, { app: app(), headers: { "CF-Connecting-IP": "192.0.2.44" } });
    const cart = {
      customerPhone: phone, items: [{ cartKey: "line:0", productId: "p_tea", variantId: "v_tea", quantity: 1, price: 500 }],
      city: "city_1", zone: "zone_1", shippingMethodId: "m_std", discountCodes: [code],
    };
    const quoted = await browser.request<{ quoteFingerprint: string; discountMinor: number }>("/orders/tax-quote", cart);
    expect(quoted.status, JSON.stringify(quoted.json)).toBe(200);
    const pay = async (paymentMethod = "stripe"): Promise<Tried> => {
      const placed = await browser.request<{ orderId: string }>("/orders", {
        ...cart, checkoutRequestId: `unpaid_${crypto.randomUUID()}`, expectedQuoteFingerprint: quoted.json.data.quoteFingerprint,
        customerName: "Buyer", customerEmail: null, shippingAddress: "House 1, Road 2, Gulshan", notes: null, paymentMethod,
      });
      const { discountMinor } = quoted.json.data;
      return placed.status === 201
        ? { status: 201, discountMinor, orderId: placed.json.data.orderId }
        : { status: placed.status, discountMinor, said: placed.json.error?.message, reason: placed.json.error?.details?.reason as string | undefined };
    };
    return { pay };
  }

  const codeIds: string[] = [];
  return {
    ...store,
    browse,
    codeIds,
    /** Orders that hold a discount and were not cancelled. */
    holding: async () => Number((await db.all<{ n: number }>(sql`SELECT count(*) AS n FROM orders WHERE status <> 'cancelled' AND discount_amount_minor > 0`))[0]!.n),
    checkout: async (phone: string, code: string, paymentMethod?: string) => (await browse(phone, code)).pay(paymentMethod),
    /** A live ৳50-off code with these limits. */
    async code(code: string, limits: Limits) {
      const draft = await createPromotionDraft(db, {
        name: code, method: "code", codes: [{ code }], ...limits,
        effects: [{ kind: "percentage_off", target: "order", allocation: "once", config: { basisPoints: 1_000 } }],
      });
      codeIds.push(draft.id);
      await activatePromotion(db, draft.id, draft.revision, Math.floor(Date.now() / 1000));
    },
    /** The buyer left hours ago without paying. */
    abandon: (order: Tried) => store.run(`UPDATE orders SET created_at = created_at - ${LONG_AGO_SECONDS} WHERE id = '${order.orderId}'`),
    sweep: () => archiveStaleIncompleteOrders(db, Math.floor(Date.now() / 1000) - HOLD_SECONDS),
    cancel: (order: Tried) => updateOrderStatus(db, order.orderId!, "cancelled"),
  };
}

export function unpaidCodeTests(open: () => Promise<UnpaidCodeStore> | UnpaidCodeStore): void {
  const shopWith = async (code: string, limits: Limits) => {
    const shop = await openShop(await open());
    await shop.code(code, limits);
    return shop;
  };
  type Shop = Awaited<ReturnType<typeof shopWith>>;
  /** An unpaid checkout of `phone`, left and swept. */
  const leaveUnpaid = async (shop: Shop, phone: string, code: string) => {
    const order = await shop.checkout(phone, code);
    expect(order).toMatchObject(ACCEPTED);
    await shop.abandon(order);
    expect(await shop.sweep()).toMatchObject({ archived: 1, failed: 0 });
  };

  it("a. a buyer whose unpaid checkout was cleaned up uses the once-per-customer code again", async () => {
    const shop = await shopWith("ONCE", { maxRedemptionsPerCustomer: 1 });
    await leaveUnpaid(shop, RINA, "ONCE");
    expect(await shop.checkout(RINA, "ONCE")).toMatchObject(ACCEPTED);
  });

  it("b1. a payment that failed is tried again on the same order, which keeps its discount", async () => {
    const shop = await shopWith("ONCE", { maxRedemptionsPerCustomer: 1 });
    const order = await shop.checkout(RINA, "ONCE");
    await processPaymentFailed(shop.db, { orderId: order.orderId!, provider: "stripe", providerRef: "pi_first" });
    const paid = await processPaymentConfirmed(shop.db, { orderId: order.orderId!, provider: "stripe", amountMinor: 51_000, currency: "BDT", providerRef: "pi_second", secondaryRef: "ch_second" });
    expect(paid).toMatchObject({ success: true });
    // Paid for: the code is used.
    expect(await shop.checkout(RINA, "ONCE")).toMatchObject(REFUSED);
  });

  it("b2. a new order at once, the first still waiting, is refused the code in words that say what to do", async () => {
    const shop = await shopWith("ONCE", { maxRedemptionsPerCustomer: 1 });
    const first = await shop.checkout(RINA, "ONCE");
    await processPaymentFailed(shop.db, { orderId: first.orderId!, provider: "stripe", providerRef: "pi_first" });
    for (const method of ["stripe", "cod"]) {
      const again = await shop.checkout(RINA, "ONCE", method);
      expect(again).toMatchObject({ ...REFUSED, reason: "discount_already_used" });
      expect(again.said).toContain("If that order's payment didn't go through, pay for that order or try again in a few hours.");
    }
  });

  it("c1. an unpaid checkout gives its use of a code for the first orders back", async () => {
    const shop = await shopWith("FIRST", { maxRedemptions: 1 });
    await leaveUnpaid(shop, RINA, "FIRST");
    expect(await shop.checkout(KARIM, "FIRST", "cod")).toMatchObject(ACCEPTED);
    expect(await shop.checkout(MINA, "FIRST", "cod")).toMatchObject(REFUSED);
  });

  it("c2. an unpaid checkout gives the money back to the code's budget", async () => {
    const shop = await shopWith("BUDGET", { maxDiscountSpendMinor: 5_000, budgetCurrencyCode: "BDT" });
    await leaveUnpaid(shop, RINA, "BUDGET");
    expect(await shop.checkout(KARIM, "BUDGET", "cod")).toMatchObject(ACCEPTED);
    expect(await shop.checkout(MINA, "BUDGET", "cod")).toMatchObject(REFUSED);
  });

  it("d. an unpaid order staff cancel gives its use back as the cleanup does", async () => {
    const shop = await shopWith("ONCE", { maxRedemptions: 1, maxRedemptionsPerCustomer: 1 });
    const order = await shop.checkout(RINA, "ONCE");
    await shop.cancel(order);
    expect(await shop.checkout(RINA, "ONCE")).toMatchObject(ACCEPTED);
  });

  it("control: a placed order that is cancelled keeps its use", async () => {
    const shop = await shopWith("ONCE", { maxRedemptions: 1 });
    const order = await shop.checkout(RINA, "ONCE", "cod");
    await shop.cancel(order);
    expect(await shop.checkout(KARIM, "ONCE", "cod")).toMatchObject(REFUSED);
  });

  it("e1. of two checkouts at once for the last use, one gets it", async () => {
    const shop = await shopWith("LAST", { maxRedemptions: 1 });
    const buyers = await Promise.all([shop.browse(RINA, "LAST"), shop.browse(KARIM, "LAST")]);
    const answers = await Promise.all(buyers.map((buyer) => buyer.pay()));
    expect(answers.map(({ status }) => status).filter((status) => status === 201)).toHaveLength(1);
  });

  it("e2. a use is given back once, however often the order is cleaned up and cancelled at the same time", async () => {
    const shop = await shopWith("TWO", { maxRedemptions: 2 });
    const left = await shop.checkout(RINA, "TWO");
    expect(await shop.checkout(KARIM, "TWO", "cod")).toMatchObject(ACCEPTED);
    await shop.abandon(left);
    await Promise.allSettled([shop.sweep(), shop.sweep(), shop.cancel(left)]);
    await shop.sweep();
    expect(await shop.checkout(MINA, "TWO", "cod")).toMatchObject(ACCEPTED);
    expect(await shop.checkout("+8801711000004", "TWO", "cod")).toMatchObject(REFUSED);
  });

  it("e3. the cleanup beside two new checkouts for the use it gives back lets one of them have it", async () => {
    const shop = await shopWith("LAST", { maxRedemptions: 1 });
    const left = await shop.checkout(RINA, "LAST");
    await shop.abandon(left);
    await Promise.all([shop.sweep(), shop.checkout(KARIM, "LAST", "cod"), shop.checkout(MINA, "LAST", "cod")]);
    // Whoever came first, exactly one order holds the use in the end.
    await shop.checkout("+8801711000005", "LAST", "cod");
    expect(await shop.checkout("+8801711000006", "LAST", "cod")).toMatchObject(REFUSED);
    expect(await shop.holding()).toBe(1);
  });

  it("e4. the cleanup beside the buyer's second try leaves him one order with the code", async () => {
    const shop = await shopWith("ONCE", { maxRedemptionsPerCustomer: 1 });
    await shop.abandon(await shop.checkout(RINA, "ONCE"));
    await Promise.all([shop.sweep(), shop.checkout(RINA, "ONCE")]);
    await shop.sweep();
    await shop.checkout(RINA, "ONCE");
    expect(await shop.checkout(RINA, "ONCE")).toMatchObject(REFUSED);
    expect(await shop.holding()).toBe(1);
  });

  it.each(["before", "beside", "after"] as const)("e5. a late payment %s the cleanup keeps the use exactly when the order is placed", async (when) => {
    const shop = await shopWith("LAST", { maxRedemptions: 1 });
    const order = await shop.checkout(RINA, "LAST");
    await shop.abandon(order);
    const pay = () => processPaymentConfirmed(shop.db, { orderId: order.orderId!, provider: "stripe", amountMinor: 51_000, currency: "BDT", providerRef: "pi_late", secondaryRef: "ch_late" });
    if (when === "before") await pay();
    await Promise.allSettled([shop.sweep(), ...(when === "beside" ? [pay()] : [])]);
    if (when === "after") await pay();
    const [{ status }] = await shop.db.all<{ status: string }>(sql`SELECT status FROM orders WHERE id = ${order.orderId!}`) as [{ status: string }];
    if (when !== "beside") expect(status).toBe(when === "before" ? "pending" : "cancelled");
    expect(["pending", "cancelled"]).toContain(status);
    expect(await shop.checkout(KARIM, "LAST", "cod")).toMatchObject(status === "cancelled" ? ACCEPTED : REFUSED);
    expect(await shop.checkout(MINA, "LAST", "cod")).toMatchObject(REFUSED);
  });

  const stateOf = async (shop: Shop, orderId: string) => (await shop.db.all<{ status: string; archived: number }>(sql`
    SELECT status, CASE WHEN deleted_at IS NULL THEN 0 ELSE 1 END AS archived FROM orders WHERE id = ${orderId}`))[0]!;
  const shelf = async (shop: Shop) => (await shop.db.all<{ stock: number; held: number }>(sql`SELECT stock, reserved_stock AS held FROM product_variants WHERE id = 'v_tea'`))[0]!;

  it("f1. a buyer whose payment was cancelled starts over and pays cash at once, with the code and the units back", async () => {
    const shop = await shopWith("ONCE", { maxRedemptionsPerCustomer: 1 });
    const first = await shop.checkout(RINA, "ONCE");
    await processPaymentFailed(shop.db, { orderId: first.orderId!, provider: "stripe", providerRef: "pi_first" });
    expect(await startCheckoutOver(shop.db, first.orderId!)).toBe(true);
    expect(await stateOf(shop, first.orderId!)).toEqual({ status: "cancelled", archived: 1 });
    expect(await readEndedCheckout(shop.db, first.orderId!)).toMatchObject({ orderNumber: expect.any(Number), money: "none" });
    expect(await shelf(shop)).toEqual({ stock: 50, held: 0 });
    const cash = await shop.checkout(RINA, "ONCE", "cod");
    expect(cash).toMatchObject(ACCEPTED);
    expect(await shelf(shop)).toEqual({ stock: 50, held: 1 });
    // Ended once; a placed order never ends this way.
    expect([await startCheckoutOver(shop.db, first.orderId!), await startCheckoutOver(shop.db, cash.orderId!)]).toEqual([false, false]);
    expect(await readEndedCheckout(shop.db, cash.orderId!)).toBeNull();
    // The first payment lands all the same: it pays nothing and goes back, as any late one, and the cash order stands.
    const late = await processPaymentConfirmed(shop.db, { orderId: first.orderId!, provider: "stripe", amountMinor: 51_000, currency: "BDT", providerRef: "pi_first", secondaryRef: "ch_first" });
    expect(late.latePayment).toBeTruthy();
    const ended = await stateOf(shop, first.orderId!);
    expect(ended.status).toBe("cancelled");
    // Money that waits for staff keeps the order in view; else its buyer reads that it goes back.
    if (ended.archived) expect(await readEndedCheckout(shop.db, first.orderId!)).toMatchObject({ money: "returned" });
    expect(await stateOf(shop, cash.orderId!)).toMatchObject({ archived: 0 });
    expect(await shelf(shop)).toEqual({ stock: 50, held: 1 });
  });

  it.each(["before", "beside"] as const)("f2. a payment %s the buyer starting over leaves one or the other, never both", async (when) => {
    const shop = await shopWith("LAST", { maxRedemptions: 1 });
    const order = await shop.checkout(RINA, "LAST");
    const pay = () => processPaymentConfirmed(shop.db, { orderId: order.orderId!, provider: "stripe", amountMinor: 51_000, currency: "BDT", providerRef: "pi_race", secondaryRef: "ch_race" });
    if (when === "before") await pay();
    const [over] = await Promise.all([startCheckoutOver(shop.db, order.orderId!).catch(() => false), ...(when === "beside" ? [pay().catch(() => null)] : [])]);
    const { status } = await stateOf(shop, order.orderId!);
    expect(status).toBe(over ? "cancelled" : "pending");
    if (when === "before") expect(over).toBe(false);
    expect((await shelf(shop)).held).toBe(over ? 0 : 1);
    expect(await shop.checkout(KARIM, "LAST", "cod")).toMatchObject(over ? ACCEPTED : REFUSED);
  });

  it("f3. a checkout whose payment the provider is completing does not end", async () => {
    const shop = await shopWith("LAST", { maxRedemptions: 1 });
    const order = await shop.checkout(RINA, "LAST");
    await shop.run(`INSERT INTO payment_session_attempts (id, attempt_key, order_id, gateway, payment_type, amount_minor, currency, request_hash, status, provider_session_id)
      VALUES ('psa_1', 'payment_session:1', '${order.orderId}', 'stripe', 'full', 51000, 'BDT', 'hash', 'provider_processing', 'cs_1')`);
    expect(await startCheckoutOver(shop.db, order.orderId!)).toBe(false);
    await shop.run("UPDATE payment_session_attempts SET status = 'created'");
    // A page left open does not keep it: it is closed after.
    expect(await startCheckoutOver(shop.db, order.orderId!)).toBe(true);
    expect(await shop.db.all(sql`SELECT status FROM payment_session_attempts`)).toEqual([{ status: "cancelling" }]);
    expect(await readEndedCheckout(shop.db, order.orderId!)).toMatchObject({ money: "open" });
    await shop.run("UPDATE payment_session_attempts SET status = 'cancelled'");
    expect(await readEndedCheckout(shop.db, order.orderId!)).toMatchObject({ money: "none" });
  });

  it("shows the merchant the uses and savings of placed orders, and the nightly check agrees", async () => {
    const shop = await shopWith("SHOWN", { maxRedemptionsPerCustomer: 1 });
    await leaveUnpaid(shop, RINA, "SHOWN");
    const drift = async () => Number((await shop.db.all<{ drift: number }>(sql.raw(promotionUsageDriftSql)))[0]!.drift);
    expect(await getPromotionOrderUsage(shop.db, shop.codeIds[0]!)).toEqual({ redemptionCount: 0, discountSpendMinor: 0 });
    expect(await drift()).toBe(0);
    expect(await shop.checkout(KARIM, "SHOWN", "cod")).toMatchObject(ACCEPTED);
    expect(await getPromotionOrderUsage(shop.db, shop.codeIds[0]!)).toEqual({ redemptionCount: 1, discountSpendMinor: 5_000 });
    expect(await drift()).toBe(0);
  });

  it("gives back what the cleanup ended before the migration", async () => {
    const shop = await shopWith("ONCE", { maxRedemptions: 1 });
    await leaveUnpaid(shop, RINA, "ONCE");
    // As it stood before: the use still counted.
    await shop.run("DELETE FROM promotion_redemption_releases");
    // The row "*" counts nothing: on PostgreSQL the orders of a code meet on it (postgres-trigger-holds.ts).
    await shop.run("UPDATE promotion_usage SET uses = 1, discount_minor = 5000 WHERE currency_code <> '*'");
    expect(await shop.checkout(KARIM, "ONCE", "cod")).toMatchObject(REFUSED);
    await shop.run(PAST_RELEASES);
    expect(await shop.checkout(KARIM, "ONCE", "cod")).toMatchObject(ACCEPTED);
    expect(await shop.checkout(MINA, "ONCE", "cod")).toMatchObject(REFUSED);
  });
}
