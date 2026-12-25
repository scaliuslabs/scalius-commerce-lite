// Test-only: what each order earned (margins.ts) over one random store history,
// against the plain recount of its rows and against the Profit by product
// report. The D1 and PostgreSQL tests run it with their own database.
import { expect } from "vitest";
import type { Database } from "@scalius/database/client";
import { writeHistory, type HistoryStore } from "../analytics/reports/agreement.history";
import { readSourceRows, Recount } from "../analytics/reports/agreement.recount";
import { createAnalyticsContext } from "../analytics/reports/context";
import { getAnalyticsReportPage } from "../analytics/reports/service";
import { readOrderMargins } from "./margins";

const NOW = Date.UTC(2026, 5, 17, 9, 30) / 1000;
const FROM = Date.UTC(2026, 0, 20) / 1000;

export async function compareMargins(db: Database, raw: Pick<HistoryStore, "run" | "all">, seed: string): Promise<void> {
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
      taxMinor: sold ? order.taxes : 0,
      costMinor: sold ? sum(costed, (line) => line.cost! * line.units) : 0,
      unitsKept: sold ? order.units : 0,
      unitsCosted: sold ? sum(costed, (line) => line.units) : 0,
      lines: sold ? order.lines.map((line) => ({
        orderItemId: line.id, productId: line.product, variantId: line.variant, quantity: line.quantity, returnedQuantity: line.quantity - line.units,
        netSalesMinor: line.gross - line.disc - line.returns, unitCostMinor: line.cost,
      })) : [],
    });
  }

  // The history holds what the comparison is for: else it proves nothing.
  const sales = recount.orders.filter((order) => recount.isSale(order));
  const holds = {
    returned: sales.some((order) => order.lines.some((line) => line.units > 0 && line.units < line.quantity)),
    refundedInPart: sales.some((order) => !order.reversed && order.beside !== 0),
    taxInside: sales.some((order) => order.row.prices_include_tax === 1 && order.taxes > 0),
    foreign: sales.some((order) => order.row.currency_code !== order.row.shop_currency),
    giftCard: sales.some((order) => order.lines.length < rows.items.filter((item) => item.order_id === order.id).length),
    noCost: sales.some((order) => order.lines.some((line) => line.cost === null)),
  };
  expect(Object.entries(holds).filter(([, held]) => !held), seed).toEqual([]);

  const ctx = await createAnalyticsContext(db, "UTC", new Date(NOW * 1000));
  const report = await getAnalyticsReportPage(ctx, "profit_by_product", { from: "2026-01-20", to: "2026-06-17", page: 1, pageSize: 50 }, { customers: true, costs: true });
  const counted = margins.filter((margin) => margin.counted && margin.currency === ctx.currency.code);
  expect({
    net_items_sold: sum(counted, (margin) => margin.unitsKept),
    costed_items: sum(counted, (margin) => margin.unitsCosted),
    net_sales: sum(counted, (margin) => margin.netSalesMinor),
    cost_of_goods: sum(counted, (margin) => margin.costMinor),
  }, seed).toEqual({
    net_items_sold: report.totals.net_items_sold, costed_items: report.totals.costed_items,
    net_sales: report.totals.net_sales, cost_of_goods: report.totals.cost_of_goods,
  });
}

/** Parcels and payments in every state that changes what was charged; the expected answer beside each. */
export async function compareCharges(db: Database, run: (statement: string) => Promise<void>): Promise<void> {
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
  for (const { id, status = "confirmed", currency = "BDT", fx = "1", parcels = [], payments = [] } of CASES) {
    await run(`INSERT INTO orders (id, customer_name, customer_phone, requires_shipping, currency_code, currency_decimal_places, shop_currency, fx_rate, fx_source,
        subtotal_amount_minor, total_amount_minor, balance_due_minor, status, payment_method, created_at, updated_at)
      VALUES ('${id}', 'Buyer', '+8801712345678', 0, '${currency}', 2, 'BDT', '${fx}', '${currency === "BDT" ? "same_currency" : "manual"}', 10000, 10000, 10000, '${status}', 'cod', 1780000000, 1780000000)`);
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
