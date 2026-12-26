// Two orders for the same goods, one with apps' charges and one without, walk
// through the same life (paid, sent, changed, returned, refunded in parts, by
// name, as goodwill, at a card that refuses and is asked again). After every step each page and
// report adds up to the order, and what the goods are owed is the same for both.
// D1: order-charges-walk.d1.test.ts; PostgreSQL: order-charges-walk.postgres-native.test.ts.
import { expect, it } from "vitest";
import { eq, sql } from "drizzle-orm";
import { readOrderMargins } from "@scalius/core/modules/analytics";
import { markOrderDelivered, processCodAction, recordOrderFulfilment } from "@scalius/core/modules/fulfilment";
import { approveOrderReturn, confirmManualOrderAmendment, createOrderReturn, getInvoiceDocument, getOrderDetails, getOrderReturn, previewManualOrderAmendment, receiveOrderReturn, updateOrderStatus } from "@scalius/core/modules/orders";
import { processPaymentConfirmed } from "@scalius/core/modules/payments";
import { checkoutDocument } from "@scalius/core/modules/settings";
import { processTaxDocumentCommandsForOrder } from "@scalius/core/modules/tax";
import { analyticsFactsDriftSql, factTotalSalesSql } from "@scalius/database/analytics-rollup";
import { orders } from "@scalius/database/schema";
import { resolveSavedOrderMoneySummary } from "@scalius/shared/order-money-presentation";
import { readOrderRepresentations } from "../events/representations";
import type { UnpaidCodeStore } from "../routes/storefront-orders/unpaid-code.scenario";
import { chargeStores, stripe } from "./order-charges.fixture";
import type { TestCharge } from "./testing/apps/charges/src/index";

const STAFF = { type: "admin" as const, id: null };
const ROWS: TestCharge[] = [
  { key: "cash_fee", title: "Fee", amountMinor: 2_000, taxable: true, when: "cash" },
  { key: "gift_box", title: "Box", amountMinor: 10_000, taxable: true },
  { key: "tip", title: "Tip", amountMinor: 3_000, taxable: false },
  { key: "share", title: "Share", percentOfDue: 3, taxable: true },
];

function dice(seed: number) {
  let state = seed * 7_919;
  const random = () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
  return {
    int: (from: number, to: number) => from + Math.floor(random() * (to - from + 1)),
    chance: (part: number) => random() < part,
    pick: <T>(list: readonly T[]) => list[Math.floor(random() * list.length)]!,
  };
}

export function orderChargeWalks(open: () => Promise<UnpaidCodeStore> | UnpaidCodeStore, seeds: readonly number[], steps = 9): void {
  const { shopWith, buy } = chargeStores(open);

  it.each(seeds)("walk %i", async (seed) => {
    const { int, chance, pick } = dice(seed);
    const log: string[] = [];
    const wrong: string[] = [];
    const say = (what: string) => void wrong.push(what);

    const rows = ROWS.filter(() => chance(0.5));
    const tax = chance(0.7) ? { bps: pick([500, 750, 1_500]), inclusive: chance(0.5), shipping: chance(0.8) } : undefined;
    const shop = await shopWith({ rows: rows.length > 0 ? rows : [ROWS[1]!], ...(tax ? { tax } : {}), ...(chance(0.25) ? { apps: { "acme.pay-discount": { method: "stripe", percent: 7 } } } : {}) });
    const { db } = shop;
    await shop.run("INSERT INTO products (id, name, slug, price_minor, is_active) VALUES ('p_cup', 'Cup', 'cup', 33300, 1)");
    await shop.run("INSERT INTO product_variants (id, product_id, sku, price_minor, stock, is_default, track_inventory, fulfillment_kind) VALUES ('v_cup', 'p_cup', 'CUP-1', 33300, 50, 1, 1, 'physical')");
    await shop.code("TEN", {});
    const levy = Boolean(tax) && chance(0.5);
    const advance = chance(0.2);
    if (advance) await checkoutDocument.write(db, { checkoutMode: "all", partialPaymentEnabled: true, partialPaymentAmount: 200 });
    const lines = [{ cartKey: "line:0", productId: "p_tea", variantId: "v_tea", quantity: int(1, 3), price: 500 }, ...(chance(0.6) ? [{ cartKey: "line:1", productId: "p_cup", variantId: "v_cup", quantity: int(1, 3), price: 333 }] : [])];
    const discountCodes = chance(0.4) ? ["TEN"] : [];
    const method = advance ? "stripe" : pick(["cod", "stripe"]);
    const card = !advance && chance(0.25) ? int(1, 4) * 10_000 : 0;
    // Or a gift card pays all but a little: a refund soon needs both, and the bank card's part is about a charge's size.
    const onBankCard = !advance && card === 0 && method === "stripe" && chance(0.6) ? int(1, 12) * 1_000 : 0;

    const reversed = new Map<string, number>();
    const providers = { resolve: async (_kind: string, id: string) => ({ issue: null, provider: {
      id, label: "Levy", commit: async () => ({ documentId: "c" }), void: async () => ({ documentId: "v" }),
      refund: async (input: { orderId: string; taxMinor: number }) => { reversed.set(input.orderId, (reversed.get(input.orderId) ?? 0) + input.taxMinor); return { documentId: "r" }; },
    } }) } as never;
    const applyLevy = async (id: string) => { if (levy) await shop.run(`UPDATE order_tax_snapshots SET provider_id = 'acme.levy:levy', provider_calculation_id = 'calc' WHERE order_id = '${id}'`); };

    const place = async (charged: boolean) => {
      if (!charged) await shop.settings([]);
      const cart = { items: lines, discountCodes };
      const onGiftCard = onBankCard ? (await shop.browse(cart).quote(method)).totalMinor - onBankCard : card;
      const { quoted, placed } = await buy(shop, method, { ...cart, ...(onGiftCard > 0 ? await shop.giftCard(onGiftCard) : {}) });
      if (quoted.due.type === "deposit") await shop.run(`INSERT INTO payment_plans (id, order_id, total_amount_minor, deposit_amount_minor, balance_due_minor, status) VALUES ('plan_${placed.orderId}', '${placed.orderId}', ${quoted.totalMinor}, ${quoted.due.nowMinor}, ${quoted.due.onDeliveryMinor}, 'pending')`);
      await applyLevy(placed.orderId);
      return { id: placed.orderId, token: placed.receiptToken, charged, quoted };
    };
    const charged = await place(true), plain = await place(false);
    type Order = typeof charged;
    log.push(`${rows.map((row) => row.key)} tax ${JSON.stringify(tax)} units ${lines.map((line) => line.quantity)} code ${discountCodes} ${method} card ${card} bank ${onBankCard} advance ${advance} levy ${levy} totals ${charged.quoted.totalMinor} ${plain.quoted.totalMinor}`);

    const items = (own: Order) => db.all<{ id: string; variant_id: string; product_id: string; quantity: number; net: number }>(sql`
      SELECT i.id, i.variant_id, i.product_id, i.quantity, i.line_subtotal_minor - i.discount_amount_minor + CASE WHEN o.prices_include_tax = 1 THEN 0 ELSE i.tax_amount_minor END AS net
      FROM order_items i JOIN orders o ON o.id = i.order_id WHERE i.order_id = ${own.id} ORDER BY i.variant_id`);

    /** The order as every page, document and report has it: all of them its total. */
    const check = async (own: Order) => {
      const { id } = own;
      const row = await shop.order(id);
      const n = (key: string) => Number(row[key]);
      const total = n("total_amount_minor");
      const [sent] = await readOrderRepresentations(db, [id]);
      const held = sent!.charges;
      const amounts = held.reduce((sum, one) => sum + one.amountMinor, 0);
      if (n("subtotal_amount_minor") + n("shipping_amount_minor") - n("discount_amount_minor") + amounts + (n("prices_include_tax") === 1 ? 0 : n("tax_amount_minor")) !== total) say(`${id} its parts are not its total`);
      const detail = (await getOrderDetails(db, id))!;
      const receipt = await (await shop.browse().app.request(`/api/v1/orders/receipt/${id}`, { headers: { "X-Receipt-Token": own.token } }, shop.env)).json() as { data: { order: never } };
      const invoice = await getInvoiceDocument(db, id);
      for (const [page, money] of [["staff page", detail], ["receipt", receipt.data.order], ["invoice", invoice!.order]] as const) {
        if (resolveSavedOrderMoneySummary(money as never)?.totalMinor !== total) say(`${id} ${page} does not add up`);
      }
      if (Number((await db.all<{ drift: number }>(sql.raw(`SELECT * FROM (${analyticsFactsDriftSql(`o.id = '${id}'`)}) AS drift`)))[0]!.drift) !== 0) say(`${id} its reports differ from a recount`);
      const [fact] = await db.all<{ total: number; counted: number; reversed: number }>(sql.raw(`SELECT ${factTotalSalesSql("f")} AS total, f.order_count AS counted, f.reversed AS reversed FROM analytics_order_facts f WHERE f.order_id = '${id}'`));
      const [margin] = await readOrderMargins(db, eq(orders.id, id), 1);
      if (margin?.counted && (margin.revenueMinor + margin.taxMinor !== Number(fact!.total) || margin.chargesMinor < 0 || margin.taxMinor < 0)) say(`${id} its margin is not its sale: ${JSON.stringify({ ...margin, lines: null })}`);
      const [money] = await db.all<{ paid: number; refunded: number }>(sql`SELECT coalesce(sum(CASE WHEN payment_type <> 'refund' AND status IN ('succeeded', 'refunded') THEN amount_minor ELSE 0 END), 0) AS paid,
        coalesce(sum(CASE WHEN payment_type = 'refund' AND status = 'refunded' THEN amount_minor ELSE 0 END), 0) AS refunded FROM order_payments WHERE order_id = ${id}`);
      if (Number(money!.refunded) > Number(money!.paid)) say(`${id} gave back ${money!.refunded} of ${money!.paid}`);
      // From the rows alone: the money of refunds that name one charge and nothing else, and the units refunds took.
      const charges = await db.all<{ key: string; total: number; given: number }>(sql`
        SELECT c.key, c.amount_minor + CASE WHEN o.prices_include_tax = 1 THEN 0 ELSE c.tax_minor END AS total, coalesce((
          SELECT sum(p.amount_minor) FROM refund_attempts a JOIN order_payments p ON p.id = a.refund_payment_id AND p.status = 'refunded'
          WHERE a.refund_group_id IN (SELECT g.refund_id FROM order_refund_charges g WHERE g.order_id = c.order_id AND g.position = c.position)
            AND NOT EXISTS (SELECT 1 FROM order_refund_charges g WHERE g.refund_id = a.refund_group_id AND g.position <> c.position)
            AND EXISTS (SELECT 1 FROM order_refunds r WHERE r.id = a.refund_group_id AND r.goodwill = 1)), 0) AS given
        FROM order_charges c JOIN orders o ON o.id = c.order_id WHERE c.order_id = ${id}`);
      for (const one of charges) if (Number(one.given) > Number(one.total)) say(`${id} gave back ${one.given} of a ${one.key} of ${one.total}`);
      if (held.reduce((sum, one) => sum + one.refundedMinor, 0) > Number(money!.refunded)) say(`${id} says more of its charges went back than money did`);
      const over = await db.all(sql`SELECT i.id FROM order_items i JOIN order_refund_lines l ON l.order_item_id = i.id JOIN order_refunds r ON r.id = l.refund_id AND r.status <> 'failed'
        WHERE i.order_id = ${id} GROUP BY i.id, i.quantity HAVING sum(CASE WHEN r.price_reduction = 1 THEN l.back_quantity ELSE l.quantity END) > i.quantity`);
      if (over.length > 0) say(`${id} took more units off a line than it has`);
      if (levy) {
        await shop.run("UPDATE tax_document_commands SET next_attempt_at = 0 WHERE status IN ('pending', 'failed')");
        if ((await processTaxDocumentCommandsForOrder(db, id, providers)).some((one) => one !== "done")) say(`${id} a tax document failed`);
        const left = n("tax_amount_minor") - (reversed.get(id) ?? 0);
        if (left < 0 || (Number(money!.refunded) === total && left !== 0)) say(`${id} ${left} of its ${n("tax_amount_minor")} tax was not reversed`);
      }
      return { status: String(row.status), payment: String(row.payment_status), paid: n("paid_amount_minor"), due: n("balance_due_minor"), owed: Math.round(detail.refundDue * 100), over: Math.round((detail.overpaid ?? 0) * 100), refunded: Number(money!.refunded), allBack: Number(money!.refunded) >= total, kept: held.filter((one) => !one.refunded) };
    };

    let twins = true; // The two went through the same steps, and nothing took the money the plain one still holds.
    const attempt = async (what: string, run: () => Promise<unknown>) => {
      try {
        const result = await run() as { success?: boolean } | undefined;
        log.push(`${what}: ${result?.success === false ? "no" : "ok"}`);
        return result?.success !== false;
      } catch (error) {
        log.push(`${what}: refused, ${(error as Error).message.slice(0, 160)}`);
        if (typeof (error as { code?: string }).code !== "string") say(`${what} broke: ${(error as Error).stack?.slice(0, 500)}`);
        return false;
      }
    };
    const both = async (what: string, run: (own: Order) => Promise<unknown>) => {
      if (await attempt(`${what}, charged`, () => run(charged)) !== await attempt(`${what}, plain`, () => run(plain))) twins = false;
    };
    const compare = async (step: string) => {
      const x = await check(charged), y = await check(plain);
      log.push(`   ${step}: ${x.status}/${x.payment} paid ${x.paid} ${y.paid} due ${x.due} ${y.due} owed ${x.owed} ${y.owed}, kept ${x.kept.map((one) => one.key)}`);
      // What the goods are owed is bounded by the money held: at that bound the two may part.
      if (twins && y.owed < y.paid - 1 && (Math.abs(x.owed - y.owed) > 1 || x.over !== y.over)) say(`after ${step} the goods are owed ${x.owed}, ${y.owed} without charges; overpaid ${x.over}, ${y.over}`);
      return x;
    };

    let now = await compare("placed");
    if (method === "cod" && chance(0.3)) {
      const units = new Map([["v_tea", int(1, 4)], ["v_cup", int(1, 4)]]);
      await both("change the items", async (own) => {
        const draft = {
          expectedVersion: Number((await shop.order(own.id)).version), customerName: "Buyer", customerPhone: "+8801711000001", customerEmail: null, notes: null, discountMinor: null,
          shippingAddress: "House 1, Road 2, Gulshan", city: "city_1", zone: "zone_1", area: null, shippingMinor: 6_000,
          items: (await items(own)).map((item) => ({ orderItemId: item.id, productId: item.product_id, variantId: item.variant_id, quantity: units.get(item.variant_id)! })),
        };
        const preview = await previewManualOrderAmendment(db, own.id, draft as never);
        await confirmManualOrderAmendment(db, own.id, { ...draft, requestKey: crypto.randomUUID(), quoteFingerprint: preview.quoteFingerprint } as never, "owner");
        await applyLevy(own.id);
        if (Number((await shop.order(own.id)).total_amount_minor) !== preview.totalMinor) say("an amendment at another total than its preview");
      });
      now = await compare("changed");
    }
    if (method === "stripe") {
      await both("pay", async (own) => processPaymentConfirmed(db, {
        orderId: own.id, provider: "stripe", currency: "BDT", providerRef: `pi_${own.id}`, secondaryRef: `ch_${own.id}`,
        amountMinor: own.quoted.due.type === "deposit" ? own.quoted.due.nowMinor : Number((await shop.order(own.id)).balance_due_minor),
      }));
      now = await compare("paid");
    }
    await both("confirm", (own) => updateOrderStatus(db, own.id, "confirmed"));

    /** A refund that names units, and the charges beside them; without a unit, charges alone. */
    const refundByName = async (withCharges: boolean) => {
      const wants = new Map((await items(charged)).map((item) => [item.variant_id, chance(0.6) ? int(1, Number(item.quantity)) : 0]));
      const more = pick([0, 0, 6_000, 2_500, -3_000]);
      const charges = withCharges ? now.kept.filter(() => chance(0.6)) : [];
      stripe.refund = method === "stripe" && chance(0.25) ? "failed" : "succeeded";
      const run = async (own: Order) => {
        const named: Array<{ orderItemId: string; quantity: number }> = [];
        let amount = more;
        for (const item of await items(own)) {
          const quantity = wants.get(item.variant_id)!;
          if (!quantity) continue;
          const [prior] = await db.all<{ n: number }>(sql`SELECT coalesce(sum(CASE WHEN r.price_reduction = 1 THEN l.back_quantity ELSE l.quantity END), 0) AS n FROM order_refund_lines l JOIN order_refunds r ON r.id = l.refund_id WHERE l.order_item_id = ${item.id} AND r.status <> 'failed'`);
          const worth = (units: number) => Math.floor(Number(item.net) * Math.min(Number(item.quantity), units) / Number(item.quantity));
          amount += worth(Number(prior!.n) + quantity) - worth(Number(prior!.n));
          named.push({ orderItemId: item.id, quantity });
        }
        if (named.length === 0) amount = 0;
        if (own.charged) amount += charges.reduce((sum, one) => sum + one.totalMinor, 0);
        if (amount <= 0) throw Object.assign(new Error("nothing to give"), { code: "nothing" });
        return shop.refund(own.id, amount, { ...(named.length > 0 ? { lines: named } : {}), ...(own.charged && charges.length > 0 ? { charges: charges.map(({ appId, key }) => ({ appId, key })) } : {}) });
      };
      const what = `refund ${JSON.stringify([...wants])} and ${more}, charges ${charges.map((one) => one.key)}, the card ${stripe.refund}`;
      if ([...wants.values()].some(Boolean)) await both(what, run);
      else if (charges.length > 0) await attempt(what, () => run(charged));
      stripe.refund = "succeeded";
      // The cash went back and the card refused its part: how much went differs, and so does what is owed.
      if ((await db.all<{ n: number }>(sql`SELECT count(*) AS n FROM order_refunds WHERE status = 'partial'`))[0]!.n > 0) twins = false;
    };

    /** A refund of returned goods and charges of which the card refuses its part, asked again up to twice for what is left: never more than was asked at first. */
    const refundInParts = async (own: Order) => {
      const before = await check(own);
      const charges = own.charged ? before.kept.filter(() => chance(0.7)) : [];
      const left = (one: { totalMinor: number; refundedMinor: number }) => one.totalMinor - one.refundedMinor;
      const goods: Array<{ orderItemId: string; quantity: number }> = [];
      let forGoods = 0;
      for (const item of (await getOrderDetails(db, own.id))!.items) {
        const quantity = item.returnOwedQuantity ?? 0;
        if (quantity > 0 && chance(0.7)) goods.push({ orderItemId: item.id, quantity });
      }
      for (const { orderItemId, quantity } of goods) {
        const item = (await items(own)).find((one) => one.id === orderItemId)!;
        forGoods += Math.floor(Number(item.net) * quantity / Number(item.quantity));
      }
      const asked = Math.min(before.paid, forGoods + (goods.length > 0 ? pick([0, 6_000]) : 0) + charges.reduce((sum, one) => sum + left(one), 0));
      const names = charges.map(({ appId, key }) => ({ appId, key }));
      stripe.refund = "failed";
      await attempt(`parts of ${asked}, goods ${goods.length}, charges ${names.map((one) => one.key)}`, () => shop.refund(own.id, asked, { ...(goods.length > 0 ? { lines: goods } : {}), ...(names.length > 0 ? { charges: names } : {}) }));
      for (let again = 0; again < 2; again += 1) {
        const now = await check(own);
        stripe.refund = again === 0 && chance(0.5) ? "failed" : "succeeded";
        const rest = now.kept.filter((one) => names.some((name) => name.appId === one.appId && name.key === one.key));
        const restMinor = rest.reduce((sum, one) => sum + left(one), 0);
        if (restMinor > 0 && restMinor <= now.paid) await attempt(`again, charges ${restMinor}, the card ${stripe.refund}`, () => shop.refund(own.id, restMinor, { charges: rest.map(({ appId, key }) => ({ appId, key })) }));
        const { owed } = await check(own);
        if (goods.length > 0 && owed > 0) await attempt(`again, goods ${owed}, the card ${stripe.refund}`, () => shop.refund(own.id, owed));
      }
      stripe.refund = "succeeded";
      const after = await check(own);
      const gave = after.refunded - before.refunded;
      if (gave > asked + Math.max(0, before.owed - forGoods)) say(`${own.id} gave back ${gave} in parts for the ${asked} it was asked, ${before.owed} owed before`);
    };

    for (let step = 0; step < steps && wrong.length === 0; step += 1) {
      const move = pick(now.status === "confirmed" ? ["ship", "ship", ...(now.paid > 0 ? ["units", "charges"] : [])]
        : now.status === "shipped" ? (now.due > 0 ? ["collect", "collect", "back"] : ["deliver", "units"])
        : now.paid > 0 ? ["back", "back", "units", "charges", "charges", "charges", "amount", "goodwill", "parts", "parts", "everything"] : ["back", "collect"]);
      if (move === "ship") await both(move, (own) => recordOrderFulfilment(db, own.id, { kind: "ship", requestKey: crypto.randomUUID() }, STAFF));
      if (move === "collect") await both(move, async (own) => processCodAction(db, own.id, { action: "collected", collectedBy: "Rider", collectedAmountMinor: Math.ceil(Number((await shop.order(own.id)).balance_due_minor) / 100) * 100 }));
      if (move === "deliver") await both(move, (own) => markOrderDelivered(db, own.id));
      if (move === "back") {
        const item = pick(await items(charged)), quantity = int(1, Number(item.quantity));
        await both(`${quantity} of ${item.variant_id} back`, async (own) => {
          const line = (await items(own)).find((one) => one.variant_id === item.variant_id)!;
          const { returnId } = await createOrderReturn(db, own.id, { commandKey: crypto.randomUUID(), expectedOrderVersion: Number((await shop.order(own.id)).version), reason: "Size", lines: [{ orderItemId: line.id, quantity }] } as never, STAFF);
          const asked = await getOrderReturn(db, own.id, returnId);
          const approved = await approveOrderReturn(db, own.id, returnId, { commandKey: crypto.randomUUID(), expectedVersion: asked.version, lines: asked.lines.map((one) => ({ lineId: one.id, approvedQuantity: one.requestedQuantity, rejectedQuantity: 0 })) }, STAFF);
          await receiveOrderReturn(db, own.id, returnId, { commandKey: crypto.randomUUID(), expectedVersion: approved.version, lines: asked.lines.map((one) => ({ lineId: one.id, receivedQuantity: one.requestedQuantity, restockQuantity: one.inventoryTracked ? one.requestedQuantity : 0, damagedQuantity: 0 })) } as never, STAFF);
        });
      }
      if (move === "units" || move === "charges") await refundByName(move === "charges");
      if (move === "parts") {
        for (const own of [charged, plain]) await refundInParts(own);
        twins = false;
      }
      if (move === "amount" || move === "goodwill") {
        const amount = int(1, 40) * 1_000;
        await both(`${move} ${amount}`, (own) => shop.refund(own.id, amount, move === "goodwill" ? { goodwill: true } : {}));
      }
      if (move === "everything") { await both(move, (own) => shop.refund(own.id, undefined)); twins = false; }
      now = await compare(`${step} ${move}`);
      if (now.allBack && now.kept.length > 0) say("all the money is back, and a charge still reads kept");
    }
    if (wrong.length === 0 && now.paid > 0) {
      await both("the rest", (own) => shop.refund(own.id, undefined));
      twins = false;
      const end = await compare("the end");
      if (end.paid !== 0 || end.owed !== 0) say(`at the end ${end.paid} is held and ${end.owed} owed`);
    }
    expect(wrong, `seed ${seed}\n${log.join("\n")}`).toEqual([]);
  });
}
