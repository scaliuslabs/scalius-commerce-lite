// Codes an app gives out for a discount of the store (acme.vouchers), through the real order routes, the
// stale-checkout sweep and the store's own events, on D1, Turso and PostgreSQL
// (voucher-codes.d1.test.ts, voucher-codes.postgres-native.test.ts).
import { expect, it } from "vitest";
import { sql } from "drizzle-orm";
import { activatePlugin, getPluginInstallation, installPlugin } from "@scalius/core/modules/plugins";
import { getObjectRecordVersion, putObjectRecord } from "@scalius/core/modules/objects";
import { getPromotionOrderUsage } from "@scalius/core/modules/promotions";
import { parsePluginManifest } from "@scalius/shared/plugins";
import { openShop, type UnpaidCodeStore } from "../routes/storefront-orders/unpaid-code.scenario";
import { BUNDLED_PLUGINS } from "./bundled.gen";
import { PluginHost } from "./host";
import { manifest } from "./testing/apps/vouchers/src/index";
import { loadAppApi, pluginTestCtx } from "./testing/fixtures";

const APP = manifest.id;
const parsed = parsePluginManifest(manifest);
if (!parsed.ok) throw new Error("Invalid vouchers manifest");
const { objects } = parsed.manifest;
const CODE = "WIN-7K2";
const RINA = "+8801711000001";
const KARIM = "+8801711000002";

export function voucherCodeTests(open: () => Promise<UnpaidCodeStore> | UnpaidCodeStore): void {
  /** A shop with the store's 10% discount (its own code HOUSE) and an app that gave out `CODE` for it. */
  async function shopWithVoucher(limits: Parameters<Awaited<ReturnType<typeof openShop>>["code"]>[1] = {}) {
    await loadAppApi("orders.get");
    const shop = await openShop(await open());
    const { db, env } = shop;
    await shop.code("HOUSE", limits);
    await shop.run(`INSERT INTO "user" (id, name, email, email_verified, role, is_super_admin) VALUES ('owner', 'Owner', 'owner@shop.test', 1, 'admin', 1)`);
    const installed = await installPlugin(db, { manifest, source: "bundled", bundleSha256: BUNDLED_PLUGINS[APP]!.sha256, actorUserId: "owner" });
    await activatePlugin(db, APP, { actorUserId: "owner", expectedRevision: installed.revision });
    await putObjectRecord(db, APP, "vouchers", objects.vouchers!, CODE, { discount_id: shop.codeIds[0]! });
    return {
      ...shop,
      voucher: async () => (await getObjectRecordVersion(db, APP, "vouchers", CODE))?.data,
      uses: async () => (await getPromotionOrderUsage(db, shop.codeIds[0]!)).redemptionCount,
      orders: async () => Number((await db.all<{ n: number }>(sql`SELECT count(*) AS n FROM orders`))[0]!.n),
      /** The app hears what the store announced of this order under `topic`, `times` over. */
      async hear(topic: "order.expired" | "order.cancelled", orderId: string, times = 1) {
        const [row] = await db.all<{ id: string; data: string }>(sql`SELECT id, data FROM event_outbox WHERE topic = ${topic} AND resource_id = ${orderId}`);
        expect(row, `${topic} was announced`).toBeDefined();
        const event = { id: row!.id, topic, apiVersion: "2026-10", occurredAt: new Date().toISOString(), resource: { type: "order", id: orderId }, facts: JSON.parse(row!.data) as unknown };
        const host = new PluginHost({ env, ctx: pluginTestCtx(), db });
        for (let left = times; left > 0; left -= 1) {
          expect(await host.invokeEvent((await getPluginInstallation(db, APP))!, event as never)).toEqual({ ok: true, value: null, error: null });
        }
      },
    };
  }

  it("applies the store's discount, keeps the code on the order and counts it as the discount's use", async () => {
    const shop = await shopWithVoucher();
    const order = await shop.checkout(RINA, "win-7k2", "cod");
    expect(order).toMatchObject({ status: 201, discountMinor: 5_000 });
    expect(await shop.voucher()).toMatchObject({ used: true });
    expect(await shop.uses()).toBe(1);
    expect(await shop.db.all(sql`SELECT promotion_code AS code FROM promotion_redemptions`)).toEqual([{ code: CODE }]);
    expect(await getObjectRecordVersion(shop.db, APP, "taken", order.orderId!)).toMatchObject({ data: { code: CODE } });
    // Used up: the next buyer gets nothing off.
    expect(await shop.checkout(KARIM, CODE, "cod")).toMatchObject({ discountMinor: 0 });
  });

  it("gives one code to one of two buyers who send it at the same moment, and writes nothing for the other", async () => {
    const shop = await shopWithVoucher();
    const buyers = await Promise.all([shop.browse(RINA, CODE), shop.browse(KARIM, CODE)]);
    const answers = await Promise.all(buyers.map((buyer) => buyer.pay("cod")));
    expect(answers.map(({ discountMinor }) => discountMinor)).toEqual([5_000, 5_000]);
    expect(answers.filter(({ status }) => status === 201), JSON.stringify(answers)).toHaveLength(1);
    expect([await shop.orders(), await shop.uses()]).toEqual([1, 1]);
  });

  it("gives the code back when the checkout is never paid, once, and the next buyer has it", async () => {
    const shop = await shopWithVoucher({ maxRedemptions: 1 });
    const left = await shop.checkout(RINA, CODE);
    expect(left).toMatchObject({ status: 201, discountMinor: 5_000 });
    await shop.abandon(left);
    expect(await shop.sweep()).toMatchObject({ archived: 1, failed: 0 });
    await shop.hear("order.expired", left.orderId!);
    expect(await shop.voucher()).toMatchObject({ used: false });
    expect(await shop.checkout(KARIM, CODE, "cod")).toMatchObject({ status: 201, discountMinor: 5_000 });
    // The same event again: the code is Karim's now.
    await shop.hear("order.expired", left.orderId!, 2);
    expect(await shop.voucher()).toMatchObject({ used: true });
  });

  it("holds the discount's own limit, and leaves the store's own codes to the store", async () => {
    const shop = await shopWithVoucher({ maxRedemptions: 1 });
    expect(await shop.checkout(RINA, "HOUSE", "cod")).toMatchObject({ status: 201, discountMinor: 5_000 });
    // The one use is gone: the app's code finds the discount used up, and stays unused.
    expect(await shop.checkout(KARIM, CODE, "cod")).toMatchObject({ discountMinor: 0 });
    expect(await shop.voucher()).not.toMatchObject({ used: true });
    // A code of the store that is off is never turned on by an app that names it.
    const other = await shopWithVoucher();
    await other.run("UPDATE promotion_codes SET is_active = 0");
    await putObjectRecord(other.db, APP, "vouchers", objects.vouchers!, "HOUSE", { discount_id: other.codeIds[0]! });
    expect(await other.checkout(RINA, "HOUSE", "cod")).toMatchObject({ discountMinor: 0 });
  });

  it("refuses a use priced under rules the discount no longer has", async () => {
    const shop = await shopWithVoucher();
    const buyer = await shop.browse(RINA, CODE);
    await shop.run("UPDATE promotions SET revision = revision + 1");
    // Priced again under the rules it has now, the order goes; once they change again, a use priced under them is
    // refused by the database, though it is right in all else.
    expect(await buyer.pay("cod")).toMatchObject({ status: 201 });
    await shop.run("UPDATE promotions SET revision = revision + 1");
    const used = "promotion_id, order_id, customer_id, promotion_revision, promotion_code, currency_code, discount_amount_minor";
    await expect((async () => shop.run(`INSERT INTO promotion_redemptions (id, ${used}) SELECT 'red_1', ${used} FROM promotion_redemptions`))()).rejects.toThrow(/PROMOTION_REDEMPTION_NOT_ELIGIBLE/);
    const columns = "order_id, order_item_id, promotion_id, effect_id, evaluator_version, method, promotion_name, promotion_code, effect_kind, target, currency_code, base_amount_minor, quantity";
    await expect((async () => shop.run(`INSERT INTO order_discount_allocations (id, promotion_revision, discount_amount_minor, ${columns})
      SELECT 'alloc_1', promotion_revision - 1, 1, ${columns} FROM order_discount_allocations`))()).rejects.toThrow(/ORDER_DISCOUNT_ALLOCATION_REFERENCE_MISMATCH/);
  });
}
