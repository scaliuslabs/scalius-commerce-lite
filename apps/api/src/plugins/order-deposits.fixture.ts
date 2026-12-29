// Deposits an app asks for (`checkout.deposit`), through the real checkout,
// payment, refund and sweep code, on D1 and PostgreSQL
// (order-deposits.d1.test.ts, order-deposits.postgres-native.test.ts).
//
// The store of order-charges.fixture.ts: one tea at ৳500, delivery ৳60, whole
// taka. The amounts were worked out by hand, in poisha.
import { eq, sql } from "drizzle-orm";
import { expect, it } from "vitest";
import { createCourierProviders, getDeliveryProviderReadinessSummary } from "@scalius/core/modules/delivery";
import { createDigitalAsset, importLicenceKeys } from "@scalius/core/modules/digital";
import { autoFulfilOrder, bulkShipOrders, processCodAction } from "@scalius/core/modules/fulfilment";
import { archiveStaleIncompleteOrders, orderActionFactsSelection, orderActionsFromFacts, updateOrderStatus } from "@scalius/core/modules/orders";
import { orders } from "@scalius/database/schema";
import { listPluginLogs, writePluginSettings } from "@scalius/core/modules/plugins";
import { BUILT_IN_PAYMENT_PROVIDERS, processPaymentConfirmed, recordOrderPayment, refundLatePayment } from "@scalius/core/modules/payments";
import { checkoutDocument } from "@scalius/core/modules/settings";
import { takesCashAtDoor } from "@scalius/shared/order-admin-actions";
import { orderAsksFor, resolvePaymentSessionPolicy, type PaymentSessionOrder } from "../routes/payment/payment-session-policy";
import { UNPAID_CODE_ENV, type UnpaidCodeStore } from "../routes/storefront-orders/unpaid-code.scenario";
import { chargeStores } from "./order-charges.fixture";
import { PLUGIN_TEST_CREDENTIAL_KEY } from "./testing/fixtures";

const answer = (deposit: Record<string, unknown> | null) => ({ answer: JSON.stringify({ deposit }) });
const THIRTY = { "acme.deposits": answer({ percent: 30 }) };
/** 30% of ৳560. */
const NOW = 16_800;
const LATER = 39_200;

export function orderDepositTests(open: () => Promise<UnpaidCodeStore> | UnpaidCodeStore): void {
  const { shopWith, buy } = chargeStores(open);
  type Shop = Awaited<ReturnType<typeof shopWith>>;

  const plan = async (shop: Shop, id: string) => (await shop.db.all<Record<string, unknown>>(sql`SELECT status, rest, deposit_amount_minor AS now, balance_due_minor AS later FROM payment_plans WHERE order_id = ${id}`))[0] ?? null;
  const money = async (shop: Shop, id: string) => {
    const row = await shop.order(id);
    return { status: row.status, payment: row.payment_status, paid: row.paid_amount_minor, due: row.balance_due_minor };
  };
  async function sessionOrder(shop: Shop, id: string, types: PaymentSessionOrder["fulfillmentTypes"] = ["ship"]): Promise<PaymentSessionOrder> {
    const row = await shop.order(id);
    return {
      id, totalAmountMinor: Number(row.total_amount_minor), currencyCode: String(row.currency_code), currencyDecimalPlaces: Number(row.currency_decimal_places), status: String(row.status),
      paymentStatus: String(row.payment_status), paidAmountMinor: Number(row.paid_amount_minor), balanceDueMinor: Number(row.balance_due_minor), deletedAt: null, fulfillmentTypes: types,
    };
  }
  /** What the payment page asks now. */
  const policy = async (shop: Shop, id: string) => resolvePaymentSessionPolicy(shop.db, await sessionOrder(shop, id), {}, undefined, undefined, async () => "BDT");
  const asks = async (shop: Shop, id: string) => {
    const { paymentType, chargeAmountMinor } = await policy(shop, id);
    return [paymentType, chargeAmountMinor];
  };
  const pays = (shop: Shop, id: string, amountMinor: number, ref: string, paymentType?: "deposit" | "balance" | "full") =>
    processPaymentConfirmed(shop.db, { orderId: id, provider: "stripe", amountMinor, currency: "BDT", ...(paymentType ? { paymentType } : {}), providerRef: ref, secondaryRef: `ch_${ref}` });
  /** Money the order does not owe is recorded, and goes back to the buyer as the payment drain sends it. */
  const givesBack = async (shop: Shop, orderId: string, landed: Awaited<ReturnType<typeof pays>>) => {
    expect(landed).toMatchObject({ success: true, latePayment: { paymentId: expect.any(String) } });
    expect(await refundLatePayment(shop.db, { orderId, paymentId: landed.latePayment!.paymentId }, { encryptionKey: UNPAID_CODE_ENV.CREDENTIAL_ENCRYPTION_KEY, providers: BUILT_IN_PAYMENT_PROVIDERS })).toMatchObject({ status: "refunded" });
  };
  const change = async (shop: Shop, settings: Record<string, unknown>, id = "acme.deposits") => {
    const [row] = await shop.db.all<{ revision: number }>(sql`SELECT revision FROM plugin_installations WHERE plugin_id = ${id}`);
    await writePluginSettings(shop.db, id, settings, { expectedRevision: Number(row!.revision), credentialEncryptionKey: PLUGIN_TEST_CREDENTIAL_KEY });
  };

  const cases: Array<[string, Parameters<typeof shopWith>[0], { now: number; onDelivery?: number; later?: number; asked?: boolean }]> = [
    ["a share: 30% of 560", { apps: THIRTY }, { now: NOW, later: LATER }],
    ["an amount", { apps: { "acme.deposits": answer({ amountMinor: 10_000 }) } }, { now: 10_000, later: 46_000 }],
    ["an amount in the store's currency, which this cart is in", { apps: { "acme.deposits": answer({ amountMinor: 10_000, currency: "store" }) } }, { now: 10_000, later: 46_000 }],
    ["25% of all of it, a tip and tax included: 674 → 168.50, half up to whole taka", { rows: [{ key: "tip", title: "Tip", amountMinor: 3_000, taxable: false }], tax: { bps: 1_500 }, apps: { "acme.deposits": answer({ percent: 25 }) } }, { now: 16_900, later: 50_500 }],
    ["a share too small for whole taka is still something", { apps: { "acme.deposits": answer({ percent: 0.01 }) } }, { now: 100, later: 55_900 }],
    ["the whole total or more is paid now", { apps: { "acme.deposits": answer({ amountMinor: 56_000 }) } }, { now: 56_000, asked: true }],
    ["all of it", { apps: { "acme.deposits": answer({ percent: 100 }) } }, { now: 56_000, asked: true }],
    ["no deposit", { apps: { "acme.deposits": answer(null) } }, { now: 56_000 }],
    ["two apps: the larger one meets both", { apps: { ...THIRTY, "acme.deposits-strict": answer({ amountMinor: 20_000 }) } }, { now: 20_000, later: 36_000 }],
    ["two apps, the other way round", { apps: { "acme.deposits": answer({ amountMinor: 5_000 }), "acme.deposits-strict": answer({ percent: 30 }) } }, { now: NOW, later: LATER }],
    ["an app that fails is left out", { apps: { "acme.deposits": { ...answer({ percent: 30 }), fail: true } } }, { now: 56_000 }],
    ["an app that answers nonsense is left out", { apps: { "acme.deposits": answer({ percent: 140 }) } }, { now: 56_000 }],
    ["a negative amount is nonsense", { apps: { "acme.deposits": answer({ amountMinor: -5 }) } }, { now: 56_000 }],
  ];
  it.each(cases)("%s", async (_name, options, { now, onDelivery = 0, later = 0, asked = later > 0 }) => {
    const shop = await shopWith(options);
    const { quoted, placed } = await buy(shop, "stripe");
    expect(quoted.due).toMatchObject({ type: later > 0 ? "deposit" : "full", nowMinor: now, onDeliveryMinor: onDelivery, laterMinor: later });
    // An app that asks is paid now: no cash at the door, however much it asks.
    expect(quoted.allowedPaymentMethods).toEqual(asked ? ["stripe"] : ["cod", "stripe"]);
    expect(await plan(shop, placed.orderId)).toEqual(asked ? { status: later > 0 ? "pending" : "completed", rest: "later", now, later } : null);
    expect(await asks(shop, placed.orderId)).toEqual([later > 0 ? "deposit" : "full", now]);
  });

  it("stops checkout when an app that must answer cannot, and says so in its log", async () => {
    const shop = await shopWith({ apps: { "acme.deposits-strict": answer({ percent: 30 }) } });
    const buyer = shop.browse();
    const quoted = await buyer.quote("stripe");
    await change(shop, { ...answer(null), fail: true }, "acme.deposits-strict");
    expect(await buyer.place(quoted, "stripe")).toMatchObject({ status: 400 });
    expect(await shop.count("orders")).toBe(0);
    expect(JSON.stringify(await listPluginLogs(shop.db, "acme.deposits-strict", {} as never))).toContain("checkout.deposit");
  });

  it("refuses an order whose deposit moved since the buyer read it, and cash for one that takes a deposit", async () => {
    const shop = await shopWith({ apps: THIRTY });
    const buyer = shop.browse();
    const quoted = await buyer.quote("stripe");
    await change(shop, answer({ percent: 60 }));
    expect(await buyer.place(quoted, "stripe")).toMatchObject({ status: 409, code: "storefront_checkout_quote_conflict" });
    const again = await buyer.quote("stripe");
    expect(again.due.nowMinor).toBe(33_600);
    expect((await buyer.place(again, "cod")).status).toBe(400);
    expect(await shop.count("orders")).toBe(0);
    expect((await buyer.place(again, "stripe")).status).toBe(201);
  });

  it("asks for the store's own advance when no app asks, and for the app's deposit instead of it when one does", async () => {
    const shop = await shopWith({ apps: { "acme.deposits": answer(null) } });
    await checkoutDocument.write(shop.db, { checkoutMode: "all", partialPaymentEnabled: true, partialPaymentAmount: 200 });
    const flat = await buy(shop, "stripe");
    expect(flat.quoted.due).toMatchObject({ type: "deposit", nowMinor: 20_000, onDeliveryMinor: 36_000, laterMinor: 0 });
    await change(shop, answer({ percent: 30 }));
    const app = await buy(shop, "stripe");
    expect(app.quoted.due).toMatchObject({ type: "deposit", nowMinor: NOW, onDeliveryMinor: 0, laterMinor: LATER });
    expect(await asks(shop, app.placed.orderId)).toEqual(["deposit", NOW]);
  });

  it("asks for all of it now when the app asks for all of it, whatever the store's own advance says then", async () => {
    const shop = await shopWith({ apps: { "acme.deposits": answer({ percent: 100 }) } });
    await checkoutDocument.write(shop.db, { checkoutMode: "all", partialPaymentEnabled: true, partialPaymentAmount: 200 });
    const buyer = shop.browse();
    const quoted = await buyer.quote("stripe");
    expect(quoted.due).toMatchObject({ type: "full", nowMinor: 56_000, onDeliveryMinor: 0, laterMinor: 0 });
    expect((await buyer.place(quoted, "cod")).status).toBe(400);
    const { orderId } = await buyer.place(quoted, "stripe");
    expect(await asks(shop, orderId)).toEqual(["full", 56_000]);
    expect(await pays(shop, orderId, 56_000, `all_${orderId}`)).toMatchObject({ success: true, paymentType: "full" });
    expect(await money(shop, orderId)).toEqual({ status: "pending", payment: "paid", paid: 56_000, due: 0 });
  });

  it.each([["the store takes cash", false], ["the store asks its own advance", true]])("leaves nothing to cash beside a gift card of one taka when an app asks for a deposit and %s", async (_name, partialPaymentEnabled) => {
    const shop = await shopWith({ apps: THIRTY });
    await checkoutDocument.write(shop.db, { checkoutMode: "all", partialPaymentEnabled, partialPaymentAmount: 200 });
    const buyer = shop.browse(await shop.giftCard(100));
    const quoted = await buyer.quote("stripe");
    expect(quoted.due).toMatchObject({ type: "balance", nowMinor: 55_900, onDeliveryMinor: 0, laterMinor: 0 });
    expect(quoted.allowedPaymentMethods).toEqual(["stripe"]);
    expect((await buyer.place(quoted, "cod")).status).toBe(400);
    const { orderId } = await buyer.place(quoted, "stripe");
    expect(await asks(shop, orderId)).toEqual(["balance", 55_900]);
  });

  it("takes no deposit beside a gift card: the card pays first and the rest is paid now", async () => {
    const shop = await shopWith({ apps: THIRTY });
    const { quoted, placed } = await buy(shop, "stripe", await shop.giftCard(10_000));
    expect(quoted.due).toMatchObject({ type: "balance", nowMinor: 46_000, laterMinor: 0 });
    expect(await plan(shop, placed.orderId)).toBeNull();
    expect(await asks(shop, placed.orderId)).toEqual(["balance", 46_000]);
  });

  /** An order whose deposit is paid. */
  async function deposited(extra: Record<string, unknown> = {}) {
    const shop = await shopWith({ apps: THIRTY });
    const { placed: { orderId } } = await buy(shop, "stripe", extra);
    expect(await pays(shop, orderId, NOW, `dep_${orderId}`)).toMatchObject({ success: true, paymentType: "deposit" });
    return { shop, orderId };
  }

  it("places the order with its deposit, whatever the app says by then, and leaves the rest as a plain balance no courier collects", async () => {
    const shop = await shopWith({ apps: THIRTY });
    const { placed: { orderId } } = await buy(shop, "stripe");
    expect(await money(shop, orderId)).toMatchObject({ status: "incomplete", payment: "unpaid", due: 56_000 });
    expect(await orderAsksFor(shop.db, await sessionOrder(shop, orderId))).toEqual({ nowMinor: NOW, laterMinor: LATER, inCash: false });
    await change(shop, answer({ percent: 90 }));
    expect(await asks(shop, orderId)).toEqual(["deposit", NOW]);

    expect(await pays(shop, orderId, NOW, "dep")).toMatchObject({ success: true, paymentType: "deposit" });
    // Its message comes twice, and once more late: one payment.
    for (let time = 0; time < 2; time += 1) expect(await pays(shop, orderId, NOW, "dep")).toMatchObject({ success: true, alreadyProcessed: true });
    expect(await money(shop, orderId)).toEqual({ status: "pending", payment: "partial", paid: NOW, due: LATER });
    const status = String((await plan(shop, orderId))!.status);
    expect(status).toBe("completed");
    expect(takesCashAtDoor({ paymentMethod: "stripe", paymentPlanStatus: status })).toBe(false);

    expect(await asks(shop, orderId)).toEqual(["balance", LATER]);
    expect(await pays(shop, orderId, LATER, "rest")).toMatchObject({ success: true, paymentType: "balance" });
    expect(await money(shop, orderId)).toEqual({ status: "pending", payment: "paid", paid: 56_000, due: 0 });
    // One payment more than it costs goes back.
    await givesBack(shop, orderId, await pays(shop, orderId, LATER, "again"));
    expect(await money(shop, orderId)).toMatchObject({ payment: "paid", paid: 56_000, due: 0 });
  });

  const collects = (shop: Shop, orderId: string, amountMinor: number) => processCodAction(shop.db, orderId, { action: "collected", collectedBy: "Rider", collectedAmountMinor: amountMinor });
  /** Books a courier; the cash its rider is told to collect, or why the order is not sent. */
  const courierCollects = async (shop: Shop, orderId: string, sendUnpaid?: true) => {
    const told: number[] = [];
    const couriers = createCourierProviders([{
      id: "acme.parcel:parcel", label: "Parcel", countries: ["BD"], bookingOptions: [], trackingUrl: (trackingId) => `https://parcel.test/t/${trackingId}`,
      setup: async (provider) => ({ settings: {}, readiness: getDeliveryProviderReadinessSummary({ type: provider.type, activationBlockers: [], isActive: provider.isActive }) }),
      createShipment: async (input) => {
        told.push(input.codAmountMinor);
        return { externalId: `X-${orderId}`, trackingId: null, status: "pending", rawStatus: "Pending", chargeMinor: null, label: null };
      },
      trackShipment: async () => ({ status: "in_transit", rawStatus: "In transit", updatedAt: "2026-01-01T00:00:00.000Z" }),
      testConnection: async () => ({ ok: true, message: "" }),
    }]);
    if (await shop.count("delivery_providers") === 0) await shop.run("INSERT INTO delivery_providers (id, name, type, is_active, credentials, config) VALUES ('prov_parcel', 'Parcel', 'acme.parcel:parcel', 1, '{}', '{}')");
    const [booked] = await bulkShipOrders(shop.db, [orderId], "prov_parcel", sendUnpaid ? { sendUnpaid } : {}, undefined, couriers);
    return booked!.success ? told : booked!.code;
  };

  it("lets the courier collect the rest once staff switched it to cash, and books it as any cash order", async () => {
    const { shop, orderId } = await deposited();
    await updateOrderStatus(shop.db, orderId, "confirmed");
    // Until then the parcel is not sent with money still owed.
    expect(await courierCollects(shop, orderId)).toBe("money_due");
    await processCodAction(shop.db, orderId, { action: "start" });
    expect(await courierCollects(shop, orderId)).toEqual([LATER]);
    await collects(shop, orderId, LATER);
    expect(await money(shop, orderId)).toEqual({ status: "delivered", payment: "paid", paid: 56_000, due: 0 });
  });

  it("records no cash on an order whose rest is paid later and was never switched to cash", async () => {
    const { shop, orderId } = await deposited();
    await updateOrderStatus(shop.db, orderId, "confirmed");
    // Staff send it all the same: the rider asks for nothing.
    expect(await courierCollects(shop, orderId, true)).toEqual([0]);
    await expect(collects(shop, orderId, LATER)).rejects.toThrow();
    const [facts] = await shop.db.select({ ...orderActionFactsSelection(), version: orders.version }).from(orders).where(eq(orders.id, orderId));
    expect(orderActionsFromFacts(facts as never).cod.collect).toMatchObject({ available: false });
    expect(await money(shop, orderId)).toMatchObject({ payment: "partial", paid: NOW, due: LATER });
  });

  it("keeps the store's own advance: the courier collects its rest, and cash he brings beside an online payment is still recorded", async () => {
    const advance = async () => {
      const shop = await shopWith({ apps: { "acme.deposits": answer(null) } });
      await checkoutDocument.write(shop.db, { checkoutMode: "all", partialPaymentEnabled: true, partialPaymentAmount: 200 });
      const { placed: { orderId } } = await buy(shop, "stripe");
      expect(await asks(shop, orderId)).toEqual(["deposit", 20_000]);
      // As the payment's start writes it (payment-plan-session.ts).
      await shop.run(`INSERT INTO payment_plans (id, order_id, total_amount_minor, deposit_amount_minor, balance_due_minor, status) VALUES ('plan_adv_${orderId}', '${orderId}', 56000, 20000, 36000, 'pending')`);
      expect(await pays(shop, orderId, 20_000, `adv_${orderId}`)).toMatchObject({ success: true, paymentType: "deposit" });
      await updateOrderStatus(shop.db, orderId, "confirmed");
      expect(await courierCollects(shop, orderId)).toEqual([36_000]);
      return { shop, orderId };
    };
    const cash = await advance();
    await collects(cash.shop, cash.orderId, 36_000);
    expect(await money(cash.shop, cash.orderId)).toEqual({ status: "delivered", payment: "paid", paid: 56_000, due: 0 });
    const online = await advance();
    expect(await pays(online.shop, online.orderId, 36_000, `rest_${online.orderId}`)).toMatchObject({ success: true });
    const [facts] = await online.shop.db.select({ ...orderActionFactsSelection(), version: orders.version }).from(orders).where(eq(orders.id, online.orderId));
    expect(orderActionsFromFacts(facts as never).cod.collect).toMatchObject({ available: true });
  });

  it("takes the rest in two parts, one by hand and one online", async () => {
    const { shop, orderId } = await deposited();
    await recordOrderPayment(shop.db, { orderId, amountMinor: 9_200, via: "bank_transfer", reference: "TRX-1", recordedBy: "owner", requestKey: `part-${orderId}` });
    expect(await money(shop, orderId)).toMatchObject({ payment: "partial", paid: 26_000, due: 30_000 });
    expect(await asks(shop, orderId)).toEqual(["balance", 30_000]);
    expect(await pays(shop, orderId, 30_000, "rest2")).toMatchObject({ success: true, paymentType: "balance" });
    expect(await money(shop, orderId)).toMatchObject({ payment: "paid", due: 0 });
  });

  it("credits one of two payments of the rest that land at the same moment, and gives the other back", async () => {
    const { shop, orderId } = await deposited();
    const landed = await Promise.all(["one", "two"].map((ref) => pays(shop, orderId, LATER, ref)));
    expect(landed.every((each) => each.success)).toBe(true);
    const [late, ...others] = landed.filter((each) => each.latePayment);
    expect(others).toEqual([]);
    await givesBack(shop, orderId, late!);
    expect(await money(shop, orderId)).toEqual({ status: "pending", payment: "paid", paid: 56_000, due: 0 });
  });

  it("credits a deposit once when its message arrives twice at the same moment", async () => {
    const shop = await shopWith({ apps: THIRTY });
    const { placed: { orderId } } = await buy(shop, "stripe");
    await Promise.all([1, 2].map(() => pays(shop, orderId, NOW, "dep")));
    expect(await money(shop, orderId)).toEqual({ status: "pending", payment: "partial", paid: NOW, due: LATER });
    expect(await shop.count(`order_payments WHERE order_id = '${orderId}' AND status = 'succeeded'`)).toBe(1);
  });

  it("gives a cancelled booking its deposit back, and no more", async () => {
    const { shop, orderId } = await deposited();
    await shop.refund(orderId, undefined);
    const after = await shop.order(orderId);
    expect([after.paid_amount_minor, after.payment_status]).toEqual([0, "refunded"]);
    // Asked again, there is nothing left to give.
    expect(await shop.refund(orderId, undefined)).toMatchObject({ amountMinor: 0 });
    expect(await shop.count(`order_payments WHERE order_id = '${orderId}' AND payment_type = 'refund'`)).toBe(1);
  });

  it("lets an order go whose deposit never came, and gives back a deposit that comes after", async () => {
    const shop = await shopWith({ apps: THIRTY });
    const { placed: { orderId } } = await buy(shop, "stripe");
    await shop.run(`UPDATE orders SET created_at = created_at - 864000, updated_at = updated_at - 864000 WHERE id = '${orderId}'`);
    await archiveStaleIncompleteOrders(shop.db, Math.floor(Date.now() / 1000) - 3_600);
    expect(await money(shop, orderId)).toMatchObject({ status: "cancelled", paid: 0 });
    expect(await plan(shop, orderId)).toMatchObject({ status: "cancelled" });
    await givesBack(shop, orderId, await pays(shop, orderId, NOW, "late"));
    expect(await money(shop, orderId)).toMatchObject({ status: "cancelled", paid: 0 });
  });

  it("takes a deposit for a service nobody delivers and for a download, which waits until all of it is paid", async () => {
    const shop = await shopWith({ apps: { "acme.deposits": answer({ percent: 50 }) } });
    await shop.run(`INSERT INTO products (id, name, slug, price_minor, is_active) VALUES ('p_book', 'Photo session', 'photo-session', 40000, 1), ('p_file', 'Pattern', 'pattern', 20000, 1)`);
    await shop.run(`INSERT INTO product_variants (id, product_id, sku, price_minor, stock, is_default, track_inventory, fulfillment_kind) VALUES ('v_book', 'p_book', 'BOOK', 40000, 0, 1, 0, 'service'), ('v_file', 'p_file', 'FILE', 20000, 0, 1, 0, 'digital')`);
    const { asset } = await createDigitalAsset(shop.db, undefined, "p_file", { kind: "licence_keys", variantId: "v_file" });
    await importLicenceKeys(shop.db, { assetId: asset.id, keys: ["KEY-1"], requestKey: crypto.randomUUID(), credentialKey: UNPAID_CODE_ENV.CREDENTIAL_ENCRYPTION_KEY });
    const item = (productId: string, variantId: string, price: number) => ({ cartKey: `line:${variantId}`, productId, variantId, quantity: 1, price });
    const nothingShips = { city: undefined, zone: undefined, shippingMethodId: undefined, shippingAddress: undefined };
    const service = await buy(shop, "stripe", { ...nothingShips, items: [item("p_book", "v_book", 400)] });
    expect(service.quoted.due).toMatchObject({ type: "deposit", nowMinor: 20_000, laterMinor: 20_000 });
    const file = await buy(shop, "stripe", { ...nothingShips, items: [item("p_file", "v_file", 200)] });
    expect(file.quoted.due).toMatchObject({ type: "deposit", nowMinor: 10_000, laterMinor: 10_000 });
    await pays(shop, file.placed.orderId, 10_000, "half");
    expect(await autoFulfilOrder(shop.db, file.placed.orderId)).toMatchObject({ fulfilledTypes: [], delivered: false });
    expect(await asks(shop, file.placed.orderId)).toEqual(["balance", 10_000]);
  });
}
