// The SQL the reports are built from. An order's own figures have one source:
// its row in the analytics projection (`analytics_order_facts`), whose
// measures are `analyticsFactMeasureSql` for every reader (the overview, Home
// and each report), so no two of them can define a word differently. Reports by
// product read the order lines beside it, measured by the line rules the
// projection's sums are made of. README.md "Metric definitions" states the
// rules in words; keep the two in step.
//
// Portability: plain SQL that D1, TursoDB and the PostgreSQL SQLite-profile
// compiler all run identically. Integer arithmetic only on money (integer
// minor units; `/` truncates on both engines), CASE instead of SQLite's
// two-argument min/max, `= 1` on boolean columns (bigint on PostgreSQL),
// lowercase snake_case aliases (PostgreSQL folds unquoted identifiers).
import { sql, type SQL } from "drizzle-orm";
import { orderItems } from "@scalius/database/schema";
import { analyticsFactMeasureSql, factChargeTaxSql, factFxMultiplierSql, factItemReturnsSql } from "@scalius/database/analytics-rollup";
import { fxMultiplierText, NON_SALES_STATUSES, salesLinesCtesText } from "@scalius/database/analytics-sales-sql";
import { getDecimalPlaces } from "@scalius/shared/currency";
import { zoneOffsetSchedule, type ZoneOffsetSchedule } from "@scalius/shared/commerce-time";
import {
  analyticsBuckets,
  analyticsEpochDay,
  analyticsWeekOffset,
  type AnalyticsGranularity,
  type AnalyticsInstantRange,
  type AnalyticsRange,
} from "@scalius/shared/analytics-period";
import type { WeekDay } from "@scalius/shared/week-start";
import { unitsCostedSql } from "../../order-kernel";

export { NON_SALES_STATUSES, shopMinorSql } from "@scalius/database/analytics-sales-sql";

/**
 * The orders a report reads: placed in the range and kept in the report
 * currency (the shop currency, `orders.shop_currency`). Every money measure
 * is in the shop currency: an order presented in a market's own currency
 * (MARKETS-DESIGN step 6) converts each amount at its locked rate, so
 * nothing ever sums mixed currencies.
 */
export interface SalesScope extends AnalyticsInstantRange {
  currency: string;
}

/**
 * `expr` (minor units of the currency of the order row `alias`) in minor
 * units of the shop currency, for reads that join `orders` directly (payment
 * and refund reports): the same conversion as `shopMinorSql`.
 */
export function orderShopMinorSql(expr: string, shopCurrency: string, alias = "o"): SQL {
  return sql.raw(`(case when ${alias}.currency_code = ${alias}.shop_currency then (${expr}) else cast(round((${expr}) * (${fxMultiplierText(getDecimalPlaces(shopCurrency), alias)}), 0) as bigint) end)`);
}

/**
 * The store zone's offsets over a scope's instants: what `merchantDaySql`
 * maps those instants with. A zone without daylight saving (Asia/Dhaka) has
 * one offset; a US or EU zone adds each change inside the scope.
 */
export function scopeOffsets(timeZone: string, scope: AnalyticsInstantRange): ZoneOffsetSchedule {
  return zoneOffsetSchedule(timeZone, scope.start, scope.endExclusive);
}

/**
 * The merchant calendar day (days since 1970-01-01) of an epoch-second column
 * whose values lie inside the scope the offsets were computed for: the local
 * wall time (instant + the zone's offset at that instant) divided into days.
 * Each offset change is an integer literal computed from a validated range,
 * so the statement binds nothing and runs the same on D1, TursoDB and
 * PostgreSQL; a single-offset zone reads `cast((col + offset) / 86400 as integer)`.
 */
export function merchantDaySql(column: string, offsets: ZoneOffsetSchedule): SQL {
  const offset = offsets.changes.length === 0
    ? String(offsets.initialOffset)
    : `case${[...offsets.changes].reverse().map((change) => ` when ${column} >= ${change.at} then ${change.offset}`).join("")} else ${offsets.initialOffset} end`;
  return sql.raw(`cast((${column} + ${offset}) / 86400 as integer)`);
}

/**
 * The bucket a merchant day falls in, as the epoch day the bucket starts on.
 * Weeks start on the store country's first day (Sunday: `+ 4`); months use
 * their first-day boundaries inside the range (at most 25 literals for a
 * two-year range), so no calendar functions differ between engines.
 */
export function bucketStartSql(dayExpression: SQL, granularity: AnalyticsGranularity, range: AnalyticsRange, weekStart: WeekDay = 0): SQL {
  if (granularity === "day") return dayExpression;
  if (granularity === "week") return sql`(${dayExpression} - ((${dayExpression} + ${sql.raw(String(analyticsWeekOffset(weekStart)))}) % 7))`;
  // Every literal is an integer computed from a validated range.
  const starts = analyticsBuckets(range, "month")
    .map((bucket) => analyticsEpochDay(bucket.key))
    .sort((left, right) => right - left);
  const parts: SQL[] = [sql.raw("(case")];
  for (const start of starts) {
    parts.push(sql` when ${dayExpression} >= ${sql.raw(String(start))} then ${sql.raw(String(start))}`);
  }
  parts.push(sql.raw(` else ${starts[starts.length - 1] ?? 0} end)`));
  return sql.join(parts, sql.raw(""));
}

/** The measures of a sales order's fact `f` a report may read, by name. */
const ORDER_MEASURES = ["gross", "disc", "returns", "shipping", "taxes", "net_units", "charges"] as const;

/**
 * `so`: the sales orders of the scope, one row each, from the projection's
 * covering range index: who and when, the measures, and what a line needs to
 * be measured (rate, tax mode, reversal). `beside` is the money given back
 * beside the returned goods (a goodwill refund, a lost dispute; below zero, a
 * restocking fee kept): what a refund gave back for units it names is those
 * lines' (`nr` of `salesLinesCtes`), the rest belongs to the order, as does
 * `beside_tax`, what it took off the taxes once goods and delivery were gone.
 */
export function salesOrdersCte(scope: SalesScope, options: { costs?: boolean } = {}): SQL {
  return salesOrdersOfCte(sql`analytics_order_facts f
    where f.shop_currency = ${scope.currency} and f.order_count = 1
      and f.created_at >= ${scope.start} and f.created_at < ${scope.endExclusive}`, options);
}

/** Whether a return, a refund or a withheld unit names a line of the order, or it came back or was refunded whole (which may name none): what `costedLinesCtes` asks of. */
const TOUCHED = `, case when f.reversed = 1 or ${["order_return_lines", "order_refund_lines", "order_withheld_units"]
  .map((table) => `exists (select 1 from ${table} t where t.order_id = f.order_id)`).join(" or ")} then 1 else 0 end as touched`;

/** `so` of any sales facts: `facts` is its FROM and WHERE, the facts named `f`, counted ones only (`f.order_count = 1`). `costs`: for `costedLinesCtes`. */
export function salesOrdersOfCte(facts: SQL, options: { costs?: boolean } = {}): SQL {
  const measure = analyticsFactMeasureSql("f");
  return sql`so as materialized (
    select f.order_id as id, f.created_at, f.identity, f.reversed, f.incl,
      case when f.fx_shift is null then 0 else 1 end as fx, ${sql.raw(factFxMultiplierSql("f"))} as fxm,
      f.order_discount, case when f.reversed = 1 then 0 else f.order_tax - f.line_tax_all - ${sql.raw(factChargeTaxSql("f"))} end as shipping_tax,
      case when f.reversed = 1 then 0 else ${sql.raw(factChargeTaxSql("f"))} end as charge_tax,
      ${sql.raw(ORDER_MEASURES.map((name) => `${measure[name]} as ${name}`).join(", "))},
      ${sql.raw(measure.returns)} - ${sql.raw(factItemReturnsSql("f"))} as beside,
      ${sql.raw(measure.taxes)} - (case when f.reversed = 1 then f.line_rev_kept_tax else f.line_kept_tax + f.order_tax - f.line_tax_all end) as beside_tax${sql.raw(options.costs ? TOUCHED : "")}
    from ${facts}
  )`;
}

/** `rq` → `lv`: the lines of `so` with their measures (`salesLinesCtesText`). */
export function salesLinesCtes(): SQL {
  return sql.raw(salesLinesCtesText());
}

/** Where the lines' SQL text takes the kernel's words for the units that cost something. */
const UNITS_COSTED = "/* units costed */";

/**
 * The same lines with the cost of a unit when it was sold (`unit_cost`) and
 * `kept`, the units that cost the store something (`unitsCostedSql`,
 * order-kernel). What the sale is net of and what the goods cost are two
 * questions: a refund takes back money, and only a unit that came back whole, or
 * never left, is on the shelf. Its `so` is asked for `costs`.
 */
export function costedLinesCtes(): SQL {
  const [before, after] = salesLinesCtesText({ unitsCosted: UNITS_COSTED }).split(UNITS_COSTED) as [string, string];
  return sql`${sql.raw(before)}(select ${unitsCostedSql()} from ${orderItems} where ${sql.raw('"order_items"."id" = oi.id')})${sql.raw(after)}`;
}

/** Measures over per-order rows, or dimension groups carrying `order_count`. */
export function orderMeasuresSql(alias = "so", grouped = false): SQL {
  return sql.raw(`${grouped ? `coalesce(sum(${alias}.order_count), 0)` : "count(*)"} as orders,
      coalesce(sum(${alias}.gross), 0) as gross_sales,
      coalesce(sum(${alias}.disc), 0) as discounts,
      coalesce(sum(${alias}.returns), 0) as returns,
      coalesce(sum(${alias}.gross - ${alias}.disc - ${alias}.returns), 0) as net_sales,
      coalesce(sum(${alias}.shipping), 0) as shipping,
      coalesce(sum(${alias}.charges), 0) as charges,
      coalesce(sum(${alias}.taxes), 0) as taxes,
      coalesce(sum(${alias}.gross - ${alias}.disc - ${alias}.returns + ${alias}.shipping + ${alias}.charges + ${alias}.taxes), 0) as total_sales,
      coalesce(sum(${alias}.net_units), 0) as net_items_sold`);
}

/** Line-level measures over merchandise lines of `lv`, in the order the reports' columns have. */
export function lineMeasuresSql(alias = "lv"): SQL {
  return sql.raw(`count(distinct ${alias}.order_id) as orders,
      coalesce(sum(${alias}.quantity - ${alias}.returned_qty), 0) as net_items_sold,
      coalesce(sum(${alias}.gross), 0) as gross_sales,
      coalesce(sum(${alias}.disc), 0) as discounts,
      coalesce(sum(${alias}.returns), 0) as returns,
      coalesce(sum(${alias}.gross - ${alias}.disc - ${alias}.returns), 0) as net_sales`);
}
