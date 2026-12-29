// An app changes its own answer on a placed order: the rentals example through
// the real checkout, payment and stable API, on D1 and PostgreSQL
// (order-line-answers.d1.test.ts, order-line-answers.postgres-native.test.ts).
import { sql } from "drizzle-orm";
import { expect, it } from "vitest";
import { eraseCustomer } from "@scalius/core/modules/customers";
import { recordOrderFulfilment } from "@scalius/core/modules/fulfilment";
import { findOrderMessageContext } from "@scalius/core/modules/notifications";
import { changeOrderLineAnswers, issueInvoice, listOrderTimeline, updateOrderStatus } from "@scalius/core/modules/orders";
import { processPaymentConfirmed } from "@scalius/core/modules/payments";
import { editOrderItems } from "@scalius/core/testing";
import { businessDocument } from "@scalius/core/modules/settings";
import { readOrderRepresentations } from "../events/representations";
import { UNPAID_CODE_ENV, type UnpaidCodeStore } from "../routes/storefront-orders/unpaid-code.scenario";
import { callPluginOperation } from "./api-call";
import { chargeStores } from "./order-charges.fixture";
import { setPluginCustomFieldValues } from "./custom-fields";
import { manifest } from "../../../../packages/plugin-sdk/examples/rentals/src/index";
import { pluginTestCtx } from "./testing/fixtures";

const day = (n: number) => `2027-01-${String(n).padStart(2, "0")}`;
const rent = (from: number, to: number, extra: Array<{ key: string; value: string }> = []) => ({
  items: [{ cartKey: "line:0", productId: "p_tea", variantId: "v_tea", quantity: 1, price: 500 * (to - from), properties: [{ key: "acme.rentals.from", value: day(from) }, { key: "acme.rentals.to", value: day(to) }, ...extra] }],
});

export function orderLineAnswerTests(open: () => Promise<UnpaidCodeStore> | UnpaidCodeStore): void {
  const { shopWith, buy } = chargeStores(open);
  type Shop = Awaited<ReturnType<typeof shopWith>>;

  async function rented(options: Parameters<typeof shopWith>[0] = {}) {
    const shop = await shopWith({ ...options, apps: { "acme.rentals": {}, ...options.apps } });
    await setPluginCustomFieldValues(shop.db, "acme.rentals", manifest.customFields as never, "product", "p_tea", { deposit_percent: 25 });
    // 3 days × ৳500 + ৳60 = ৳1,560; a quarter now.
    const { quoted, placed } = await buy(shop, "stripe", rent(10, 13));
    if (!options.rows) expect(quoted.due).toMatchObject({ type: "deposit", nowMinor: 39_000, laterMinor: 117_000 });
    await processPaymentConfirmed(shop.db, { orderId: placed.orderId, provider: "stripe", amountMinor: quoted.due.nowMinor, currency: "BDT", providerRef: `dep_${placed.orderId}`, secondaryRef: `ch_${placed.orderId}` });
    return { shop, orderId: placed.orderId, lineId: await shop.line(placed.orderId) };
  }
  const read = async (shop: Shop, orderId: string) => (await readOrderRepresentations(shop.db, [orderId]))[0]!;
  const answers = async (shop: Shop, orderId: string) => Object.fromEntries((await read(shop, orderId)).lines[0]!.properties.map((entry) => [entry.key, entry.value]));
  async function change(shop: Shop, orderId: string, lineId: string, inputs: Record<string, string | null>, more: { revision?: number; app?: string; key?: string } = {}) {
    return callPluginOperation({
      pluginId: more.app ?? "acme.rentals", version: "0.1.0", operationId: "orders.update_line_inputs", db: shop.db, env: shop.env, ctx: pluginTestCtx(),
      input: { path: { id: orderId, lineId }, body: { expectedRevision: more.revision ?? Number((await shop.order(orderId)).version), inputs }, idempotencyKey: more.key ?? `move-${crypto.randomUUID()}` },
    });
  }

  it("moves a part-paid booking to other days at the same price, says so everywhere, and touches no money or stock", async () => {
    const { shop, orderId, lineId } = await rented();
    const before = await shop.order(orderId);
    const stock = async () => (await shop.db.all(sql`SELECT stock, reserved_stock FROM product_variants WHERE id = 'v_tea'`))[0];
    const held = await stock();
    await shop.run("INSERT INTO event_demand (filter) VALUES ('order.updated') ON CONFLICT DO NOTHING");
    const heard = async () => Number((await shop.db.all<{ n: number }>(sql`SELECT COUNT(*) AS n FROM event_outbox WHERE topic = 'order.updated' AND resource_id = ${orderId}`))[0]!.n);
    const heardBefore = await heard();
    const moved = await change(shop, orderId, lineId, { from: day(20), to: day(23) }, { key: "move-one-1" });
    expect(moved, JSON.stringify(moved)).toMatchObject({ ok: true, status: 200 });
    expect(await answers(shop, orderId)).toMatchObject({ "acme.rentals.from": day(20), "acme.rentals.to": day(23) });

    const after = await shop.order(orderId);
    expect({ ...after, version: 0, updated_at: 0 }).toEqual({ ...before, version: 0, updated_at: 0 });
    expect(Number(after.version)).toBe(Number(before.version) + 1);
    expect(await stock()).toEqual(held);
    expect(await heard()).toBe(heardBefore + 1);
    // The message and the page read the new days, and what was sold stays on record.
    const message = await findOrderMessageContext({ orderId, type: "order_confirmed", data: {} } as never, shop.db);
    expect(JSON.stringify(message!.facts)).toContain(day(20));
    expect(JSON.stringify(message!.facts)).not.toContain(day(10));
    expect(String((await shop.db.all<{ sold: string }>(sql`SELECT properties AS sold FROM order_items WHERE id = ${lineId}`))[0]!.sold)).toContain(day(10));
    // The history names the app, the old answer and the new one.
    const line = (await listOrderTimeline(shop.db, orderId, "owner")).find((event) => event.kind === "details_edited");
    expect(line).toMatchObject({ actorId: "app:acme.rentals", data: { answers: [{ label: "From", from: day(10), to: day(20) }, { label: "To", from: day(13), to: day(23) }] } });

    // The same request again, and the same answers under an old revision, change nothing.
    expect(await change(shop, orderId, lineId, { from: day(20), to: day(23) }, { key: "move-one-1", revision: Number(before.version) })).toMatchObject({ ok: true });
    expect(await change(shop, orderId, lineId, { from: day(20) }, { revision: Number(before.version) })).toMatchObject({ ok: true });
    expect(Number((await shop.order(orderId)).version)).toBe(Number(after.version));
  });

  it("refuses an answer that would cost otherwise, is malformed, or is not the app's own", async () => {
    const { shop, orderId, lineId } = await rented({ rows: [{ key: "tip", title: "Tip", amountMinor: 3_000, taxable: false }] });
    const refused = (inputs: Record<string, string | null>, more?: Parameters<typeof change>[4]) => change(shop, orderId, lineId, inputs, more);
    expect(await refused({ to: day(14) })).toMatchObject({ ok: false, status: 409, error: { code: "line_input_changes_price" } });
    expect(await refused({ from: "2027-01-10 or later" })).toMatchObject({ ok: false, status: 400, error: { code: "validation_error" } });
    expect(await refused({ colour: "red" })).toMatchObject({ ok: false, status: 400 });
    expect(await refused({ from: day(11) }, { revision: 1 })).toMatchObject({ ok: false, status: 409, error: { code: "order_revision_conflict" } });
    expect(await change(shop, orderId, "item_of_nobody", { from: day(11) })).toMatchObject({ ok: false, status: 404 });
    expect(await answers(shop, orderId)).toMatchObject({ "acme.rentals.from": day(10), "acme.rentals.to": day(13) });
  });

  it("never lets another app reach these answers, though it may edit orders as well", async () => {
    const { shop, orderId, lineId } = await rented({ apps: { "acme.subscriptions": {} } });
    const other = (operationId: string, input: Record<string, unknown>) => callPluginOperation({
      pluginId: "acme.subscriptions", version: "1.0.0", operationId, db: shop.db, env: shop.env, ctx: pluginTestCtx(), input: { path: { id: orderId, lineId }, ...input },
    });
    const revision = async () => Number((await shop.order(orderId)).version);
    // The same right to orders: it reads this one and tags it.
    expect(await other("orders.set_tags", { path: { id: orderId }, body: { tags: ["club"] }, idempotencyKey: "tag-one-1" })).toMatchObject({ ok: true });
    for (const inputs of [{ from: day(11) }, { from: null }, { "acme.rentals.from": day(11) }]) {
      const said = await other("orders.update_line_inputs", { body: { expectedRevision: await revision(), inputs }, idempotencyKey: `other-${crypto.randomUUID()}` });
      expect(said).toMatchObject({ ok: false, status: 400, error: { code: "validation_error", message: "This line carries no such answer of your app." } });
    }
    expect(await answers(shop, orderId)).toMatchObject({ "acme.rentals.from": day(10), "acme.rentals.to": day(13) });
  });

  it("books the days of a rental added to a placed order, and refuses days that are taken", async () => {
    const { shop, orderId } = await rented();
    const services = { apps: await shop.staffApps() };
    const add = (from: number, to: number) => editOrderItems(shop.db, orderId, {
      add: [{ productId: "p_tea", variantId: "v_tea", quantity: 1, properties: [{ key: "acme.rentals.from", value: day(from) }, { key: "acme.rentals.to", value: day(to) }] }],
    }, { services });
    const booked = async () => (await shop.db.all<{ data: string }>(sql`SELECT data_json AS data FROM object_records WHERE id = 'v_tea'`)).map((row) => (JSON.parse(row.data) as { booked: string[][] }).booked);
    const before = await shop.order(orderId);
    await expect(add(11, 12)).rejects.toMatchObject({ details: { reason: "cart_rules", ruleErrors: [{ code: "dates_taken", index: 0, orderItemId: null }] } });
    expect(await shop.order(orderId)).toEqual(before);
    await add(20, 22);
    expect(await booked()).toEqual([[[day(10), day(13)], [day(20), day(22)]]]);
    // The deposit stays as agreed; the rest grew.
    expect(Number((await shop.order(orderId)).paid_amount_minor)).toBe(39_000);
  });

  it("clears an answer once and for all repeats, and lets it be given again", async () => {
    const { shop, orderId, lineId } = await rented();
    const revision = async () => Number((await shop.order(orderId)).version);
    const say = async (answersNow: Record<string, string | null>, expectedVersion?: number) => changeOrderLineAnswers(shop.db, {
      orderId, orderItemId: lineId, app: { appId: "acme.rentals", inputs: manifest.checkout!.lineInputs as never }, answers: answersNow,
      expectedVersion: expectedVersion ?? await revision(), keepsPrice: async () => true,
    });
    const asRead = await revision();
    expect(await say({ from: null })).toEqual({ version: asRead + 1, changed: true });
    expect(await answers(shop, orderId)).toEqual({ "acme.rentals.to": day(13) });
    // The answer was lost and the same request comes again, under the revision it was made with.
    expect(await say({ from: null }, asRead)).toEqual({ version: asRead + 1, changed: false });
    expect(await say({ from: day(11) })).toEqual({ version: asRead + 2, changed: true });
    expect((await read(shop, orderId)).lines[0]!.properties.filter((entry) => entry.key.startsWith("acme.rentals.")).map((entry) => [entry.key, entry.label, entry.value]))
      .toEqual([["acme.rentals.from", "From", day(11)], ["acme.rentals.to", "To", day(13)]]);
    const history = (await listOrderTimeline(shop.db, orderId, "owner")).filter((event) => event.kind === "details_edited").map((event) => (event.data as { answers: unknown[] }).answers[0]);
    expect(history).toHaveLength(2);
    expect(history).toEqual(expect.arrayContaining([{ label: "From", from: day(10), to: null }, { label: "From", from: null, to: day(11) }]));
    // An answer the line was never sold with is not one to give.
    await expect(say({ colour: "red" })).rejects.toMatchObject({ code: "validation_error" });
    await expect(say({ colour: null })).rejects.toMatchObject({ code: "validation_error" });
  });

  it("refuses once a part of the order was sent, and says that", async () => {
    const shop = await shopWith({ apps: { "acme.rentals": {} } });
    const two = rent(10, 13);
    const { quoted, placed: { orderId } } = await buy(shop, "stripe", { items: [{ ...two.items[0]!, quantity: 2 }] });
    await processPaymentConfirmed(shop.db, { orderId, provider: "stripe", amountMinor: quoted.due.nowMinor, currency: "BDT", providerRef: `all_${orderId}`, secondaryRef: `ch_${orderId}` });
    await updateOrderStatus(shop.db, orderId, "confirmed");
    const lineId = await shop.line(orderId);
    expect(await change(shop, orderId, lineId, { from: day(20), to: day(23) })).toMatchObject({ ok: true });
    await recordOrderFulfilment(shop.db, orderId, { kind: "ship", requestKey: "send-part-1", lines: [{ itemId: lineId, quantity: 1 }] } as never, { type: "admin", id: null });
    expect(await change(shop, orderId, lineId, { from: day(24), to: day(27) })).toMatchObject({ status: 409, error: { code: "order_line_locked", details: { reason: "part_sent" } } });
    expect(await answers(shop, orderId)).toMatchObject({ "acme.rentals.from": day(20) });
  });

  it("refuses once the invoice is issued, the goods left, or the order is closed, and says which", async () => {
    const { shop, orderId, lineId } = await rented();
    const reason = async () => (await change(shop, orderId, lineId, { from: day(20), to: day(23) })) as { error: { code: string; details: { reason: string } } | null };
    await shop.run(`UPDATE orders SET archived_at = 1 WHERE id = '${orderId}'`);
    expect(await reason()).toMatchObject({ error: { code: "order_line_locked", details: { reason: "archived" } } });
    await shop.run(`UPDATE orders SET archived_at = NULL WHERE id = '${orderId}'`);
    const over = await rented();
    await over.shop.run(`UPDATE orders SET status = 'cancelled' WHERE id = '${over.orderId}'`);
    expect(await change(over.shop, over.orderId, over.lineId, { from: day(20), to: day(23) })).toMatchObject({ error: { code: "order_line_locked", details: { reason: "closed" } } });
    await updateOrderStatus(shop.db, orderId, "confirmed");
    const billed = await rented();
    await updateOrderStatus(billed.shop.db, billed.orderId, "confirmed");
    await businessDocument.write(billed.shop.db, { companyName: "Acme Rentals" });
    await issueInvoice(billed.shop.db, billed.orderId, { operationKey: "invoice-one-1", expectedOrderVersion: Number((await billed.shop.order(billed.orderId)).version) } as never, "owner");
    expect(await change(billed.shop, billed.orderId, billed.lineId, { from: day(20), to: day(23) })).toMatchObject({ error: { code: "order_line_locked", details: { reason: "invoiced" } } });
    await recordOrderFulfilment(shop.db, orderId, { kind: "ship", requestKey: "send-1", sendUnpaid: true } as never, { type: "admin", id: null });
    expect(await reason()).toMatchObject({ error: { code: "order_line_locked", details: { reason: "shipped" } } });
  });

  it("lets one of two changes made at the same moment through", async () => {
    const { shop, orderId, lineId } = await rented();
    const revision = Number((await shop.order(orderId)).version);
    const both = await Promise.all([[20, 23], [24, 27]].map(([from, to]) => change(shop, orderId, lineId, { from: day(from!), to: day(to!) }, { revision })));
    expect(both.filter((answer) => answer.ok)).toHaveLength(1);
    expect(both.find((answer) => !answer.ok)).toMatchObject({ status: 409, error: { code: "order_revision_conflict" } });
    expect(Number((await shop.order(orderId)).version)).toBe(revision + 1);
  });

  it("clears the new answer and its history with the buyer's erasure", async () => {
    const { shop, orderId, lineId } = await rented();
    await change(shop, orderId, lineId, { from: day(20), to: day(23) });
    await shop.run(`UPDATE orders SET status = 'completed' WHERE id = '${orderId}'`);
    const customer = String((await shop.order(orderId)).customer_id);
    await eraseCustomer(shop.db, { customerId: customer, actorId: "owner", env: shop.env as never, encryptionKey: UNPAID_CODE_ENV.CREDENTIAL_ENCRYPTION_KEY });
    const [kept] = await shop.db.all(sql`SELECT properties, answers, (SELECT group_concat(data, ' ') FROM order_events WHERE order_id = ${orderId}) AS history FROM order_items WHERE id = ${lineId}`);
    expect(JSON.stringify(kept)).not.toMatch(/2027-01/);
  });
}
