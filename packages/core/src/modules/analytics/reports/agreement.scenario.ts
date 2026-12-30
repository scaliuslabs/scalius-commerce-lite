// Test-only: every surface that shows a merchant a number, compared with the
// plain recount (agreement.recount.ts) over one random store history. The D1
// and PostgreSQL tests run it with their own database.
import type { Database } from "@scalius/database/client";
import { ANALYTICS_REPORTS, analyticsReport, type AnalyticsReportId } from "@scalius/shared/analytics-reports";
import { analyticsComparisonRange, analyticsRangeDays, analyticsToday, type AnalyticsGranularity, type AnalyticsRange } from "@scalius/shared/analytics-period";
import { fromMinor } from "@scalius/shared/money";
import { getDailyActivityData, getDashboardHomeSummary } from "../dashboard.service";
import { sealAnalyticsDays } from "../rollup";
import { groups, readSourceRows, Recount, type Counted, type Line } from "./agreement.recount";
import { Dice, writeHistory, type HistoryStore } from "./agreement.history";
import { createAnalyticsContext, type AnalyticsContext } from "./context";
import { getAnalyticsOverview, type OverviewPeriod, type SalesMeasures } from "./overview";
import { exportAnalyticsReport, getAnalyticsReportPage } from "./service";

const NOW = Date.UTC(2026, 5, 17, 9, 30) / 1000;
const FROM = Date.UTC(2026, 0, 20) / 1000;
const DAY = 86_400;
const ZONES = ["Asia/Dhaka", "America/New_York", "Asia/Kathmandu", "UTC"] as const;
const ACCESS = { customers: true, costs: true };
const str = (value: unknown) => value === null || value === undefined ? "" : String(value);
const num = (value: unknown) => Number(value ?? 0);

type Cells = Record<string, number | string | null>;

/** Stock as it is now has no history to recount (inventory's own tests hold it). */
const STOCK_SNAPSHOTS: readonly AnalyticsReportId[] = ["inventory_by_location", "inventory_on_hand"];
const SURFACES = [
  "Overview", "Overview days", "Overview series", "Overview channel", "Overview payment method", "Overview city", "Overview delivery zone", "Overview location",
  ...ANALYTICS_REPORTS.map(({ id }) => id).filter((id) => !STOCK_SNAPSHOTS.includes(id)), "Report CSV", "Home", "Home days", "Order page", "Customer page",
];

/** Collects the differences and says which surfaces and measures they are on. */
export class Agreement {
  checked = 0;
  private readonly surfaces = new Set<string>();
  readonly differences = new Map<string, { count: number; example: string }>();
  same(surface: string, measure: string, expected: unknown, actual: unknown, where: string): void {
    this.checked += 1;
    this.surfaces.add(surface);
    const close = typeof expected === "number" && typeof actual === "number" ? Math.abs(expected - actual) < 1e-6 : expected === actual;
    if (close) return;
    const key = `${surface} / ${measure}`;
    const found = this.differences.get(key) ?? { count: 0, example: `${where}: recount ${JSON.stringify(expected)}, shown ${JSON.stringify(actual)}` };
    found.count += 1;
    this.differences.set(key, found);
  }
  rows(surface: string, expected: Map<string, Cells>, actual: Map<string, Cells>, where: string): void {
    for (const id of new Set([...expected.keys(), ...actual.keys()])) {
      const want = expected.get(id);
      const shown = actual.get(id);
      if (!want || !shown) {
        this.same(surface, "rows", want ? "present" : "absent", shown ? "present" : "absent", `${where} ${id}`);
        continue;
      }
      for (const [key, value] of Object.entries(want)) this.same(surface, key, value, shown[key], `${where} ${id}`);
    }
  }
  /** What is wrong, and which surface the history never reached. */
  report(): string {
    const unreached = SURFACES.filter((surface) => !this.surfaces.has(surface)).map((surface) => `${surface}: never compared`);
    return [...unreached, ...[...this.differences].map(([key, { count, example }]) => `${key}: ${count} wrong; ${example}`)].join("\n");
  }
}

const percent = (part: number, whole: number) => whole > 0 ? (part / whole) * 100 : null;
const total = <T>(items: readonly T[], of: (item: T) => number) => items.reduce((sum, item) => sum + of(item), 0);

function overviewCells(measures: SalesMeasures): Cells {
  return {
    orders: measures.orders, gross_sales: measures.grossSales, discounts: measures.discounts, returns: measures.returns, net_sales: measures.netSales, shipping: measures.shipping, charges: measures.charges,
    taxes: measures.taxes, total_sales: measures.totalSales, net_items_sold: measures.netItemsSold, average_order_value: measures.averageOrderValue,
  };
}

/** What each report must hold for a range, by row id. */
function expectedReport(recount: Recount, ctx: AnalyticsContext, id: AnalyticsReportId, range: AnalyticsRange, granularity: AnalyticsGranularity): Map<string, Cells> {
  const { rows } = recount;
  const sales = recount.sales(range);
  const lines = sales.flatMap((order) => order.lines);
  const beside = total(sales, (order) => order.beside);
  const besideTax = total(sales, (order) => order.besideTax);
  const named = (list: Array<Record<string, unknown>>, key: unknown) => str(list.find((entry) => entry.id === key)?.name);
  const ordersBy = (key: (order: Counted) => string, extra: (order: Counted) => Cells) => new Map([...groups(sales, key)].map(([group, orders]) => {
    const { net_items_sold: _units, ...measures } = recount.measures(orders);
    return [group, { ...extra(orders[0]!), ...measures }];
  }));
  /** Money given back beside the returned goods: its own row, so the report adds up to the overview. */
  const besideRow = (cells: Cells): Array<[string, Cells]> => beside === 0 ? [] : [["__beside_goods", cells]];
  const linesBy = (key: (line: Line) => string, extra: (line: Line) => Cells) => new Map([
    ...[...groups(lines, key)].map(([group, own]): [string, Cells] => [group, { ...extra(own[0]!), ...recount.lineMeasures(own) }]),
    ...besideRow({ net_items_sold: 0, gross_sales: 0, discounts: 0, returns: beside, net_sales: -beside }),
  ]);
  const product = (line: Line) => rows.products.find((entry) => entry.id === line.product);
  const bucketOf = (at: { day: string }) => recount.bucket(at, range, granularity, ctx.weekStart);
  const now = Math.floor(ctx.now.getTime() / 1000);
  const liveVariants = rows.variants.filter((variant) => variant.deleted_at === null && rows.products.some((entry) => entry.id === variant.product_id && entry.deleted_at === null) && num(variant.track_inventory) === 1);

  switch (id) {
    case "sales_over_time": return new Map([...groups(sales, bucketOf)].map(([key, orders]) => [key, { ...recount.measures(orders) }]));
    case "sales_by_product": return linesBy((line) => line.product, (line) => ({ product: str(product(line)?.name) || line.name }));
    case "sales_by_variant": return linesBy((line) => line.variant ?? `product:${line.product}`, () => ({}));
    case "sales_by_category": return linesBy((line) => str(product(line)?.category_id), (line) => ({ category: named(rows.categories, product(line)?.category_id) }));
    case "sales_by_brand": return linesBy((line) => str(product(line)?.brand_id), () => ({}));
    case "sales_by_collection": return new Map(rows.collections.flatMap((collection) => {
      const config = JSON.parse(str(collection.config)) as { source: string; productIds: string[]; categoryIds: string[] };
      const own = lines.filter((line) => config.source === "manual" ? config.productIds.includes(line.product) : config.categoryIds.includes(str(product(line)?.category_id)));
      return own.length ? [[str(collection.id), { ...recount.lineMeasures(own) }] as const] : [];
    }));
    case "sales_by_discount": {
      const used: Array<{ key: string; order: Counted; amount: number; method: string }> = [];
      for (const order of sales) {
        const own = rows.allocations.filter((entry) => entry.order_id === order.id && num(entry.discount_amount_minor) > 0);
        const sum = (list: typeof own) => recount.toShop(order.row, total(list, (entry) => num(entry.discount_amount_minor)));
        for (const [key, list] of groups(own, (entry) => `${entry.promotion_id}|${str(entry.promotion_code)}`)) used.push({ key, order, amount: sum(list), method: str(list[0]!.method) });
        const manual = recount.toShop(order.row, num(order.row.discount_amount_minor)) - sum(own);
        if (manual > 0) used.push({ key: "__manual", order, amount: manual, method: "manual" });
      }
      return new Map([...groups(used, (entry) => entry.key)].map(([key, list]) => {
        const measures = recount.measures(list.map((entry) => entry.order));
        return [key, { method: list[0]!.method, orders: list.length, discount_amount: total(list, (entry) => entry.amount), gross_sales: measures.gross_sales, net_sales: measures.net_sales, total_sales: measures.total_sales }];
      }));
    }
    case "sales_by_channel": return ordersBy((order) => `${order.row.channel}|${str(order.row.channel_source)}`, () => ({}));
    case "sales_by_payment_method": return ordersBy((order) => str(order.row.payment_method), () => ({}));
    case "sales_by_city": return ordersBy((order) => str(order.row.city_name), () => ({}));
    case "sales_by_delivery_zone": return ordersBy((order) => `${order.zone}|${order.zoneLabel}`, () => ({}));
    case "sales_by_location": return ordersBy((order) => order.location, (order) => ({ location: named(rows.locations, order.location) }));
    case "customers_top": return new Map([...groups(sales, (order) => order.identity)].map(([key, orders]) => {
      const measures = recount.measures(orders);
      const customer = rows.customers.find((entry) => key === `c:${entry.id}`);
      const ever = recount.orders.filter((order) => order.identity === key && recount.isSale(order));
      return [key, {
        customer: str(customer?.name) || str(orders[0]!.row.customer_name), orders: orders.length, total_sales: measures.total_sales, net_sales: measures.net_sales, average_order_value: measures.average_order_value,
        first_order: recount.day(Math.min(...ever.map((order) => order.at))), last_order: recount.day(Math.max(...orders.map((order) => order.at))),
      }];
    }));
    case "customers_over_time": {
      // New, as the overview counts them: no sales order before the range; they are new on the day of their first order in it.
      const first = new Map<string, Counted>();
      for (const order of [...sales].sort((a, b) => a.at - b.at || (a.id < b.id ? -1 : 1))) {
        if (!first.has(order.identity) && !recount.orders.some((other) => other.identity === order.identity && recount.isSale(other) && other.day < range.from)) first.set(order.identity, order);
      }
      return new Map([...groups(sales, bucketOf)].map(([key, orders]) => {
        const customers = new Set(orders.map((order) => order.identity)).size;
        const fresh = orders.filter((order) => first.get(order.identity) === order);
        return [key, { customers, new_customers: fresh.length, returning_customers: customers - fresh.length, orders: orders.length, new_customer_sales: total(fresh, (order) => order.total) }];
      }));
    }
    case "inventory_by_location": case "inventory_on_hand": return new Map();
    case "inventory_low_stock": return new Map(liveVariants.filter((variant) => rows.products.some((entry) => entry.id === variant.product_id && num(entry.is_active) === 1)).flatMap((variant) => {
      const available = num(variant.stock) - num(variant.reserved_stock);
      // At or under its alert level; without one, sold out.
      if (available > num(variant.low_stock_threshold)) return [];
      const sold = total(recount.orders.filter((order) => recount.isSale(order) && order.row.shop_currency === ctx.currency.code && order.at >= now - 30 * DAY).flatMap((order) => order.lines).filter((line) => line.variant === variant.id), (line) => line.units);
      return [[str(variant.id), { available, units_sold_30_days: sold }] as const];
    }));
    case "inventory_sell_through": return new Map(liveVariants.map((variant) => {
      const sold = total(lines.filter((line) => line.variant === variant.id), (line) => line.units);
      return [str(variant.id), { units_sold: sold, units_on_hand: num(variant.stock), sell_through_rate: percent(sold, sold + num(variant.stock)) }];
    }));
    case "finance_payments": return new Map([...groups(recount.payments(range), (entry) => `${entry.method}|${entry.refund ? "refund" : "payment"}|${entry.status}`)]
      .map(([key, list]) => [key, { transactions: list.length, amount: total(list, (entry) => entry.amount) }]));
    case "finance_refunds": return new Map([...groups(recount.payments(range).filter((entry) => entry.refund && entry.order.row.status !== "incomplete"), (entry) => entry.method)].map(([key, list]) => {
      const of = (...statuses: string[]) => total(list.filter((entry) => statuses.includes(entry.status)), (entry) => entry.amount);
      return [key, { orders: new Set(list.map((entry) => entry.order.id)).size, refunds: list.length, refunded: of("refunded"), pending: of("pending"), failed: of("failed", "cancelled") }];
    }));
    case "finance_cod": return new Map([...groups(sales.filter((order) => order.cod), (order) => order.collected ? "collected" : order.reversed ? "returned_to_sender"
      : ["delivered", "completed"].includes(str(order.row.status)) ? "delivered_unpaid" : order.row.status === "shipped" ? "with_courier" : "not_shipped")].map(([key, orders]) => [key, {
      orders: orders.length, order_value: total(orders, (order) => recount.toShop(order.row, num(order.row.total_amount_minor))),
      collected: key === "collected" ? total(orders, (order) => recount.toShop(order.row, num(rows.cod.find((entry) => entry.order_id === order.id)?.collected_amount_minor))) : 0,
      outstanding: ["collected", "returned_to_sender"].includes(key) ? 0 : total(orders, (order) => recount.toShop(order.row, num(order.row.balance_due_minor))),
    }]));
    case "finance_gift_cards": {
      const open = rows.giftCards.filter((card) => card.status === "active" && num(card.balance_minor) > 0);
      const issued = rows.giftCards.filter((card) => card.source === "manual" && recount.day(num(card.created_at)) >= range.from && recount.day(num(card.created_at)) <= range.to);
      const placed = new Set(recount.placed(range).filter((order) => order.row.shop_currency === ctx.currency.code).map((order) => order.id));
      const spent = rows.giftCardMoves.filter((move) => ["redeem", "release"].includes(str(move.kind)) && placed.has(str(move.order_id)));
      return new Map([
        ["00", { cards: open.length, amount: total(open, (card) => num(card.balance_minor)) }],
        ["03", { cards: issued.length, amount: total(issued, (card) => num(card.initial_amount_minor)) }],
        ["05", { cards: new Set(spent.map((move) => move.gift_card_id)).size, amount: 0 - total(spent, (move) => num(move.amount_minor)) }],
      ]);
    }
    case "taxes": return new Map([
      ...[...groups(lines, (line) => line.taxClass)].map(([key, own]): [string, Cells] => [key, { taxable_sales: recount.lineMeasures(own).net_sales, tax_collected: total(own, (line) => line.tax) }]),
      ...[{ taxable_sales: total(sales, (order) => order.shipping), tax_collected: total(sales, (order) => order.shippingTax) }]
        .filter((cells) => cells.taxable_sales !== 0 || cells.tax_collected !== 0).map((cells): [string, Cells] => ["__shipping", cells]),
      ...[{ taxable_sales: total(sales, (order) => order.charges), tax_collected: total(sales, (order) => order.chargeTax) }]
        .filter((cells) => cells.taxable_sales !== 0 || cells.tax_collected !== 0).map((cells): [string, Cells] => ["__charges", cells]),
      ...(beside === 0 && besideTax === 0 ? [] : [["__beside_goods", { taxable_sales: -beside, tax_collected: besideTax }]] as Array<[string, Cells]>),
    ]);
    case "delivery_performance": {
      const placed = new Map(recount.placed(range).filter((order) => order.row.shop_currency === ctx.currency.code && order.row.status !== "incomplete").map((order) => [order.id, order]));
      const parcels = rows.shipments.filter((parcel) => placed.has(str(parcel.order_id)) && !["cancelled", "creating"].includes(str(parcel.status)));
      return new Map([...groups(parcels, (parcel) => str(parcel.courier_name).trim() || (parcel.provider_type === "manual" ? "__own_courier" : str(parcel.provider_type)))].map(([key, list]) => {
        const of = (status: string) => list.filter((parcel) => parcel.status === status).length;
        return [key, { parcels: list.length, delivered: of("delivered"), returned: of("returned"), in_transit: of("in_transit"), delivery_rate: percent(of("delivered"), of("delivered") + of("returned")) }];
      }));
    }
    case "abandoned_checkouts": {
      // One order recovers one checkout: the shopper's latest before it.
      const saved = rows.abandoned.map((left) => ({
        id: str(left.id), at: num(left.created_at), phone: left.customer_phone, day: recount.day(num(left.created_at)),
        order: left.customer_phone === null ? undefined : recount.orders.filter((order) => recount.isSale(order) && order.row.customer_phone === left.customer_phone && order.at >= num(left.created_at) && order.at < num(left.updated_at) + 7 * DAY)
          .sort((a, b) => a.at - b.at || (a.id < b.id ? -1 : 1))[0],
      }));
      const recovers = (left: (typeof saved)[number]) => left.order !== undefined && !saved.some((other) => other.order === left.order && (other.at > left.at || (other.at === left.at && other.id > left.id)));
      return new Map([...groups(saved.filter((left) => left.day >= range.from && left.day <= range.to), bucketOf)].map(([key, list]) => {
        const reachable = list.filter((left) => left.phone !== null).length;
        const recovered = list.filter(recovers);
        return [key, {
          abandoned_checkouts: list.length, reachable, recovered: recovered.length, recovery_rate: percent(recovered.length, reachable),
          recovered_sales: total(recovered, (left) => left.order!.row.shop_currency === ctx.currency.code ? left.order!.total : 0),
        }];
      }));
    }
    case "profit_by_product": return new Map([
      ...[...groups(lines, (line) => line.product)].map(([key, own]): [string, Cells] => {
        const costed = own.filter((line) => line.cost !== null);
        const cost = total(costed, (line) => line.cost! * line.kept);
        const net = recount.lineMeasures(costed).net_sales;
        return [key, {
          items_kept: total(own, (line) => line.kept), costed_items: total(costed, (line) => line.kept), net_sales: recount.lineMeasures(own).net_sales,
          // Nothing of it has a cost: no cost and no profit to show.
          cost_of_goods: costed.length > 0 ? cost : null, gross_profit: costed.length > 0 ? net - cost : null, gross_margin: percent(net - cost, net),
        }];
      }),
      ...besideRow({ items_kept: 0, costed_items: 0, net_sales: -beside, cost_of_goods: 0, gross_profit: -beside }),
    ]);
  }
}

/** Reports whose every row is a bucket or a fixed state: a missing expected row is an empty one. */
const FILLED = new Set<AnalyticsReportId>(["sales_over_time", "customers_over_time", "abandoned_checkouts", "finance_cod", "finance_gift_cards"]);

function parseCsv(body: string): string[][] {
  return body.replace(/^\uFEFF/, "").split("\n").map((line) => [...line.matchAll(/"((?:[^"]|"")*)"/g)].map((cell) => cell[1]!.replaceAll('""', '"')));
}

async function compareReports(agreement: Agreement, recount: Recount, ctx: AnalyticsContext, range: AnalyticsRange, granularity: AnalyticsGranularity, where: string): Promise<void> {
  const whole = recount.measures(recount.sales(range));
  for (const { id } of ANALYTICS_REPORTS) {
    if (STOCK_SNAPSHOTS.includes(id)) continue;
    const report = analyticsReport(id);
    const query = { ...range, granularity, pageSize: 100 };
    const page = await getAnalyticsReportPage(ctx, id, query, ACCESS);
    const shown = new Map(page.rows.map((row) => [row.id, row.values]));
    const expected = expectedReport(recount, ctx, id, range, granularity);
    if (FILLED.has(id)) {
      for (const [key, values] of shown) {
        if (expected.has(key)) continue;
        const sum = total(report.columns.filter((column) => column.summable || column.key === "amount"), (column) => Math.abs(num(values[column.key])));
        agreement.same(id, "empty rows", 0, sum, `${where} ${key}`);
        shown.delete(key);
      }
    }
    agreement.rows(id, expected, shown, where);
    // Totals: what the rows add up to, and for a sales report the overview's own totals.
    for (const column of report.columns) {
      if (!column.summable) continue;
      agreement.same(id, `total ${column.key}`, total([...expected.values()], (row) => num(row[column.key])), page.totals[column.key], where);
      if (id.startsWith("sales_") && id !== "sales_by_discount" && id !== "sales_by_collection" && column.key in whole) {
        agreement.same(id, `total ${column.key} against the overview`, whole[column.key as keyof typeof whole], page.totals[column.key], where);
      }
    }
    // The file says what the screen says, in cells a spreadsheet adds up.
    const file = await exportAnalyticsReport(ctx, id, query, ACCESS, "csv");
    const cells = parseCsv(file.artifact.chunks.join(""));
    agreement.same(`${id} CSV`, "rows", page.rows.length + 1 + (report.columns.some((column) => column.summable) ? 1 : 0), cells.length, where);
    [...page.rows.map((row) => row.values), page.totals].forEach((values, index) => report.columns.forEach((column, at) => {
      if (column.type !== "money" && column.type !== "count") return;
      const value = values[column.key] ?? null;
      const text = value === null ? "" : column.type === "money" ? fromMinor(Number(value), ctx.currency.decimalPlaces).toFixed(ctx.currency.decimalPlaces) : String(value);
      if (at > 0 && cells[index + 1]) agreement.same("Report CSV", "numbers", text, cells[index + 1]![at], `${where} ${id}`);
    }));
  }
}

function compareOverviewPeriod(agreement: Agreement, recount: Recount, period: OverviewPeriod, range: AnalyticsRange, where: string): void {
  const sales = recount.sales(range);
  const surface = "Overview";
  const same = (measure: string, expected: unknown, actual: unknown) => agreement.same(surface, measure, expected, actual, where);
  for (const [key, value] of Object.entries(recount.measures(sales))) same(key, value, overviewCells(period.totals)[key]);
  const byDay = groups(sales, (order) => order.day);
  for (const { date, ...measures } of period.days) agreement.rows("Overview days", new Map([[date, { ...recount.measures(byDay.get(date) ?? []) }]]), new Map([[date, overviewCells(measures)]]), where);
  const breakdown = (name: string, key: (order: Counted) => string, rows: OverviewPeriod["breakdowns"]["city"], rowKey: (row: (typeof rows)[number]) => string) => agreement.rows(`Overview ${name}`,
    new Map([...groups(sales, key)].map(([group, orders]) => [group, { ...recount.measures(orders) }])), new Map(rows.map((row) => [rowKey(row), overviewCells(row)])), where);
  breakdown("channel", (order) => `${order.row.channel}|${str(order.row.channel_source)}`, period.breakdowns.channel, (row) => `${row.key}|${row.label}`);
  breakdown("payment method", (order) => str(order.row.payment_method), period.breakdowns.paymentMethod, (row) => row.key);
  breakdown("city", (order) => str(order.row.city_name), period.breakdowns.city, (row) => row.key);
  breakdown("delivery zone", (order) => order.zone, period.breakdowns.deliveryZone, (row) => row.key);
  breakdown("location", (order) => order.location, period.breakdowns.location, (row) => row.key);
  const identities = groups(sales, (order) => order.identity);
  const fresh = [...identities.keys()].filter((identity) => !recount.orders.some((order) => order.identity === identity && recount.isSale(order) && order.day < range.from));
  same("customers", identities.size, period.customers.customers);
  same("new customers", fresh.length, period.customers.newCustomers);
  same("returning customers", identities.size - fresh.length, period.customers.returningCustomers);
  const cod = sales.filter((order) => order.cod);
  same("COD orders", cod.length, period.payments.codOrders);
  same("returned to sender", cod.filter((order) => order.reversed && !order.collected).length, period.payments.returnedToSender);
  const placed = recount.placed(range).filter((order) => order.row.status !== "incomplete");
  const own = placed.filter((order) => order.row.shop_currency === recount.currency);
  // An order's refunds are converted together; the refund reports convert each of theirs.
  const refunds = groups(recount.payments(range).filter((entry) => entry.refund && entry.status === "refunded" && entry.order.row.status !== "incomplete"), (entry) => entry.order.id);
  same("refunded", total([...refunds.values()], (list) => recount.toShop(list[0]!.order.row, total(list, (entry) => entry.minor))), period.payments.refunded);
  same("placed", own.length, period.cancellations.placed);
  same("cancelled", own.filter((order) => order.row.status === "cancelled").length, period.cancellations.cancelled);
  same("other currency orders", placed.length - own.length, period.otherCurrencyOrders);
}

async function compareHome(agreement: Agreement, recount: Recount, db: Database, timeZone: string, now: Date, decimals: number): Promise<void> {
  const today = analyticsToday(timeZone, now);
  const month = { from: `${today.slice(0, 7)}-01`, to: today };
  const lastTo = analyticsComparisonRange({ from: month.from, to: month.from }, "previous_period")!.to;
  const last = { from: `${lastTo.slice(0, 7)}-01`, to: lastTo };
  const { stats } = await getDashboardHomeSummary(db, 0, timeZone, now);
  const days = await getDailyActivityData(db, 30, timeZone, now);
  const major = (minor: number) => fromMinor(minor, decimals);
  for (const [name, range, shown] of [["this month", month, stats.currentMonth], ["last month", last, stats.lastMonth]] as const) {
    const counted = recount.measures(recount.sales(range));
    agreement.same("Home", "orders", counted.orders, shown.orders, `${name} ${timeZone}`);
    agreement.same("Home", "revenue", major(counted.total_sales), shown.revenue, `${name} ${timeZone}`);
  }
  const first = { from: days[0]!.date, to: today };
  const fresh = groups([...groups(recount.sales(first), (order) => order.identity)].flatMap(([identity, orders]) => {
    const earliest = orders.reduce((a, b) => (b.at < a.at || (b.at === a.at && b.id < a.id) ? b : a));
    return recount.orders.some((order) => order.identity === identity && recount.isSale(order) && order.day < first.from) ? [] : [earliest];
  }), (order) => order.day);
  for (const day of days) {
    agreement.same("Home days", "new customers", fresh.get(day.date)?.length ?? 0, day.newCustomers, `${day.date} ${timeZone}`);
    const counted = recount.measures(recount.sales({ from: day.date, to: day.date }));
    agreement.same("Home days", "orders", counted.orders, day.orders, `${day.date} ${timeZone}`);
    agreement.same("Home days", "revenue", major(counted.total_sales), day.revenue, `${day.date} ${timeZone}`);
  }
}

/** The order page and the customer page against the same recount. */
async function comparePages(agreement: Agreement, recount: Recount, store: HistoryStore): Promise<void> {
  for (const order of recount.orders) {
    // Once an order gave money back, its total sales is what its page says: kept and still due, up to its total (a second payment is no sale).
    const paid = total(recount.rows.payments.filter((entry) => entry.order_id === order.id && !recount.setAside(entry) && entry.payment_type !== "refund" && entry.status === "succeeded"), (entry) => num(entry.amount_minor));
    const back = total(recount.rows.payments.filter((entry) => entry.order_id === order.id && !recount.setAside(entry) && entry.payment_type === "refund" && entry.status === "refunded"), (entry) => num(entry.amount_minor));
    const plain = order.row.currency_code === order.row.shop_currency && !order.reversed && recount.isSale(order) && order.lines.length === recount.rows.items.filter((item) => item.order_id === order.id).length
      && !recount.rows.returnLines.some((line) => line.order_id === order.id) && !recount.rows.disputes.some((entry) => entry.order_id === order.id);
    const whole = num(order.row.total_amount_minor);
    if (plain && back > 0) agreement.same("Order page", "kept", Math.min(whole, paid - back + num(order.row.balance_due_minor)), order.total, order.id);
  }
  const stats = await store.all<Record<string, unknown>>("SELECT customer_id, orders_count, total_spent_minor FROM customer_order_stats");
  for (const row of stats) {
    const own = recount.orders.filter((order) => order.row.customer_id === row.customer_id && order.row.status !== "incomplete");
    agreement.same("Customer page", "orders", own.length, num(row.orders_count), str(row.customer_id));
    const spent = total(own, (order) => {
      const kept = Math.max(0, num(order.row.paid_amount_minor) - num(order.row.disputed_minor));
      return order.row.currency_code === order.row.shop_currency ? kept : Math.round(kept * num(order.row.total_shop_minor) / num(order.row.total_amount_minor));
    });
    agreement.same("Customer page", "amount spent", spent, num(row.total_spent_minor), str(row.customer_id));
  }
}

/** Midnights of every zone around month ends and the spring clock change, and the clock change itself. */
const EDGES = [Date.UTC(2026, 2, 8, 7) / 1000, ...["2026-02-01", "2026-03-01", "2026-03-08", "2026-03-09", "2026-04-01", "2026-05-01", "2026-05-18", "2026-06-01", "2026-06-17"]
  .flatMap((day) => ["T00:00:00Z", "T00:00:00+06:00", "T00:00:00+05:45", "T00:00:00-05:00", "T00:00:00-04:00"].map((time) => Date.parse(day + time) / 1000))].filter((at) => at < NOW - 1);

/** One history, compared on every surface over random ranges in every zone. */
export async function compareEverySurface(db: Database, raw: Pick<HistoryStore, "run" | "all">, seed: string, options: { orders: number; ranges: number }): Promise<Agreement> {
  const agreement = new Agreement();
  const now = new Date(NOW * 1000);
  const store: HistoryStore = { ...raw, seal: async () => { await sealAnalyticsDays(db, now, { holes: true }); } };
  await writeHistory(store, seed, { orders: options.orders, from: FROM, to: NOW - 1, edges: EDGES });
  const rows = await readSourceRows(store.all);
  const dice = new Dice(`${seed}/ranges`);
  const day = (offset: number) => new Date((NOW - offset * DAY) * 1000).toISOString().slice(0, 10);
  for (const timeZone of ZONES) {
    const ctx = await createAnalyticsContext(db, timeZone, now);
    const recount = new Recount(rows, ctx.currency.code, timeZone);
    for (let n = 0; n < options.ranges; n += 1) {
      const from = dice.int(0, 148);
      const range = n === 0 ? { from: day(148), to: day(-1) } : { from: day(from), to: day(dice.int(0, from)) };
      const granularity = analyticsRangeDays(range) <= 92 ? dice.pick(["day", "week", "month"] as const) : dice.pick(["week", "month"] as const);
      const where = `${range.from}..${range.to} ${granularity} ${timeZone}`;
      const comparison = dice.pick(["previous_period", "previous_year", "none"] as const);
      const overview = await getAnalyticsOverview(ctx, { range, comparison, granularity });
      compareOverviewPeriod(agreement, recount, overview.current, range, where);
      if (overview.previous) compareOverviewPeriod(agreement, recount, overview.previous, analyticsComparisonRange(range, comparison)!, `${where} previous`);
      const buckets = groups(recount.sales(range), (order) => recount.bucket(order, range, granularity, ctx.weekStart));
      for (const point of overview.series) agreement.rows("Overview series", new Map([[point.key, { ...recount.measures(buckets.get(point.key) ?? []) }]]), new Map([[point.key, overviewCells(point.current)]]), where);
      await compareReports(agreement, recount, ctx, range, granularity, where);
    }
    await compareHome(agreement, recount, db, timeZone, now, ctx.currency.decimalPlaces);
    if (timeZone === ZONES[0]) await comparePages(agreement, recount, store);
  }
  return agreement;
}
