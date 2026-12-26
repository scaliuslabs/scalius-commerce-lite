// Charges apps add to an order and prices by the payment method, through the
// real checkout, staff, refund and report code, on D1, Turso and PostgreSQL
// (order-charges.d1.test.ts, order-charges.postgres-native.test.ts).
//
// The store: one tea at ৳500, delivery ৳60, whole taka. The totals below were
// worked out by hand; amounts are poisha.
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { eq, sql } from "drizzle-orm";
import { activatePlugin, installPlugin, listActiveCheckoutRegistrations, listPluginLogs, writePluginSettings } from "@scalius/core/modules/plugins";
import { createCheckoutAppFunctions } from "./checkout-functions";
import { createManualOrderAppFunctions } from "@scalius/core/modules/checkout";
import { confirmManualOrderAmendment, createManualOrder, getOrderDetails, getInvoiceDocument, loadOrderExportDetails, renderPrintableInvoice, updateOrderStatus, previewManualOrderAmendment, quoteManualOrderPlacement } from "@scalius/core/modules/orders";
import { buildGiftCardIssueStatements, deriveGiftCardKeys, sealGiftCardApplyHandle } from "@scalius/core/modules/gift-cards";
import { deriveOrderPaymentState, paymentLedgerTotalsSql, processPaymentConfirmed, processRefund, recordOrderPayment } from "@scalius/core/modules/payments";
import { giveOrderItsLifeBack, processCodAction, recordOrderFulfilment } from "@scalius/core/modules/fulfilment";
import { findOrderMessageContext } from "@scalius/core/modules/notifications";
import { checkoutDocument } from "@scalius/core/modules/settings";
import { analyticsFactsDriftSql, factTotalSalesSql } from "@scalius/database/analytics-rollup";
import { safeBatch } from "@scalius/database/client";
import { orders } from "@scalius/database/schema";
import { readOrderRepresentations } from "../events/representations";
import { openShop, type UnpaidCodeStore } from "../routes/storefront-orders/unpaid-code.scenario";
import { storefrontBrowser, storefrontCheckoutApp } from "../testing/storefront-checkout";
import { BUNDLED_PLUGINS } from "./bundled.gen";
import type { TestCharge } from "./testing/apps/charges/src/index";
import { PLUGIN_TEST_CREDENTIAL_KEY } from "./testing/fixtures";

const FEE: TestCharge = { key: "cash_fee", title: "Cash on delivery fee", amountMinor: 2_000, taxable: true, when: "cash" };
const GIFT: TestCharge = { key: "gift_box", title: "Gift box", amountMinor: 10_000, taxable: true };
const TIP: TestCharge = { key: "tip", title: "Tip", amountMinor: 3_000, taxable: false };
const PHONE = "+8801711000001";

interface Quoted { quoteFingerprint: string; totalMinor: number; taxMinor: number; charges: Array<{ key: string; amountMinor: number; taxMinor: number }>; paymentMethodPrices: boolean; allowedPaymentMethods: string[]; due: { type: string; nowMinor: number; onDeliveryMinor: number }; amountDueMinor: number; discountMinor: number }

/** Stripe's answer to every refund while a test runs. */
export const stripe = { refund: "succeeded" as "succeeded" | "failed" };
function stripeAnswers(): void {
  const real = globalThis.fetch;
  beforeAll(() => void vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    if (!url.startsWith("https://api.stripe.com/")) return real(input, init);
    const asked = new URLSearchParams(String(init?.body ?? ""));
    return Response.json({
      id: `re_${crypto.randomUUID()}`, object: "refund", amount: Number(asked.get("amount")), currency: asked.get("currency") ?? "bdt", charge: asked.get("charge"),
      status: stripe.refund, failure_reason: stripe.refund === "failed" ? "expired_or_canceled_card" : null, metadata: {},
    }, { headers: { "request-id": "req" } });
  }));
  afterAll(() => void vi.unstubAllGlobals());
}

/** Stores with the given charges, and orders placed in them. */
export function chargeStores(open: () => Promise<UnpaidCodeStore> | UnpaidCodeStore) {
  stripeAnswers();
  async function shopWith(options: { rows?: TestCharge[]; apps?: Record<string, Record<string, unknown>>; tax?: { bps: number; inclusive?: boolean; shipping?: boolean } } = {}) {
    const shop = await openShop(await open());
    const { db, env } = shop;
    await shop.run(`INSERT INTO "user" (id, name, email, email_verified, role, is_super_admin) VALUES ('owner', 'Owner', 'owner@shop.test', 1, 'admin', 1)`);
    const apps = { ...(options.rows ? { "acme.charges": { rows: JSON.stringify(options.rows) } } : {}), ...options.apps };
    for (const [id, settings] of Object.entries(apps)) {
      const entry = BUNDLED_PLUGINS[id]!;
      const { manifest } = await entry.load() as unknown as { manifest: { id: string } };
      const installed = await installPlugin(db, { manifest, source: "bundled", bundleSha256: entry.sha256, actorUserId: "owner" });
      const saved = await writePluginSettings(db, id, settings, { expectedRevision: installed.revision, credentialEncryptionKey: PLUGIN_TEST_CREDENTIAL_KEY });
      await activatePlugin(db, id, { actorUserId: "owner", expectedRevision: saved.revision });
    }
    if (options.tax) {
      for (const statement of [
        "INSERT INTO tax_classes (id, name) VALUES ('tax_standard', 'Standard')",
        "DELETE FROM tax_settings",
        `INSERT INTO tax_settings (id, enabled, tax_shipping, default_tax_class_id, display_label, version) VALUES ('default', 1, ${options.tax.shipping === false ? 0 : 1}, 'tax_standard', 'VAT', 1)`,
        "INSERT INTO tax_regions (id, country_code) VALUES ('txreg_bd', 'BD')",
        `INSERT INTO tax_rates (id, tax_class_id, tax_region_id, name, rate_bps, is_active) VALUES ('tax_bd', 'tax_standard', 'txreg_bd', 'VAT', ${options.tax.bps}, 1)`,
        ...(options.tax.inclusive ? ["UPDATE markets SET prices_include_tax = 1"] : ["UPDATE markets SET prices_include_tax = 0"]),
      ]) await shop.run(statement);
    }
    const app = () => storefrontCheckoutApp(env, (routes) => routes.use("*", async (c, next) => { c.set("db", db); await next(); }));

    /** A browser with the tea in its cart. */
    function browse(extra: Record<string, unknown> = {}) {
      const browser = storefrontBrowser(env, { app: app(), headers: { "CF-Connecting-IP": "192.0.2.44" } });
      const cart = {
        customerPhone: PHONE, items: [{ cartKey: "line:0", productId: "p_tea", variantId: "v_tea", quantity: 1, price: 500 }],
        city: "city_1", zone: "zone_1", shippingMethodId: "m_std", discountCodes: [], ...extra,
      };
      const quote = async (paymentMethod?: string) => {
        const answer = await browser.request<Quoted>("/orders/tax-quote", { ...cart, ...(paymentMethod ? { paymentMethod } : {}) });
        expect(answer.status, JSON.stringify(answer.json)).toBe(200);
        return answer.json.data;
      };
      const place = async (quoted: Quoted, paymentMethod: string) => {
        const answer = await browser.request<{ orderId: string; receiptToken: string; totalAmountMinor: number; paymentMethod: string }>("/orders", {
          ...cart, checkoutRequestId: `charge_${crypto.randomUUID()}`, expectedQuoteFingerprint: quoted.quoteFingerprint,
          ...(extra.giftCards ? { expectedAmountDueMinor: quoted.amountDueMinor } : {}),
          customerName: "Buyer", customerEmail: null, shippingAddress: "House 1, Road 2, Gulshan", notes: null, paymentMethod,
        });
        return { ...answer.json.data, status: answer.status, code: answer.json.error?.code };
      };
      return { quote, place, app: browser.app };
    }
    const count = async (table: string) => Number((await db.all<{ n: number }>(sql.raw(`SELECT count(*) AS n FROM ${table}`)))[0]!.n);
    const order = async (id: string) => (await db.all<Record<string, number | string>>(sql`SELECT * FROM orders WHERE id = ${id}`))[0]!;
    const charges = async (id: string) => (await readOrderRepresentations(db, [id]))[0]!.charges;
    /** The courier handed the order over and brought its cash. */
    const collect = async (id: string) => {
      await updateOrderStatus(db, id, "confirmed");
      await recordOrderFulfilment(db, id, { kind: "ship", requestKey: `send-${crypto.randomUUID()}` }, { type: "admin", id: null });
      await processCodAction(db, id, { action: "collected", collectedBy: "Rider", collectedAmountMinor: Number((await order(id)).total_amount_minor) });
    };
    const line = async (id: string) => String((await db.all<{ id: string }>(sql`SELECT id FROM order_items WHERE order_id = ${id}`))[0]!.id);
    const settings = async (rows: TestCharge[], fail = false) => {
      const [{ revision }] = await db.all<{ revision: number }>(sql`SELECT revision FROM plugin_installations WHERE plugin_id = 'acme.charges'`) as [{ revision: number }];
      await writePluginSettings(db, "acme.charges", { rows: JSON.stringify(rows), fail }, { expectedRevision: Number(revision), credentialEncryptionKey: PLUGIN_TEST_CREDENTIAL_KEY });
    };
    const giftCard = async (amountMinor: number) => {
      const giftCardId = `gc_${crypto.randomUUID().replaceAll("-", "").slice(0, 16)}`;
      const built = await buildGiftCardIssueStatements(db, await deriveGiftCardKeys(PLUGIN_TEST_CREDENTIAL_KEY), {
        id: giftCardId, source: "manual", amountMinor, currencyCode: "BDT", expiresAt: null, customerId: null, recipient: null, message: null, note: null, issuedByUserId: null,
        idempotencyKey: `issue:manual:${giftCardId}`, actor: { type: "admin", id: null },
      });
      await safeBatch(db, built.statements as never);
      return { giftCards: [{ handle: (await sealGiftCardApplyHandle((env as unknown as { SCALIUS_SECRET: string }).SCALIUS_SECRET, giftCardId)).handle }] };
    };
    /** The store's apps on a staff order, as its route binds them. */
    const staffApps = async () => createManualOrderAppFunctions(db, createCheckoutAppFunctions({ env, ctx: undefined, db, registrations: await listActiveCheckoutRegistrations(db), buyerRequest: null }));
    const refund = (orderId: string, amountMinor: number | undefined, more: Record<string, unknown> = {}) => processRefund(db, {
      orderId, amountMinor, reason: "requested_by_customer", manualSettlementConfirmed: true, requestKey: `refund-${crypto.randomUUID()}`, ...more,
    }, (env as unknown as { CREDENTIAL_ENCRYPTION_KEY: string }).CREDENTIAL_ENCRYPTION_KEY);
    /** Total sales by the reports' projection, and that nothing in it differs from a recount. */
    const sales = async () => {
      expect(await db.all(sql.raw(`SELECT * FROM (${analyticsFactsDriftSql("1 = 1")}) AS drift`))).toEqual([{ drift: 0 }]);
      return Number((await db.all<{ total: number }>(sql.raw(`SELECT coalesce(sum(${factTotalSalesSql("f")}), 0) AS total FROM analytics_order_facts f`)))[0]!.total);
    };
    return { ...shop, browse, count, order, charges, collect, refund, sales, line, settings, giftCard, staffApps };
  }
  type Shop = Awaited<ReturnType<typeof shopWith>>;

  /** Quotes for the method, places it, and reads the total three ways: the quote, the order and its parts. */
  async function buy(shop: Shop, method: string, extra: Record<string, unknown> = {}) {
    const buyer = shop.browse(extra);
    const quoted = await buyer.quote(method);
    const placed = await buyer.place(quoted, method);
    expect(placed.status, JSON.stringify(placed)).toBe(201);
    const row = await shop.order(placed.orderId);
    expect([row.total_amount_minor, row.tax_amount_minor]).toEqual([quoted.totalMinor, quoted.taxMinor]);
    return { quoted, placed, row, app: buyer.app };
  }

  return { shopWith, buy };
}

export function orderChargeTests(open: () => Promise<UnpaidCodeStore> | UnpaidCodeStore): void {
  const { shopWith, buy } = chargeStores(open);
  type Shop = Awaited<ReturnType<typeof shopWith>>;

  // tax: on top 15% → goods 75, delivery 9. Inside 15%: goods 65.2 → 65, delivery 7.8 → 8, a ৳20 fee 2.6 → 3.
  const totals: Array<[string, Parameters<typeof shopWith>[0], string, { total: number; tax: number; charges: Array<[string, number, number]> }]> = [
    ["cash, no tax: 500 + 60 + 20", { rows: [FEE] }, "cod", { total: 58_000, tax: 0, charges: [["cash_fee", 2_000, 0]] }],
    ["a card, no tax: 500 + 60", { rows: [FEE] }, "stripe", { total: 56_000, tax: 0, charges: [] }],
    ["three charges: 500 + 60 + 20 + 100 + 30", { rows: [FEE, GIFT, TIP] }, "cod", { total: 71_000, tax: 0, charges: [["cash_fee", 2_000, 0], ["gift_box", 10_000, 0], ["tip", 3_000, 0]] }],
    ["tax on top, the fee taxed as delivery: 580 + 75 + 9 + 3", { rows: [FEE], tax: { bps: 1_500 } }, "cod", { total: 66_700, tax: 8_700, charges: [["cash_fee", 2_000, 300]] }],
    ["tax on top, a tip is not taxed: 560 + 30 + 75 + 9", { rows: [TIP], tax: { bps: 1_500 } }, "stripe", { total: 67_400, tax: 8_400, charges: [["tip", 3_000, 0]] }],
    ["delivery not taxed, so no charge is: 580 + 75", { rows: [FEE], tax: { bps: 1_500, shipping: false } }, "cod", { total: 65_500, tax: 7_500, charges: [["cash_fee", 2_000, 0]] }],
    ["tax inside the prices: 580, of it 65 + 8 + 3", { rows: [FEE], tax: { bps: 1_500, inclusive: true } }, "cod", { total: 58_000, tax: 7_600, charges: [["cash_fee", 2_000, 300]] }],
    ["2% of what is due, 11.20 to whole taka: 560 + 11", { rows: [{ key: "share", title: "Card fee", percentOfDue: 2, taxable: true }] }, "stripe", { total: 57_100, tax: 0, charges: [["share", 1_100, 0]] }],
    ["half a taka goes up and little is never nothing: 560 + 21 + 1", { rows: [{ ...GIFT, amountMinor: 2_050 }, { ...TIP, amountMinor: 40, currency: "store" }] }, "stripe", { total: 58_200, tax: 0, charges: [["gift_box", 2_100, 0], ["tip", 100, 0]] }],
    ["5% off the goods with the method: 500 − 25 + 60", { apps: { "acme.pay-discount": { method: "stripe", percent: 5 } } }, "stripe", { total: 53_500, tax: 0, charges: [] }],
  ];

  it.each(totals)("%s", async (_name, options, method, expected) => {
    const shop = await shopWith(options);
    const { quoted, placed } = await buy(shop, method);
    expect({ total: quoted.totalMinor, tax: quoted.taxMinor, charges: quoted.charges.map((charge) => [charge.key, charge.amountMinor, charge.taxMinor]) }).toEqual(expected);
    // The order keeps them under their own names, and the reports' total sales is what the buyer pays.
    expect((await shop.charges(placed.orderId)).map((charge) => [charge.key, charge.amountMinor, charge.taxMinor])).toEqual(expected.charges);
    if (method === "cod") expect(await shop.sales()).toBe(expected.total);
  });

  it("prices nothing and writes nothing in a store without such an app", async () => {
    const shop = await shopWith();
    const { quoted, placed } = await buy(shop, "cod");
    expect({ total: quoted.totalMinor, charges: quoted.charges, again: quoted.paymentMethodPrices }).toEqual({ total: 56_000, charges: [], again: false });
    expect([await shop.count("order_charges"), await shop.count("order_events WHERE kind = 'app_method'")]).toEqual([0, 0]);
    expect(await shop.charges(placed.orderId)).toEqual([]);
  });

  it("leaves a code's discount off the charge, and the charge out of the discount", async () => {
    const shop = await shopWith({ rows: [FEE] });
    await shop.code("TEN", {});
    // 500 − 50 + 60 + 20.
    const { quoted } = await buy(shop, "cod", { discountCodes: ["TEN"] });
    expect([quoted.totalMinor, quoted.discountMinor]).toEqual([53_000, 5_000]);
  });

  it("refuses the order at another total than the one shown when the method changed since, and writes nothing", async () => {
    const shop = await shopWith({ rows: [FEE] });
    const buyer = shop.browse();
    const card = await buyer.quote("stripe");
    const unchosen = await buyer.quote();
    expect([card.totalMinor, unchosen.totalMinor, card.paymentMethodPrices]).toEqual([56_000, 56_000, true]);
    // The page still shows ৳560; cash costs ৳580. A page without scripts, or one whose method was changed in another tab, sends this.
    expect(await buyer.place(unchosen, "cod")).toMatchObject({ status: 409, code: "storefront_checkout_quote_conflict" });
    expect([await shop.count("orders"), await shop.count("order_charges"), await shop.count("product_variants WHERE reserved_stock > 0")]).toEqual([0, 0, 0]);
    const cash = await buyer.quote("cod");
    expect(await buyer.place(cash, "cod")).toMatchObject({ status: 201, totalAmountMinor: 58_000 });
  });

  it("refuses the order when the app raised its charge since the total was shown", async () => {
    const shop = await shopWith({ rows: [FEE] });
    const buyer = shop.browse();
    const shown = await buyer.quote("cod");
    await shop.settings([{ ...FEE, amountMinor: 3_000 }]);
    expect(await buyer.place(shown, "cod")).toMatchObject({ status: 409 });
    expect(await shop.count("orders")).toBe(0);
  });

  it("charges the cash fee on an advance whose rest is cash, and not on one paid whole online", async () => {
    const shop = await shopWith({ rows: [FEE] });
    await checkoutDocument.write(shop.db, { checkoutMode: "all", partialPaymentEnabled: true, partialPaymentAmount: 200 });
    // ৳200 now, ৳380 of ৳580 at the door.
    const { quoted } = await buy(shop, "stripe");
    expect([quoted.totalMinor, quoted.due]).toMatchObject([58_000, { type: "deposit", nowMinor: 20_000, onDeliveryMinor: 38_000 }]);
    await checkoutDocument.write(shop.db, { checkoutMode: "all", partialPaymentEnabled: true, partialPaymentAmount: 560 });
    const whole = await shop.browse().quote("stripe");
    expect([whole.totalMinor, whole.due]).toMatchObject([56_000, { type: "full", nowMinor: 56_000 }]);
  });

  it("takes no cash fee from an order gift cards pay whole, and takes it where cash is still due", async () => {
    const shop = await shopWith({ rows: [FEE] });
    for (const balance of [100_000, 57_000, 56_000]) {
      const extra = await shop.giftCard(balance);
      const buyer = shop.browse(extra);
      const quoted = await buyer.quote("cod");
      expect([quoted.totalMinor, quoted.amountDueMinor, quoted.allowedPaymentMethods], String(balance)).toEqual([56_000, 0, ["gift_card"]]);
      const placed = await buyer.place(quoted, "gift_card");
      expect(placed, JSON.stringify(placed)).toMatchObject({ status: 201, paymentMethod: "gift_card", totalAmountMinor: 56_000 });
      // The method the page still names makes the same order.
      const other = shop.browse(await shop.giftCard(balance));
      expect(await other.place(await other.quote("gift_card"), "cod")).toMatchObject({ status: 201, paymentMethod: "gift_card", totalAmountMinor: 56_000 });
    }
    // ৳300 of ৳580 by card: ৳280 at the door.
    const { quoted } = await buy(shop, "cod", await shop.giftCard(30_000));
    expect([quoted.totalMinor, quoted.amountDueMinor]).toEqual([58_000, 28_000]);
  });

  it("never gives the method's discount to an order gift cards pay", async () => {
    const shop = await shopWith({ apps: { "acme.pay-discount": { method: "stripe", percent: 20 } } });
    // ৳460 with the discount, ৳560 without; a card of ৳500 covers the first alone.
    const buyer = shop.browse(await shop.giftCard(50_000));
    const quoted = await buyer.quote("stripe");
    expect([quoted.totalMinor, quoted.amountDueMinor]).toEqual([56_000, 6_000]);
    expect(await buyer.place(quoted, "stripe")).toMatchObject({ status: 201, totalAmountMinor: 56_000 });
  });

  it("lets only the method that priced an unpaid order pay it, while a cash order paid by its link keeps its total", async () => {
    const shop = await shopWith({ rows: [FEE], apps: { "acme.pay-discount": { method: "stripe", percent: 5 } } });
    const { placed } = await buy(shop, "stripe");
    const locked = async (id: string) => (await shop.db.all(sql`SELECT data FROM order_events WHERE order_id = ${id} AND kind = 'app_method'`));
    expect(await locked(placed.orderId)).toEqual([{ data: JSON.stringify({ method: "stripe" }) }]);
    const cash = await buy(shop, "cod");
    expect(await locked(cash.placed.orderId)).toEqual([]);

    // A first payment that failed at an app's gateway: the card may pay such an order, but not one priced for the other method.
    const otherMethods = async () => {
      const { placed: failed, app } = await buy(shop, "stripe");
      await shop.run(`UPDATE orders SET payment_method = 'acme.pay:card', payment_status = 'failed' WHERE id = '${failed.orderId}'`);
      await shop.run(`INSERT INTO order_payments (id, order_id, amount_minor, currency, payment_method, payment_type, status) VALUES ('fail_${failed.orderId}', '${failed.orderId}', 53500, 'BDT', 'acme.pay:card', 'full', 'failed')`);
      return async () => {
        const answer = await app.request(`/api/v1/orders/receipt/${failed.orderId}`, { headers: { "X-Receipt-Token": failed.receiptToken } }, shop.env);
        const { data } = await answer.json() as { data: { order: { paymentRecovery: { gateways: string[]; refusal: string | null } } } };
        return { ...data.order.paymentRecovery, orderId: failed.orderId };
      };
    };
    const recovery = await otherMethods();
    expect(await recovery()).toMatchObject({ gateways: [], refusal: "method_not_accepted" });
    await shop.run(`DELETE FROM order_events WHERE kind = 'app_method' AND order_id = '${(await recovery()).orderId}'`);
    expect(await recovery()).toMatchObject({ gateways: ["stripe"], refusal: null });

    // The link's page opened a payment with the card gateway.
    await shop.run(`INSERT INTO payment_session_attempts (id, attempt_key, order_id, gateway, payment_type, amount_minor, currency, request_hash, status, provider_session_id)
      VALUES ('psa_link', 'psa_link', '${cash.placed.orderId}', 'stripe', 'full', 58000, 'BDT', 'h', 'created', 'pi_link')`);
    const linked = await processPaymentConfirmed(shop.db, { orderId: cash.placed.orderId, provider: "stripe", amountMinor: 58_000, currency: "BDT", providerRef: "pi_link", secondaryRef: "ch_link" });
    expect(linked, JSON.stringify(linked)).toMatchObject({ success: true });
    expect(await shop.order(cash.placed.orderId)).toMatchObject({ total_amount_minor: 58_000, paid_amount_minor: 58_000, balance_due_minor: 0, payment_status: "paid" });
    expect(await shop.charges(cash.placed.orderId)).toMatchObject([{ key: "cash_fee", amountMinor: 2_000 }]);
  });

  it("shows each charge under its own name on the receipt, the order page and in the staff's money", async () => {
    const shop = await shopWith({ rows: [FEE, GIFT], tax: { bps: 1_500 } });
    const { placed, app } = await buy(shop, "cod");
    const receipt = await app.request(`/api/v1/orders/receipt/${placed.orderId}`, { headers: { "X-Receipt-Token": placed.receiptToken } }, shop.env);
    const { data } = await receipt.json() as { data: { order: { charges: unknown; totalAmountMinor: number } } };
    // 500 + 60 + 20 + 100, and 15% of each: 102.
    const rows = [
      { appId: "acme.charges", key: "cash_fee", title: "Cash on delivery fee", amountMinor: 2_000, taxMinor: 300, totalMinor: 2_300, taxable: true, refunded: false, refundedMinor: 0 },
      { appId: "acme.charges", key: "gift_box", title: "Gift box", amountMinor: 10_000, taxMinor: 1_500, totalMinor: 11_500, taxable: true, refunded: false, refundedMinor: 0 },
    ];
    expect([data.order.totalAmountMinor, data.order.charges]).toEqual([78_200, rows]);
    expect((await getOrderDetails(shop.db, placed.orderId))!.charges).toEqual(rows);
    // Their sum is a column of the orders' export.
    expect((await loadOrderExportDetails(shop.db, [placed.orderId])).get(placed.orderId)!.chargesAmount).toBe(120);
    // The e-mail and the invoice print each as its own row, in the total.
    const message = await findOrderMessageContext({ orderId: placed.orderId, type: "order_created" } as never, shop.db);
    expect(JSON.stringify(message)).toContain("Cash on delivery fee");
    expect(JSON.stringify(message)).toContain("Gift box");
    const invoice = (await getInvoiceDocument(shop.db, placed.orderId))!;
    const printed = JSON.stringify(renderPrintableInvoice(invoice, "Asia/Dhaka"));
    expect(printed).toMatch(/Cash on delivery fee<\/span><span>[^<]*20[^<]*<\/span>.*Gift box<\/span><span>[^<]*100[^<]*<\/span>.*782/);
  });

  it("gives charges back with the whole order, by name, and never twice or with goods alone", async () => {
    const shop = await shopWith({ rows: [FEE, GIFT] });
    const paid = async () => {
      const { placed } = await buy(shop, "cod");
      await shop.collect(placed.orderId);
      return placed.orderId;
    };
    const given = async (id: string) => (await shop.charges(id)).filter((charge) => charge.refunded).map((charge) => charge.key);
    // 500 + 60 + 20 + 100.
    const whole = await paid();
    await shop.refund(whole, 68_000);
    expect(await given(whole)).toEqual(["cash_fee", "gift_box"]);

    const goods = await paid();
    const line = [{ orderItemId: await shop.line(goods), quantity: 1 }];
    await shop.refund(goods, 50_000, { lines: line });
    expect(await given(goods)).toEqual([]);

    const both = await paid();
    const box = { charges: [{ appId: "acme.charges", key: "gift_box" }] };
    await shop.refund(both, 60_000, { lines: [{ orderItemId: await shop.line(both), quantity: 1 }], ...box });
    expect(await given(both)).toEqual(["gift_box"]);

    const alone = await paid();
    await expect(shop.refund(alone, 9_000, box)).rejects.toMatchObject({ details: { reason: "charge_amount_short", chargesMinor: 10_000 } });
    await expect(shop.refund(alone, 12_000, box)).rejects.toMatchObject({ details: { reason: "charge_amount_mismatch" } });
    await expect(shop.refund(alone, 10_000, { charges: [{ appId: "acme.charges", key: "tip" }] })).rejects.toMatchObject({ details: { reason: "charge_not_found" } });
    const requestKey = `refund-${crypto.randomUUID()}`;
    await shop.refund(alone, 10_000, { ...box, requestKey });
    // Pressed twice: the first refund, once.
    expect(await shop.refund(alone, 10_000, { ...box, requestKey })).toMatchObject({ replayed: true });
    expect(await given(alone)).toEqual(["gift_box"]);
    await expect(shop.refund(alone, 10_000, box)).rejects.toMatchObject({ details: { reason: "charge_already_refunded" } });
    await expect(shop.refund(alone, 58_001)).rejects.toMatchObject({ details: { maxRefundMinor: 58_000 } });
    // The rest closes the order: the fee goes back with it.
    await shop.refund(alone, 58_000);
    expect(await given(alone)).toEqual(["cash_fee", "gift_box"]);
    // Kept: nothing of the first and last, 180 of the second, 80 of the third.
    expect(await shop.sales()).toBe(18_000 + 8_000);
  });

  it("still owes the second item that came back after a refund of the first and the gift box", async () => {
    const shop = await shopWith({ rows: [GIFT] });
    const { placed } = await buy(shop, "cod", { items: [{ cartKey: "line:0", productId: "p_tea", variantId: "v_tea", quantity: 2, price: 500 }] });
    const id = placed.orderId;
    await shop.collect(id);
    const line = await shop.line(id);
    await shop.run(`INSERT INTO order_returns (id, order_id, status, reason, actor_type, source) VALUES ('ret', '${id}', 'completed', 'Size', 'admin', 'admin')`);
    await shop.run(`INSERT INTO order_return_lines (id, return_id, order_id, order_item_id, inventory_tracked, requested_quantity, approved_quantity, received_quantity, untracked_quantity) VALUES ('ret_l', 'ret', '${id}', '${line}', 0, 2, 2, 2, 2)`);
    expect((await getOrderDetails(shop.db, id))!.refundDue).toBe(1_000);
    // ৳500 and the ৳100 box, more than the ৳60 delivery: the box settles none of the other tea.
    await shop.refund(id, 60_000, { lines: [{ orderItemId: line, quantity: 1 }], charges: [{ appId: "acme.charges", key: "gift_box" }] });
    expect((await getOrderDetails(shop.db, id))!.refundDue).toBe(500);
  });

  it("counts what a later refund gave beyond its item against the goods, though a charge went back before", async () => {
    const shop = await shopWith({ rows: [GIFT] });
    const { placed } = await buy(shop, "cod", { items: [{ cartKey: "line:0", productId: "p_tea", variantId: "v_tea", quantity: 3, price: 500 }] });
    const id = placed.orderId;
    await shop.collect(id);
    const line = await shop.line(id);
    await shop.refund(id, 10_000, { charges: [{ appId: "acme.charges", key: "gift_box" }] });
    await shop.run(`INSERT INTO order_returns (id, order_id, status, reason, actor_type, source) VALUES ('ret', '${id}', 'completed', 'Size', 'admin', 'admin')`);
    await shop.run(`INSERT INTO order_return_lines (id, return_id, order_id, order_item_id, inventory_tracked, requested_quantity, approved_quantity, received_quantity, untracked_quantity) VALUES ('ret_l', 'ret', '${id}', '${line}', 0, 2, 2, 2, 2)`);
    // Two of three teas are back. ৳660 for one: ৳500, the ৳60 delivery, and ৳100 of the other's ৳500.
    await shop.refund(id, 66_000, { lines: [{ orderItemId: line, quantity: 1 }] });
    expect((await getOrderDetails(shop.db, id))!.refundDue).toBe(400);
  });

  it("settles no returned goods with a refund of a charge alone", async () => {
    const shop = await shopWith({ rows: [GIFT] });
    const { placed } = await buy(shop, "cod");
    const id = placed.orderId;
    await shop.collect(id);
    await shop.refund(id, 10_000, { charges: [{ appId: "acme.charges", key: "gift_box" }] });
    await shop.run(`INSERT INTO order_returns (id, order_id, status, reason, actor_type, source) VALUES ('ret', '${id}', 'completed', 'Size', 'admin', 'admin')`);
    await shop.run(`INSERT INTO order_return_lines (id, return_id, order_id, order_item_id, inventory_tracked, requested_quantity, approved_quantity, received_quantity, untracked_quantity) VALUES ('ret_l', 'ret', '${id}', '${await shop.line(id)}', 0, 1, 1, 1, 1)`);
    expect((await getOrderDetails(shop.db, id))!.refundDue).toBe(500);
  });

  /** Units of the order's tea are back at the store. */
  async function backAgain(shop: Shop, id: string, units: number) {
    const ret = crypto.randomUUID();
    await shop.run(`INSERT INTO order_returns (id, order_id, status, reason, actor_type, source) VALUES ('${ret}', '${id}', 'completed', 'Size', 'admin', 'admin')`);
    await shop.run(`INSERT INTO order_return_lines (id, return_id, order_id, order_item_id, inventory_tracked, requested_quantity, approved_quantity, received_quantity, untracked_quantity) VALUES ('${ret}', '${ret}', '${id}', '${await shop.line(id)}', 0, ${units}, ${units}, ${units}, ${units})`);
  }
  const BOX = [{ appId: "acme.charges", key: "gift_box" }];

  // Each step: teas that come back, or a refund of one tea at so many taka, the box beside the first. The box is the box's: what is
  // owed for the teas is the same without it.
  it.each<[string, number, Array<{ back: number } | { tea: number }>, number]>([
    ["a tea back, ৳100 of it kept", 1, [{ back: 1 }, { tea: 400 }], 100],
    ["a kept tea at ৳400, another at ৳500, then three back", 4, [{ tea: 400 }, { tea: 500 }, { back: 3 }], 660],
    ["a kept tea at its price, three back, ৳660 for one", 4, [{ tea: 500 }, { back: 3 }, { tea: 660 }], 400],
    // The 60 above the second make up the 30, and are delivery for the rest.
    ["three back, then two teas, the first ৳30 short", 4, [{ back: 3 }, { tea: 470 }, { tea: 560 }], 500],
  ])("%s: the box refunded beside it changes nothing of what the goods are owed", async (_name, quantity, steps, owed) => {
    for (const box of [false, true]) {
      const shop = await shopWith({ rows: [GIFT] });
      const { placed: { orderId } } = await buy(shop, "cod", { items: [{ cartKey: "line:0", productId: "p_tea", variantId: "v_tea", quantity, price: 500 }] });
      await shop.collect(orderId);
      let named = !box;
      for (const step of steps) {
        if ("back" in step) { await backAgain(shop, orderId, step.back); continue; }
        await shop.refund(orderId, step.tea * 100 + (named ? 0 : 10_000), { lines: [{ orderItemId: await shop.line(orderId), quantity: 1 }], ...(named ? {} : { charges: BOX }) });
        named = true;
      }
      expect((await getOrderDetails(shop.db, orderId))!.refundDue, box ? "with the box" : "without it").toBe(owed);
    }
  });

  it("asks the cash fee of an advance that covers the goods but not the gift box, the same each time", async () => {
    const shop = await shopWith({ rows: [FEE, GIFT] });
    await checkoutDocument.write(shop.db, { checkoutMode: "all", partialPaymentEnabled: true, partialPaymentAmount: 560 });
    // 500 + 60 + 100, and 20 as ৳100 of it is cash at the door.
    const { quoted } = await buy(shop, "stripe");
    expect([quoted.totalMinor, quoted.due]).toMatchObject([68_000, { type: "deposit", nowMinor: 56_000, onDeliveryMinor: 12_000 }]);
    // An advance of all 660: no cash, no fee, whoever asks again.
    await checkoutDocument.write(shop.db, { checkoutMode: "all", partialPaymentEnabled: true, partialPaymentAmount: 660 });
    const whole = await buy(shop, "stripe");
    expect([whole.quoted.totalMinor, whole.quoted.due]).toMatchObject([66_000, { type: "full", nowMinor: 66_000 }]);
  });

  it("lets a charge be given back by name after a full refund of which the card's part failed", async () => {
    const shop = await shopWith({ rows: [GIFT] });
    const { placed: { orderId } } = await buy(shop, "stripe", await shop.giftCard(30_000));
    await processPaymentConfirmed(shop.db, { orderId, provider: "stripe", amountMinor: 36_000, currency: "BDT", providerRef: "pi_1", secondaryRef: "ch_1" });
    stripe.refund = "failed";
    await shop.refund(orderId, undefined).catch(() => undefined);
    stripe.refund = "succeeded";
    // ৳300 went back on the gift card; the card's ৳360, the box in it, did not.
    expect(await shop.order(orderId)).toMatchObject({ paid_amount_minor: 36_000 });
    expect((await shop.charges(orderId))[0]!.refunded).toBe(false);
    expect(await shop.refund(orderId, 10_000, { charges: BOX })).toMatchObject({ success: true });
    expect([(await shop.charges(orderId))[0]!.refunded, (await shop.order(orderId)).paid_amount_minor]).toEqual([true, 26_000]);
  });

  it("gives back only what is left of a charge of whose refund a part failed, however often it is asked", async () => {
    const shop = await shopWith({ rows: [GIFT, TIP], tax: { bps: 1_500 } });
    // 500 + 60 + 100 and 15% of each, and a tip of 30: 789. ৳729 on the gift card, ৳60 on the bank card.
    const { placed: { orderId } } = await buy(shop, "stripe", await shop.giftCard(72_900));
    await processPaymentConfirmed(shop.db, { orderId, provider: "stripe", amountMinor: 6_000, currency: "BDT", providerRef: "pi_1", secondaryRef: "ch_1" });
    const [box, tip] = [BOX, [{ appId: "acme.charges", key: "tip" }]];
    const read = async () => (await shop.charges(orderId)).map((charge) => [charge.refundedMinor, charge.refunded]);
    // The bank card is asked first and refuses its ৳60; the other ৳85 of box and tip go back: the box's, for the tip is the last.
    stripe.refund = "failed";
    await expect(shop.refund(orderId, 14_500, { charges: [...box, ...tip] })).rejects.toThrow("85");
    expect(await read()).toEqual([[8_500, false], [0, false]]);
    // Again, by the sum it cost: refused, and what is left is named.
    await expect(shop.refund(orderId, 11_500, { charges: box })).rejects.toMatchObject({ details: { reason: "charge_amount_mismatch", chargesMinor: 3_000 } });
    // Its rest and the tip, and the bank card refuses once more: 60 asked of it, nothing went.
    await expect(shop.refund(orderId, 6_000, { charges: [...box, ...tip] })).rejects.toThrow();
    expect(await read()).toEqual([[8_500, false], [0, false]]);
    stripe.refund = "succeeded";
    await shop.refund(orderId, 6_000, { charges: [...box, ...tip] });
    expect(await read()).toEqual([[11_500, true], [3_000, true]]);
    await expect(shop.refund(orderId, 3_000, { charges: box })).rejects.toMatchObject({ details: { reason: "charge_already_refunded" } });
    expect(await shop.order(orderId)).toMatchObject({ paid_amount_minor: 78_900 - 14_500 });
  });

  it.each([[60_000], [57_000], [62_000]])("stores as due what the payments say, tea and box refunded for %i while cash is still to come", async (amount) => {
    const shop = await shopWith({ rows: [GIFT] });
    // 1,500 + 60 + 100, ৳900 of it on a gift card.
    const { placed: { orderId } } = await buy(shop, "cod", { items: [{ cartKey: "line:0", productId: "p_tea", variantId: "v_tea", quantity: 3, price: 500 }], ...await shop.giftCard(90_000) });
    await updateOrderStatus(shop.db, orderId, "confirmed");
    await recordOrderFulfilment(shop.db, orderId, { kind: "ship", requestKey: "charges-due" }, { type: "admin", id: null });
    await backAgain(shop, orderId, 1);
    await shop.refund(orderId, amount, { lines: [{ orderItemId: await shop.line(orderId), quantity: 1 }], charges: BOX });
    const { total, ...ledger } = (await shop.db.select({ total: orders.totalAmountMinor, ...paymentLedgerTotalsSql(orderId) }).from(orders).where(eq(orders.id, orderId)).get())!;
    expect((await shop.order(orderId)).balance_due_minor).toBe(deriveOrderPaymentState({ totalAmountMinor: total, deferred: false, ledger }).balanceDueMinor);
  });

  it("asks a charge again with the order of a buyer who has his parcel after all, and gives it back again", async () => {
    const shop = await shopWith({ rows: [GIFT] });
    const { placed: { orderId } } = await buy(shop, "stripe");
    await processPaymentConfirmed(shop.db, { orderId, provider: "stripe", amountMinor: 66_000, currency: "BDT", providerRef: "pi_1", secondaryRef: "ch_1" });
    await updateOrderStatus(shop.db, orderId, "confirmed");
    await recordOrderFulfilment(shop.db, orderId, { kind: "ship", requestKey: "charges-send" }, { type: "admin", id: null });
    await shop.refund(orderId, undefined);
    expect((await shop.charges(orderId))[0]!.refunded).toBe(true);
    const [shipment] = await shop.db.all<{ id: string }>(sql`SELECT id FROM delivery_shipments WHERE order_id = ${orderId}`);
    await shop.run(`UPDATE delivery_shipments SET status = 'reconcile_required' WHERE id = '${shipment!.id}'`);
    await giveOrderItsLifeBack(shop.db, { orderId, shipmentId: shipment!.id, reportedStatus: "delivered", actorId: null });
    expect(await shop.order(orderId)).toMatchObject({ total_amount_minor: 66_000, balance_due_minor: 66_000 });
    expect((await shop.charges(orderId))[0]!.refunded).toBe(false);
    await recordOrderPayment(shop.db, { orderId, amountMinor: 66_000, via: "cash", recordedBy: "staff", requestKey: "charges-pay-again" });
    await shop.refund(orderId, 10_000, { charges: BOX });
    expect([(await shop.charges(orderId))[0]!.refunded, (await shop.order(orderId)).paid_amount_minor]).toEqual([true, 56_000]);
  });

  const STAFF = { customerName: "Rahim", customerPhone: "+8801712345601", customerEmail: null, notes: null, area: null, discountMinor: null, items: [{ productId: "p_tea", variantId: "v_tea", quantity: 1 }] };
  const SENT = { shippingAddress: "House 1, Road 2, Gulshan", city: "city_1", zone: "zone_1", shippingMinor: 6_000, shippingMethodId: "m_std" };

  it.each([
    ["a staff order, cash at the door", { channel: "admin" as const, ...SENT }, 58_000],
    ["an app's order, cash at the door", { channel: "app" as const, ...SENT }, 58_000],
    ["an app's order on an invoice", { channel: "app" as const, ...SENT, paymentMethod: "net_terms" as const, paymentTermsDays: 30 }, 56_000],
    ["an order already paid to the store", { channel: "admin" as const, ...SENT, paid: { via: "bank_transfer" as const } }, 56_000],
  ])("%s is quoted and placed with the charges that fit how it is paid", async (_name, input, total) => {
    const shop = await shopWith({ rows: [FEE] });
    const apps = await shop.staffApps();
    const quoted = await quoteManualOrderPlacement(shop.db, { ...STAFF, ...input } as never, { apps });
    expect([quoted.totalMinor, quoted.charges.map((charge) => charge.amountMinor)]).toEqual([total, total === 58_000 ? [2_000] : []]);
    // At another total than the one reviewed nothing is placed.
    const create = (expectedTotalMinor: number) => createManualOrder(shop.db, { ...STAFF, ...input, requestKey: crypto.randomUUID(), expectedTotalMinor } as never, "user:owner", { apps });
    await expect(create(total + 100)).rejects.toMatchObject({ code: "manual_order_total_changed" });
    const { response } = await create(total);
    expect(await shop.order(response.id)).toMatchObject({ total_amount_minor: total });
    expect(await shop.charges(response.id)).toHaveLength(total === 58_000 ? 1 : 0);
  });

  it("sells at the counter for the total its quote shows, the charge in it, with no cash-at-the-door fee", async () => {
    const shop = await shopWith({ rows: [FEE, GIFT] });
    const apps = await shop.staffApps();
    const [{ id: locationId }] = await shop.db.all<{ id: string }>(sql`SELECT id FROM inventory_locations WHERE is_default = 1`) as [{ id: string }];
    const sale = { ...STAFF, channel: "pos" as const, shippingMinor: 0, shippingAddress: null, city: null, zone: null };
    const quoted = await quoteManualOrderPlacement(shop.db, { ...sale, pointOfSale: { locationId, tenders: [] } } as never, { apps });
    expect([quoted.totalMinor, quoted.pointOfSale?.dueMinor, quoted.charges.map((charge) => charge.key)]).toEqual([60_000, 60_000, ["gift_box"]]);
    const sell = (amountMinor: number) => createManualOrder(shop.db, { ...sale, requestKey: crypto.randomUUID(), pointOfSale: { locationId, tenders: [{ via: "cash", amountMinor }] } } as never, "user:owner", { apps });
    // Only the goods' ৳500 on the counter: not sold.
    await expect(sell(50_000)).rejects.toThrow();
    expect(await shop.count("orders")).toBe(0);
    const { response } = await sell(60_000);
    // The route then takes the tenders, which cover it.
    expect(await shop.order(response.id)).toMatchObject({ total_amount_minor: 60_000, balance_due_minor: 60_000 });
    expect(await shop.charges(response.id)).toMatchObject([{ key: "gift_box", amountMinor: 10_000 }]);
  });

  it("keeps the order's charges, at their amounts, when staff change its items", async () => {
    const shop = await shopWith({ rows: [FEE], tax: { bps: 1_500 } });
    const { placed, row } = await buy(shop, "cod");
    await shop.settings([{ ...FEE, amountMinor: 9_000 }]);
    const draft = {
      expectedVersion: Number(row.version), customerName: "Buyer", customerPhone: PHONE, customerEmail: null, notes: null, discountMinor: null, ...SENT, area: null, shippingMethodId: undefined,
      items: [{ orderItemId: await shop.line(placed.orderId), productId: "p_tea", variantId: "v_tea", quantity: 2 }],
    };
    // 1,000 + 60 + 20 and 15% of each: 162.
    const preview = await previewManualOrderAmendment(shop.db, placed.orderId, draft as never);
    expect([preview.totalMinor, preview.charges]).toMatchObject([124_200, [{ key: "cash_fee", amountMinor: 2_000, taxMinor: 300 }]]);
    await confirmManualOrderAmendment(shop.db, placed.orderId, { ...draft, requestKey: crypto.randomUUID(), quoteFingerprint: preview.quoteFingerprint } as never, "owner");
    expect(await shop.order(placed.orderId)).toMatchObject({ total_amount_minor: 124_200, balance_due_minor: 124_200 });
    expect(await shop.sales()).toBe(124_200);
  });

  it("goes on without the charge when the app fails, and tells the merchant", async () => {
    const shop = await shopWith({ rows: [FEE] });
    await shop.settings([FEE], true);
    const { quoted, placed } = await buy(shop, "cod");
    expect(quoted.totalMinor).toBe(56_000);
    expect(await shop.charges(placed.orderId)).toEqual([]);
    expect(JSON.stringify(await listPluginLogs(shop.db, "acme.charges", {} as never))).toContain("checkout.charges");
  });
}
