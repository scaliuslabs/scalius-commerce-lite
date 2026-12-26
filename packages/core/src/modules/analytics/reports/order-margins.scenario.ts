// Test-only: what each order earned (order-margins.ts) over one random store history,
// against the plain recount of its rows and against the Profit by product
// report. The D1 and PostgreSQL tests run it with their own database.
import { expect } from "vitest";
import type { Database } from "@scalius/database/client";
import { writeHistory, type HistoryStore } from "./agreement.history";
import { readSourceRows, Recount } from "./agreement.recount";
import { createAnalyticsContext } from "./context";
import { getAnalyticsReportPage } from "./service";
import { readOrderMargins } from "./order-margins";

const NOW = Date.UTC(2026, 5, 17, 9, 30) / 1000;
const FROM = Date.UTC(2026, 0, 20) / 1000;

export async function compareMargins(db: Database, raw: Pick<HistoryStore, "run" | "all">, seed: string): Promise<string[]> {
  await writeHistory({ ...raw, seal: async () => undefined }, seed, { orders: 120, from: FROM, to: NOW - 1, edges: [FROM + 1] });
  const rows = await readSourceRows(raw.all);
  const recount = new Recount(rows, "BDT", "UTC");
  const margins = await readOrderMargins(db, undefined, 1_000);
  const of = new Map(margins.map((margin) => [margin.orderId, margin]));
  const sum = <T>(list: readonly T[], value: (item: T) => number) => list.reduce((total, item) => total + value(item), 0);

  for (const order of recount.orders) {
    const costed = order.lines.filter((line) => line.cost !== null);
    const sold = recount.isSale(order);
    expect(of.get(order.id), `${seed} ${order.id}`).toMatchObject({
      counted: sold,
      currency: order.row.shop_currency,
      netSalesMinor: sold ? order.gross - order.disc - order.returns : 0,
      shippingMinor: sold ? order.shipping : 0,
      chargesMinor: sold ? order.charges : 0,
      taxMinor: sold ? order.taxes : 0,
      revenueMinor: sold ? order.gross - order.disc - order.returns + order.shipping + order.charges : 0,
      costMinor: sold ? sum(costed, (line) => line.cost! * line.kept) : 0,
      unitsKept: sold ? sum(order.lines, (line) => line.kept) : 0,
      unitsCosted: sold ? sum(costed, (line) => line.kept) : 0,
      lines: sold ? order.lines.map((line) => ({
        orderItemId: line.id, productId: line.product, variantId: line.variant, quantity: line.quantity, returnedQuantity: line.quantity - line.units, unitsKept: line.kept,
        netSalesMinor: line.gross - line.disc - line.returns, unitCostMinor: line.cost,
      })) : [],
    });
  }

  // What the history holds of what the comparison is for: all of it, or it proves nothing.
  const sold = recount.orders.filter((order) => recount.isSale(order));
  const holds = {
    returned: sold.some((order) => order.lines.some((line) => line.units > 0 && line.units < line.quantity)),
    refundedInPart: sold.some((order) => !order.reversed && order.beside !== 0),
    charged: sold.some((order) => order.charges > 0),
    taxInside: sold.some((order) => order.row.prices_include_tax === 1 && order.taxes > 0),
    foreign: sold.some((order) => order.row.currency_code !== order.row.shop_currency),
    giftCard: sold.some((order) => order.lines.length < rows.items.filter((item) => item.order_id === order.id).length),
    noCost: sold.some((order) => order.lines.some((line) => line.cost === null)),
  };

  const ctx = await createAnalyticsContext(db, "UTC", new Date(NOW * 1000));
  const report = await getAnalyticsReportPage(ctx, "profit_by_product", { from: "2026-01-20", to: "2026-06-17", page: 1, pageSize: 50 }, { customers: true, costs: true });
  const counted = margins.filter((margin) => margin.counted && margin.currency === ctx.currency.code);
  for (const margin of margins) expect(margin.revenueMinor, `${seed} ${margin.orderId}`).toBe(margin.netSalesMinor + margin.shippingMinor + margin.chargesMinor);
  // The profit the reports show: what they say was sold, delivery with it and tax without, less the profit report's cost of goods.
  const sales = (await getAnalyticsReportPage(ctx, "sales_over_time", { from: "2026-01-20", to: "2026-06-17", page: 1, pageSize: 50 }, { customers: true, costs: true })).totals;
  expect(sum(counted, (margin) => margin.revenueMinor - margin.costMinor), seed).toBe(Number(sales.total_sales) - Number(sales.taxes) - Number(report.totals.cost_of_goods));
  expect({
    items_kept: sum(counted, (margin) => margin.unitsKept),
    costed_items: sum(counted, (margin) => margin.unitsCosted),
    net_sales: sum(counted, (margin) => margin.netSalesMinor),
    cost_of_goods: sum(counted, (margin) => margin.costMinor),
  }, seed).toEqual({
    items_kept: report.totals.items_kept, costed_items: report.totals.costed_items,
    net_sales: report.totals.net_sales, cost_of_goods: report.totals.cost_of_goods,
  });
  return Object.entries(holds).filter(([, held]) => held).map(([name]) => name);
}

/** What every history must hold. A seed replays one story for one list of moves: a new move is a new story, on every machine the same. */
export const HISTORIES_HOLD = ["charged", "foreign", "giftCard", "noCost", "refundedInPart", "returned", "taxInside"];

/** Parcels and payments in every state that changes what was charged; the expected answer beside each. */
export async function compareCharges(db: Database, run: (statement: string) => Promise<void>): Promise<void> {
  const SHOP = "BDT";
  const parcel = (charge: number | null, status = "delivered", externalId: string | null = "EXT") => ({ charge, status, externalId });
  const paid = (method: string, fee: number | null = null, more: { currency?: string; rate?: string; status?: string; type?: string } = {}) => ({ method, fee, ...more });
  const CASES: Array<{
    id: string; status?: string; currency?: string; fx?: string;
    parcels?: Array<ReturnType<typeof parcel>>; payments?: Array<ReturnType<typeof paid>>; courier: number | null; fees: number | null;
  }> = [
    { id: "nothing_yet", courier: 0, fees: 0 },
    { id: "cash_only", parcels: [parcel(6_000)], payments: [paid("cod")], courier: 6_000, fees: 0 },
    { id: "cash_and_card", parcels: [parcel(6_000)], payments: [paid("stripe", 150), paid("cod")], courier: 6_000, fees: 150 },
    { id: "card_unsaid", payments: [paid("stripe")], courier: 0, fees: null },
    { id: "gift_card_and_card", payments: [paid("gift_card"), paid("acme.pay:card", 90)], courier: 0, fees: 90 },
    { id: "by_hand", payments: [paid("manual")], courier: 0, fees: 0 },
    { id: "one_of_two_unsaid", payments: [paid("stripe", 150), paid("acme.pay:card")], courier: 0, fees: null },
    { id: "free", payments: [paid("stripe", 0)], courier: 0, fees: 0 },
    { id: "only_a_hold", payments: [paid("stripe", null, { status: "authorized" }), paid("stripe", null, { status: "failed" })], courier: 0, fees: 0 },
    // A refund is money going back: what the provider kept of the payment stands.
    { id: "refunded", status: "refunded", payments: [paid("stripe", 150), paid("stripe", null, { type: "refund", status: "refunded" })], courier: 0, fees: 150 },
    { id: "two_parcels", parcels: [parcel(6_000), parcel(5_500)], courier: 11_500, fees: 0 },
    { id: "one_parcel_unsaid", parcels: [parcel(6_000), parcel(null)], courier: null, fees: 0 },
    { id: "own_rider", parcels: [parcel(null, "in_transit", null)], courier: null, fees: 0 },
    { id: "refused_and_called_off", parcels: [parcel(null, "failed", null), parcel(6_000, "cancelled"), parcel(5_500, "in_transit")], courier: 5_500, fees: 0 },
    { id: "given_up", parcels: [parcel(6_000, "failed")], courier: 6_000, fees: 0 },
    { id: "cancelled", status: "cancelled", payments: [paid("stripe", 150)], courier: 0, fees: 150 },
    // $1 = ৳120 locked by the order. The courier names its charge in the order's currency.
    { id: "abroad", currency: "USD", fx: "120", parcels: [parcel(500)], payments: [paid("stripe", 30, { currency: "USD" })], courier: 60_000, fees: 3_600 },
    { id: "abroad_settled_here", currency: "USD", fx: "120", payments: [paid("stripe", 3_585, { currency: "BDT", rate: "119.5" })], courier: 0, fees: 3_585 },
    // ৳1 settled as $0.008: 25 cents kept are ৳31.25.
    { id: "settled_abroad", payments: [paid("stripe", 25, { currency: "USD", rate: "0.008" })], courier: 0, fees: 3_125 },
    // ¥30 of a yen payout, ¥150 a dollar, are 20 cents, and ৳24 at the order's 120.
    { id: "settled_elsewhere", currency: "USD", fx: "120", payments: [paid("stripe", 30, { currency: "JPY", rate: "150" })], courier: 0, fees: 2_400 },
    { id: "settled_at_no_rate", payments: [paid("stripe", 25, { currency: "USD", rate: "0" })], courier: 0, fees: null },
  ];
  const text = (value: string | null) => value === null ? "NULL" : `'${value}'`;
  for (const { id, status = "confirmed", currency = SHOP, fx = "1", parcels = [], payments = [] } of CASES) {
    await run(`INSERT INTO orders (id, customer_name, customer_phone, requires_shipping, currency_code, currency_decimal_places, shop_currency, fx_rate, fx_source,
        subtotal_amount_minor, total_amount_minor, balance_due_minor, status, payment_method, created_at, updated_at)
      VALUES ('${id}', 'Buyer', '+8801712345678', 0, '${currency}', 2, '${SHOP}', '${fx}', '${currency === SHOP ? "same_currency" : "manual"}', 10000, 10000, 10000, '${status}', 'cod', 1780000000, 1780000000)`);
    for (const [index, { charge, status: state, externalId }] of parcels.entries()) {
      await run(`INSERT INTO delivery_shipments (id, order_id, provider_type, status, external_id, courier_charge_minor) VALUES ('${id}_s${index}', '${id}', 'pathao', '${state}', ${text(externalId)}, ${charge ?? "NULL"})`);
    }
    for (const [index, payment] of payments.entries()) {
      await run(`INSERT INTO order_payments (id, order_id, amount_minor, currency, payment_method, payment_type, status, settlement_currency, settlement_rate, settlement_fee_minor)
        VALUES ('${id}_p${index}', '${id}', 5000, '${currency}', '${payment.method}', '${payment.type ?? "full"}', '${payment.status ?? "succeeded"}', '${payment.currency ?? currency}', '${payment.rate ?? "1"}', ${payment.fee ?? "NULL"})`);
    }
  }
  const margins = await readOrderMargins(db, undefined, 100);
  expect(Object.fromEntries(margins.map((margin) => [margin.orderId, [margin.courierChargeMinor, margin.paymentFeesMinor]])))
    .toEqual(Object.fromEntries(CASES.map((entry) => [entry.id, [entry.courier, entry.fees]])));
}

/**
 * What a unit costs the store, in the report and order by order: two shirts at
 * ৳500 and a scarf at ৳100 in every order, and `kept`, how many of each cost it
 * something. Counted by hand.
 */
export async function compareUnitsKept(db: Database, run: (statement: string) => Promise<void>): Promise<void> {
  type Named = Array<[item: "shirt" | "scarf", units: number, back?: number]>;
  const refunded = (lines: Named, more: { status?: string; cheaper?: true } = {}) => ({ lines, ...more });
  const back = (item: "shirt" | "scarf", approved: number, received: number, more: { status?: string; damaged?: number; uncounted?: true } = {}) => ({ item, approved, received, status: "completed", damaged: 0, ...more });
  const CASES: Array<{
    id: string; why: string; status?: string; allBack?: true; sent?: [shirts: number, scarf: number];
    refunds?: Array<ReturnType<typeof refunded>>; returns?: Array<ReturnType<typeof back>>; withheld?: number; kept: [shirts: number, scarf: number];
  }> = [
    { id: "to_send", why: "nothing left yet: all of it is still to send", status: "confirmed", kept: [2, 1] },
    { id: "refunded_unsent", why: "one shirt refunded before it left is on the shelf", status: "confirmed", refunds: [refunded([["shirt", 1]])], kept: [1, 1] },
    { id: "half_sent", why: "one shirt left, the other was refunded instead", status: "confirmed", sent: [1, 0], refunds: [refunded([["shirt", 1]])], kept: [1, 1] },
    { id: "refund_on_its_way", why: "a refund not settled holds its unit back too", status: "confirmed", refunds: [refunded([["shirt", 1]], { status: "pending" })], kept: [1, 1] },
    { id: "refund_failed", why: "its unit is to send again", status: "confirmed", refunds: [refunded([["shirt", 1]], { status: "failed" })], kept: [2, 1] },
    { id: "cheaper", why: "a price reduction: both shirts are still sent", status: "confirmed", refunds: [refunded([["shirt", 2]], { cheaper: true })], kept: [2, 1] },
    { id: "withheld", why: "a gift card's settlement withheld one shirt", status: "confirmed", withheld: 1, kept: [1, 1] },
    { id: "sent_refunded", why: "one shirt refunded and never sent back is lost all the same", sent: [2, 1], refunds: [refunded([["shirt", 1]])], kept: [2, 1] },
    { id: "sent_all_refunded", why: "all the money back, nothing came back", status: "refunded", allBack: true, sent: [2, 1], refunds: [refunded([["shirt", 2], ["scarf", 1]])], kept: [2, 1] },
    { id: "sent_all_refunded_unnamed", why: "the same, the refund named nothing", status: "refunded", allBack: true, sent: [2, 1], kept: [2, 1] },
    { id: "part_sent_all_refunded", why: "one shirt had left; the rest will not", status: "refunded", allBack: true, sent: [1, 0], kept: [1, 0] },
    { id: "came_back", why: "one shirt came back and was refunded", sent: [2, 1], returns: [back("shirt", 1, 1)], refunds: [refunded([["shirt", 1, 1]])], kept: [1, 1] },
    { id: "on_its_way_back", why: "a return accepted and not here yet", sent: [2, 1], returns: [back("shirt", 1, 0, { status: "approved" })], kept: [2, 1] },
    { id: "return_called_off", why: "a return that never happened", sent: [2, 1], returns: [back("shirt", 1, 0, { status: "cancelled" })], kept: [2, 1] },
    { id: "all_back_refunded", why: "all of it came back, then the money", status: "refunded", allBack: true, sent: [2, 1], returns: [back("shirt", 2, 2), back("scarf", 1, 1)], kept: [0, 0] },
    { id: "returned", why: "the courier brought it all back", status: "returned", sent: [2, 1], returns: [back("shirt", 2, 2), back("scarf", 1, 1)], kept: [0, 0] },
    { id: "returned_out_again", why: "a booking called off was carried after all: one shirt of an order that had come back is out", status: "returned", sent: [2, 1], returns: [back("shirt", 1, 1), back("scarf", 1, 1)], kept: [1, 0] },
    { id: "back_damaged", why: "both shirts came back and one cannot be sold again", sent: [2, 1], returns: [back("shirt", 2, 2, { damaged: 1 })], refunds: [refunded([["shirt", 2, 2]])], kept: [1, 1] },
    { id: "returned_damaged", why: "all of it came back, the scarf torn", status: "returned", sent: [2, 1], returns: [back("shirt", 2, 2), back("scarf", 1, 1, { damaged: 1 })], kept: [0, 1] },
    { id: "refunded_damaged", why: "the same once the money went back", status: "refunded", allBack: true, sent: [2, 1], returns: [back("shirt", 2, 2), back("scarf", 1, 1, { damaged: 1 })], kept: [0, 1] },
    { id: "back_uncounted", why: "a unit back of an item whose stock is not counted: nothing is restocked, and nothing is lost", sent: [2, 1], returns: [back("shirt", 1, 1, { uncounted: true })], kept: [1, 1] },
    { id: "sent_after_a_return", why: "one shirt came back whole while the other still waits to be sent", status: "confirmed", sent: [1, 0], returns: [back("shirt", 1, 1)], kept: [1, 1] },
  ];
  await run(`INSERT INTO products (id, name, slug, price_minor, is_active) VALUES ('shirt', 'Shirt', 'shirt', 80000, 1), ('scarf', 'Scarf', 'scarf', 20000, 1)`);
  const LINES = [["shirt", 2, 80_000, 50_000], ["scarf", 1, 20_000, 10_000]] as const;
  for (const { id, status = "delivered", allBack, sent = [0, 0], refunds = [], returns = [], withheld } of CASES) {
    await run(`INSERT INTO orders (id, customer_name, customer_phone, requires_shipping, subtotal_amount_minor, total_amount_minor, balance_due_minor, status, payment_method, created_at, updated_at)
      VALUES ('${id}', 'Buyer', '+8801712345678', 0, 180000, 180000, 180000, 'confirmed', 'cod', 1780000000, 1780000000)`);
    for (const [index, [item, quantity, price, cost]] of LINES.entries()) {
      await run(`INSERT INTO order_items (id, order_id, product_id, quantity, unit_price_minor, line_subtotal_minor, fulfillment_type, fulfilled_quantity) VALUES ('${id}_${item}', '${id}', '${item}', ${quantity}, ${price}, ${price * quantity}, 'ship', ${sent[index]})`);
      await run(`UPDATE order_items SET unit_cost_minor = ${cost} WHERE id = '${id}_${item}'`);
    }
    for (const [index, entry] of returns.entries()) {
      await run(`INSERT INTO order_returns (id, order_id, status, reason, actor_type, source) VALUES ('${id}_r${index}', '${id}', 'requested', 'Size', 'admin', 'admin')`);
      await run(`INSERT INTO order_return_lines (id, return_id, order_id, order_item_id, inventory_tracked, requested_quantity, approved_quantity) VALUES ('${id}_r${index}_l', '${id}_r${index}', '${id}', '${id}_${entry.item}', 0, ${entry.approved}, 0)`);
      if (entry.status !== "cancelled") {
        await run(`UPDATE order_return_lines SET approved_quantity = ${entry.approved} WHERE id = '${id}_r${index}_l'`);
        await run(`UPDATE order_returns SET status = 'approved' WHERE id = '${id}_r${index}'`);
        await run(`UPDATE order_return_lines SET received_quantity = ${entry.received}, damaged_quantity = ${entry.damaged}, ${entry.uncounted ? "untracked_quantity" : "restock_quantity"} = ${entry.received - entry.damaged} WHERE id = '${id}_r${index}_l'`);
      }
      if (entry.status !== "approved") await run(`UPDATE order_returns SET status = '${entry.status}' WHERE id = '${id}_r${index}'`);
    }
    for (const [index, entry] of refunds.entries()) {
      await run(`INSERT INTO order_refunds (id, order_id, status, currency, amount_minor, price_reduction) VALUES ('${id}_m${index}', '${id}', '${entry.status ?? "refunded"}', 'BDT', 1000, ${entry.cheaper ? 1 : 0})`);
      for (const [item, units, wereBack = 0] of entry.lines) await run(`INSERT INTO order_refund_lines (id, refund_id, order_id, order_item_id, quantity, back_quantity) VALUES ('${id}_m${index}_${item}', '${id}_m${index}', '${id}', '${id}_${item}', ${units}, ${wereBack})`);
    }
    if (withheld) await run(`INSERT INTO order_withheld_units (id, refund_group_id, order_id, order_item_id, quantity) VALUES ('${id}_w', '${id}_g', '${id}', '${id}_shirt', ${withheld})`);
    await run(`UPDATE orders SET status = '${status}'${allBack ? ", payment_status = 'refunded', balance_due_minor = 0" : ""} WHERE id = '${id}'`);
  }
  const margins = new Map((await readOrderMargins(db, undefined, 100)).map((margin) => [margin.orderId, margin]));
  const of = (id: string) => {
    const margin = margins.get(id)!;
    const units = Object.fromEntries(margin.lines.map((line) => [line.productId, line.unitsKept]));
    return { kept: [units.shirt, units.scarf], unitsKept: margin.unitsKept, unitsCosted: margin.unitsCosted, costMinor: margin.costMinor };
  };
  for (const { id, why, kept: [shirts, scarf] } of CASES) {
    expect(of(id), `${id}: ${why}`).toEqual({ kept: [shirts, scarf], unitsKept: shirts + scarf, unitsCosted: shirts + scarf, costMinor: shirts * 50_000 + scarf * 10_000 });
  }
  const ctx = await createAnalyticsContext(db, "UTC", new Date(1_780_000_000_000));
  const report = await getAnalyticsReportPage(ctx, "profit_by_product", { from: "2026-05-01", to: "2026-06-17", page: 1, pageSize: 50 }, { customers: true, costs: true });
  const total = (index: 0 | 1) => CASES.reduce((sum, entry) => sum + entry.kept[index], 0);
  expect(Object.fromEntries(report.rows.filter((row) => !row.id.startsWith("__")).map((row) => [row.id, [row.values.items_kept, row.values.costed_items, row.values.cost_of_goods, row.values.cost_coverage]]))).toEqual({
    shirt: [total(0), total(0), total(0) * 50_000, 100], scarf: [total(1), total(1), total(1) * 10_000, 100],
  });
}
