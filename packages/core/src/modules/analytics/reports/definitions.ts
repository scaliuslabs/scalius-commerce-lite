// What each catalogued report reads. Every sales figure comes from the
// projection the overview reads (sales-sql.ts). Reports that name
// customers are gated by the caller (the route), not here.
import { sql, type SQL } from "drizzle-orm";
import { factTotalSalesSql } from "@scalius/database/analytics-rollup";
import { collections, productVariants } from "@scalius/database/schema";
import { isNull, asc } from "drizzle-orm";
import {
  analyticsBuckets,
  analyticsDateKeyFromEpochDay,
  analyticsInstantRange,
  analyticsRangeDays,
  type AnalyticsGranularity,
  type AnalyticsRange,
} from "@scalius/shared/analytics-period";
import type { AnalyticsReportId } from "@scalius/shared/analytics-reports";
import { commerceCalendarDateKey } from "@scalius/shared/commerce-time";
import { collectionMembershipForConfig } from "../../collections";
import {
  buildNeedsRestockCondition,
  effectiveLowStockThresholdSql,
  operationalSkuRowPredicate,
  variantOptionLabelSql,
} from "../../products";
import {
  bucketStartSql,
  lineMeasuresSql,
  merchantDaySql,
  NON_SALES_STATUSES,
  orderShopMinorSql,
  salesLinesCtes,
  costedLinesCtes,
  salesOrdersCte,
  scopeOffsets,
  shopMinorSql,
} from "./sales-sql";
import { num, type AnalyticsContext } from "./context";
import { averageOrderValueMinor, percentOf, readOrderBreakdown, type OrderBreakdown, type OverviewBreakdownRow } from "./overview";
import { salesOverTimeSql } from "./sales-over-time-sql";
import type { ReportCell, ReportImplementation, ReportParams, ReportRow, SqlReport } from "./engine";

const DAY_SECONDS = 86_400;
/** Collections a collection report reads (by position), and membership pairs it sends. */
const COLLECTION_REPORT_MAX_COLLECTIONS = 200;
const COLLECTION_REPORT_MAX_PAIRS = 5_000;
/** Abandoned checkouts are kept this many days (`DEFAULT_ABANDONED_CHECKOUT_RETENTION_DAYS`). */
const ABANDONED_RETENTION_DAYS = 30;
/** An abandoned checkout counts as recovered when its phone orders within this many days. */
const ABANDONED_RECOVERY_WINDOW_DAYS = 7;

const NON_SALES = sql.raw(NON_SALES_STATUSES.map((status) => `'${status}'`).join(", "));

function requireRange(params: ReportParams): AnalyticsRange {
  if (!params.range) throw new RangeError("This report needs a date range.");
  return params.range;
}

function requireGranularity(params: ReportParams): AnalyticsGranularity {
  return params.granularity ?? "day";
}

/** A range's exact instants in the store's zone. */
function rangeInstants(ctx: AnalyticsContext, range: AnalyticsRange) {
  return analyticsInstantRange(range, ctx.timeZone);
}

/** The merchant day of a column whose values lie inside the range. */
function rangeDaySql(ctx: AnalyticsContext, range: AnalyticsRange, column: string): SQL {
  return merchantDaySql(column, scopeOffsets(ctx.timeZone, rangeInstants(ctx, range)));
}

/** The sales orders of a range and their lines: `so`, `lv`. */
function salesCtes(ctx: AnalyticsContext, range: AnalyticsRange): SQL {
  return sql`${rangeSalesOrders(ctx, range)}, ${salesLinesCtes()}`;
}

function rangeSalesOrders(ctx: AnalyticsContext, range: AnalyticsRange, options: { costs?: boolean } = {}): SQL {
  return salesOrdersCte({ ...rangeInstants(ctx, range), currency: ctx.currency.code }, options);
}

function finishOrderRow(values: Record<string, ReportCell>): void {
  values.average_order_value = averageOrderValueMinor(num(values.gross_sales), num(values.discounts), num(values.orders));
}

function finishOrderTotals(totals: Record<string, ReportCell>): void {
  totals.average_order_value = averageOrderValueMinor(num(totals.gross_sales), num(totals.discounts), num(totals.orders));
}

/** An order-level breakdown, each order counted once: the overview's own groups, all of them. */
function orderBreakdownReport(breakdown: OrderBreakdown, row: (group: OverviewBreakdownRow) => { id: string; labels: Record<string, string> }): ReportImplementation {
  return {
    kind: "rows",
    async rows(ctx, params) {
      const groups = await readOrderBreakdown(ctx, requireRange(params), breakdown);
      return {
        rows: groups.map((group) => {
          const { id, labels } = row(group);
          return {
            id,
            values: {
              ...labels,
              orders: group.orders,
              gross_sales: group.grossSales,
              discounts: group.discounts,
              returns: group.returns,
              net_sales: group.netSales,
              shipping: group.shipping,
              charges: group.charges,
              taxes: group.taxes,
              total_sales: group.totalSales,
              average_order_value: group.averageOrderValue,
            },
          };
        }),
      };
    },
    finishTotals: finishOrderTotals,
  };
}

/**
 * The row of a line-level report for money given back beside the returned
 * goods: a goodwill refund or a lost dispute names no product, so it is shown
 * as what it is, and the report adds up to the overview's returns and net sales.
 */
const BESIDE_GOODS = "__beside_goods";
const BESIDE_GOODS_SQL = sql.raw("(select coalesce(sum(so.beside), 0) as beside from so) as given where given.beside <> 0");

/** A line-level breakdown over merchandise lines. `labels`: the report's text columns and their expressions. */
function lineDimensionReport(spec: { id: string; labels: Record<string, string>; linked?: true; joins: string; groupBy: string }): SqlReport {
  const labels = Object.entries(spec.labels).map(([key, expression]) => `${expression} as ${key}`).join(", ");
  const besideLabels = Object.keys(spec.labels).map((_, index) => index === 0 ? `'${BESIDE_GOODS}'` : "''").join(", ");
  return {
    kind: "sql",
    async build(ctx, params) {
      return {
        ctes: salesCtes(ctx, requireRange(params)),
        select: sql`select ${sql.raw(spec.id)} as id, ${sql.raw(labels)}${sql.raw(spec.linked ? ", lv.product_id as link_product_id" : "")}, ${lineMeasuresSql("lv")}
          from lv ${sql.raw(spec.joins)}
          group by ${sql.raw(spec.groupBy)}
          union all
          select '${sql.raw(BESIDE_GOODS)}', ${sql.raw(besideLabels)}${sql.raw(spec.linked ? ", null" : "")}, 0, 0, 0, 0, given.beside, -1 * given.beside
          from ${BESIDE_GOODS_SQL}`,
      };
    },
  };
}

/** Rows read through a raw relation with named fields (portable row shapes on every provider). */
async function selectRows(ctx: AnalyticsContext, relation: SQL, fieldNames: readonly string[]): Promise<Array<Record<string, unknown>>> {
  const fields = Object.fromEntries(fieldNames.map((name) => [name, sql`q.${sql.raw(name)}`])) as Record<string, SQL<unknown>>;
  return await ctx.db.select(fields).from(sql`(${relation}) as q`) as Array<Record<string, unknown>>;
}

function bucketRows<T extends Record<string, ReportCell>>(
  ctx: AnalyticsContext,
  range: AnalyticsRange,
  granularity: AnalyticsGranularity,
  found: Map<string, T>,
  empty: () => T,
): ReportRow[] {
  return analyticsBuckets(range, granularity, ctx.weekStart).map((bucket) => ({
    id: bucket.key,
    values: { period: bucket.key, ...(found.get(bucket.key) ?? empty()) },
  }));
}

function bucketKeyOf(value: unknown): string {
  return analyticsDateKeyFromEpochDay(num(value));
}

/** The merchant date of an epoch-second cell, in the store's zone. */
function dateOf(value: ReportCell | undefined, ctx: AnalyticsContext): ReportCell {
  return value === null || value === undefined || value === "" ? null : commerceCalendarDateKey(ctx.timeZone, num(value) * 1000);
}

// ─── Sales ──────────────────────────────────────────────────────────────────

const ORDER_MEASURE_FIELDS = [
  "orders",
  "gross_sales",
  "discounts",
  "returns",
  "net_sales",
  "shipping",
  "charges",
  "taxes",
  "total_sales",
  "net_items_sold",
] as const;

const salesOverTime: ReportImplementation = {
  kind: "rows",
  async rows(ctx, params) {
    const range = requireRange(params);
    const granularity = requireGranularity(params);
    const rows = await selectRows(ctx, await salesOverTimeSql(ctx, range, granularity), ["bucket", ...ORDER_MEASURE_FIELDS]);
    const found = new Map(rows.map((row) => {
      const values: Record<string, ReportCell> = Object.fromEntries(ORDER_MEASURE_FIELDS.map((key) => [key, num(row[key])]));
      finishOrderRow(values);
      return [bucketKeyOf(row.bucket), values];
    }));
    const empty = () => {
      const values: Record<string, ReportCell> = Object.fromEntries(ORDER_MEASURE_FIELDS.map((key) => [key, 0]));
      values.average_order_value = 0;
      return values;
    };
    return { rows: bucketRows(ctx, range, granularity, found, empty) };
  },
  finishTotals: finishOrderTotals,
};

const PRODUCT_NAME = "coalesce(p.name, max(lv.product_name), '')";

const salesByProduct = lineDimensionReport({
  id: "lv.product_id",
  labels: { product: PRODUCT_NAME },
  linked: true,
  joins: "left join products p on p.id = lv.product_id",
  groupBy: "lv.product_id, p.name",
});

const salesByVariant = lineDimensionReport({
  id: "coalesce(lv.variant_id, 'product:' || lv.product_id)",
  labels: { product: PRODUCT_NAME, variant: "coalesce(max(lv.variant_label), '')", sku: "coalesce(pv.sku, '')" },
  linked: true,
  joins: "left join products p on p.id = lv.product_id left join product_variants pv on pv.id = lv.variant_id",
  groupBy: "coalesce(lv.variant_id, 'product:' || lv.product_id), lv.product_id, p.name, pv.sku",
});

const salesByCategory = lineDimensionReport({
  id: "coalesce(p.category_id, '')",
  labels: { category: "coalesce(c.name, '')" },
  joins: "left join products p on p.id = lv.product_id left join categories c on c.id = p.category_id",
  groupBy: "coalesce(p.category_id, ''), coalesce(c.name, '')",
});

const salesByBrand = lineDimensionReport({
  id: "coalesce(p.brand_id, '')",
  labels: { brand: "coalesce(b.name, '')" },
  joins: "left join products p on p.id = lv.product_id left join brands b on b.id = p.brand_id",
  groupBy: "coalesce(p.brand_id, ''), coalesce(b.name, '')",
});

/**
 * Collections by their membership today (Shopify does the same): a manual
 * collection's products, a dynamic collection's categories. A product in two
 * collections counts in both, so the rows don't add up to the store total.
 */
const salesByCollection: SqlReport = {
  kind: "sql",
  async build(ctx, params) {
    const rows = await ctx.db
      .select({ id: collections.id, config: collections.config })
      .from(collections)
      .where(isNull(collections.deletedAt))
      .orderBy(asc(collections.sortOrder), asc(collections.id))
      .limit(COLLECTION_REPORT_MAX_COLLECTIONS + 1);
    const notes: string[] = [];
    if (rows.length > COLLECTION_REPORT_MAX_COLLECTIONS) notes.push("collections_capped");
    const manual: Array<{ c: string; p: string }> = [];
    const dynamic: Array<{ c: string; k: string }> = [];
    for (const row of rows.slice(0, COLLECTION_REPORT_MAX_COLLECTIONS)) {
      const membership = collectionMembershipForConfig(row.config);
      for (const productId of membership.productIds) manual.push({ c: row.id, p: productId });
      for (const categoryId of membership.categoryIds) dynamic.push({ c: row.id, k: categoryId });
    }
    if (manual.length + dynamic.length > COLLECTION_REPORT_MAX_PAIRS) {
      notes.push("collections_capped");
      manual.splice(COLLECTION_REPORT_MAX_PAIRS);
      dynamic.splice(Math.max(0, COLLECTION_REPORT_MAX_PAIRS - manual.length));
    }
    return {
      notes: [...new Set(notes)],
      ctes: sql`${salesCtes(ctx, requireRange(params))},
        mp as (
          select cast(json_extract(value, '$.c') as text) as collection_id,
            cast(json_extract(value, '$.p') as text) as product_id
          from json_each(${JSON.stringify(manual)})
        ),
        mc as (
          select cast(json_extract(value, '$.c') as text) as collection_id,
            cast(json_extract(value, '$.k') as text) as category_id
          from json_each(${JSON.stringify(dynamic)})
        ),
        cl as (
          select mp.collection_id, lv.* from lv join mp on mp.product_id = lv.product_id
          union all
          select mc.collection_id, lv.* from lv
          join products cp on cp.id = lv.product_id
          join mc on mc.category_id = cp.category_id
        )`,
      select: sql`select cl.collection_id as id, coalesce(col.name, '') as collection, ${lineMeasuresSql("cl")}
        from cl left join collections col on col.id = cl.collection_id
        group by cl.collection_id, coalesce(col.name, '')`,
    };
  },
};

/**
 * Discounts by promotion and code: the orders that used each, the discount
 * they got and those orders' sales. Discounts with no promotion behind them
 * (a manual amount on a dashboard order, an app's discount) form one row. An
 * order with two promotions is in both rows, so only the discounts add up.
 */
const salesByDiscount: SqlReport = {
  kind: "sql",
  async build(ctx, params) {
    return {
      // One discount row per order and promotion, less what later edits of the order took off it, and
      // one per order with a manual amount: its discount less its promotions'.
      ctes: sql`${rangeSalesOrders(ctx, requireRange(params))},
        ap as (
          select a.order_id, a.promotion_id, coalesce(a.promotion_code, '') as code,
            max(a.promotion_name) as name, max(a.method) as method, cast(sum(a.discount_amount_minor - coalesce((
              select sum(less.amount_minor) from order_discount_reductions less where less.order_id = a.order_id and less.source_id = a.id), 0)) as bigint) as minor
          from so cross join order_discount_allocations a
          where a.order_id = so.id
          group by a.order_id, a.promotion_id, coalesce(a.promotion_code, '')
        ),
        dl as (
          select ap.order_id, 0 as manual, ap.promotion_id, ap.code, ap.name, ap.method, ${sql.raw(shopMinorSql("ap.minor"))} as amount
          from ap join so on so.id = ap.order_id
          where ap.minor > 0
          union all
          select m.order_id, 1, null, '', '', 'manual', m.amount
          from (
            select so.id as order_id, so.order_discount - ${sql.raw(shopMinorSql("coalesce(promoted.minor, 0)"))} as amount
            from so left join (select ap.order_id, sum(ap.minor) as minor from ap group by ap.order_id) as promoted on promoted.order_id = so.id
          ) as m
          where m.amount > 0
        )`,
      select: sql`select case when dl.manual = 1 then '__manual' else dl.promotion_id || '|' || dl.code end as id,
          max(dl.name) as discount, dl.code as code, max(dl.method) as method, count(*) as orders,
          sum(dl.amount) as discount_amount, sum(so.gross) as gross_sales, sum(so.gross - so.disc - so.returns) as net_sales,
          sum(so.gross - so.disc - so.returns + so.shipping + so.charges + so.taxes) as total_sales
        from dl join so on so.id = dl.order_id
        group by dl.manual, dl.promotion_id, dl.code`,
    };
  },
};

const salesByChannel = orderBreakdownReport("channel", (group) => ({ id: `${group.key}|${group.label}`, labels: { channel: group.key, source: group.label } }));

const salesByPaymentMethod = orderBreakdownReport("paymentMethod", (group) => ({ id: group.key, labels: { payment_method: group.key } }));

const salesByCity = orderBreakdownReport("city", (group) => ({ id: group.key, labels: { city: group.key } }));

const salesByDeliveryZone = orderBreakdownReport("deliveryZone", (group) => ({ id: `${group.key}|${group.label}`, labels: { delivery_zone: group.label || group.key } }));

const salesByLocation = orderBreakdownReport("location", (group) => ({ id: group.key, labels: { location: group.label } }));

// ─── Customers ──────────────────────────────────────────────────────────────

/** Customers by what they bought in the range. Names and phones: customers.view only (route). */
const customersTop: SqlReport = {
  kind: "sql",
  async build(ctx, params) {
    return {
      ctes: sql`${rangeSalesOrders(ctx, requireRange(params))},
        cg as (
          select so.identity, count(*) as orders,
            sum(so.gross - so.disc - so.returns + so.shipping + so.charges + so.taxes) as total_sales,
            sum(so.gross - so.disc - so.returns) as net_sales,
            sum(so.gross - so.disc) * 1.0 / count(*) as average_order_value,
            max(so.created_at) as last_order
          from so group by so.identity
        )`,
      // An identity is the customer record (c:), else the order itself (o:), which carries its own name.
      // The first order ever is one probe of the identity index.
      select: sql`select cg.identity as id,
          coalesce(cust.name, own.customer_name, '') as customer,
          coalesce(cust.phone, own.customer_phone, '') as phone,
          cg.orders as orders, cg.total_sales as total_sales, cg.net_sales as net_sales,
          cg.average_order_value as average_order_value,
          (select min(p.created_at) from analytics_order_facts p where p.identity = cg.identity and p.order_count = 1) as first_order,
          cg.last_order as last_order
        from cg
        left join customers cust on cust.id = (case when substr(cg.identity, 1, 2) = 'c:' then substr(cg.identity, 3) end)
        left join orders own on own.id = (case when substr(cg.identity, 1, 2) = 'o:' then substr(cg.identity, 3) end)`,
    };
  },
  // First and last order arrive as instants (the first may predate the
  // range, any offset of the zone): dated here, in the store's zone.
  finishRow(values, ctx) {
    values.average_order_value = Math.round(num(values.average_order_value));
    values.first_order = dateOf(values.first_order, ctx);
    values.last_order = dateOf(values.last_order, ctx);
  },
};

const NO_CUSTOMERS = { customers: 0, new_customers: 0, returning_customers: 0, orders: 0, new_customer_sales: 0 };

/**
 * Per bucket (its first day): distinct customers who ordered, how many of them
 * are new (as the overview counts them: no sales order before the range, in
 * any currency; new in the bucket of their first order), the rest (returning),
 * and what new customers' first orders brought.
 */
async function readCustomersByBucket(ctx: AnalyticsContext, range: AnalyticsRange, granularity: AnalyticsGranularity): Promise<Map<string, typeof NO_CUSTOMERS>> {
  const bucket = bucketStartSql(rangeDaySql(ctx, range, "cf.created_at"), granularity, range, ctx.weekStart);
  const rows = await selectRows(ctx, sql`with ${rangeSalesOrders(ctx, range)},
    nth as (
      select so.*, row_number() over (partition by so.identity order by so.created_at, so.id) as n from so
    ),
    cf as (
      select nth.*, case when nth.n = 1 and not exists (
        select 1 from analytics_order_facts p
        where p.identity = nth.identity and p.order_count = 1 and p.created_at < ${rangeInstants(ctx, range).start}
      ) then 1 else 0 end as is_first
      from nth
    )
    select ${bucket} as bucket, count(distinct cf.identity) as customers,
      coalesce(sum(cf.is_first), 0) as new_customers, count(*) as orders,
      coalesce(sum(case when cf.is_first = 1
        then cf.gross - cf.disc - cf.returns + cf.shipping + cf.charges + cf.taxes else 0 end), 0) as new_customer_sales
    from cf group by ${bucket}`, ["bucket", "customers", "new_customers", "orders", "new_customer_sales"]);
  return new Map(rows.map((row) => {
    const customers = num(row.customers);
    const newCustomers = num(row.new_customers);
    return [bucketKeyOf(row.bucket), {
      customers,
      new_customers: newCustomers,
      returning_customers: customers - newCustomers,
      orders: num(row.orders),
      new_customer_sales: num(row.new_customer_sales),
    }];
  }));
}

/**
 * The new customers of each day of a range, as `readCustomersByBucket` counts
 * them: one index entry and one seek an order, never its figures. Two first
 * orders of one instant are one customer.
 */
export async function readNewCustomersByDay(ctx: AnalyticsContext, range: AnalyticsRange): Promise<Map<string, number>> {
  const { start, endExclusive } = rangeInstants(ctx, range);
  const day = bucketStartSql(rangeDaySql(ctx, range, "f.created_at"), "day", range, ctx.weekStart);
  const rows = await selectRows(ctx, sql`select ${day} as day, count(distinct f.identity) as new_customers
    from analytics_order_facts f
    where f.shop_currency = ${ctx.currency.code} and f.order_count = 1 and f.created_at >= ${start} and f.created_at < ${endExclusive}
      and not exists (
        select 1 from analytics_order_facts p
        where p.identity = f.identity and p.order_count = 1 and p.created_at < f.created_at
          and (p.created_at < ${start} or p.shop_currency = f.shop_currency)
      )
    group by ${day}`, ["day", "new_customers"]);
  return new Map(rows.map((row) => [bucketKeyOf(row.day), num(row.new_customers)]));
}

const customersOverTime: ReportImplementation = {
  kind: "rows",
  async rows(ctx, params) {
    const range = requireRange(params);
    const granularity = requireGranularity(params);
    const found = await readCustomersByBucket(ctx, range, granularity);
    return { rows: bucketRows<Record<string, ReportCell>>(ctx, range, granularity, found, () => NO_CUSTOMERS) };
  },
};

// ─── Inventory ──────────────────────────────────────────────────────────────

const LIVE_VARIANT = sql.raw("product_variants.deleted_at is null and p.deleted_at is null");

const inventoryByLocation: SqlReport = {
  kind: "sql",
  async build() {
    return {
      ctes: null,
      select: sql`select l.id as id, l.name as location,
          coalesce(sum(case when stock.on_hand > 0 then 1 else 0 end), 0) as skus,
          coalesce(sum(stock.on_hand), 0) as units_on_hand,
          coalesce(sum(stock.on_hand * stock.price_minor), 0) as retail_value
        from inventory_locations l
        left join (
          select il.location_id, il.on_hand, product_variants.price_minor
          from inventory_levels il
          join product_variants on product_variants.id = il.variant_id
          join products p on p.id = product_variants.product_id
          where ${LIVE_VARIANT}
        ) stock on stock.location_id = l.id
        group by l.id, l.name`,
    };
  },
};

const VARIANT_LABEL = sql`coalesce(${variantOptionLabelSql(productVariants.id)}, '')`;

const inventoryOnHand: SqlReport = {
  kind: "sql",
  async build() {
    return {
      ctes: null,
      select: sql`select il.variant_id || '|' || il.location_id as id, p.name as product,
          ${VARIANT_LABEL} as variant, product_variants.sku as sku, l.name as location,
          il.on_hand as units_on_hand, il.on_hand * product_variants.price_minor as retail_value,
          p.id as link_product_id
        from inventory_levels il
        join product_variants on product_variants.id = il.variant_id
        join products p on p.id = product_variants.product_id
        join inventory_locations l on l.id = il.location_id
        where il.on_hand <> 0 and ${LIVE_VARIANT}`,
    };
  },
};

/** `vs`: net units sold per variant, from `lv`. */
const VARIANT_UNITS_CTE = sql.raw(`vs as (
          select lv.variant_id, sum(lv.quantity - lv.returned_qty) as units_sold
          from lv where lv.variant_id is not null
          group by lv.variant_id
        )`);

/**
 * Tracked SKUs of products on sale at or under their alert level (or sold out), as the low-stock tab lists them, with the net
 * units sold in the last 30 days (counted as sell-through counts them) and how
 * many days the available stock lasts at that pace.
 */
const inventoryLowStock: SqlReport = {
  kind: "sql",
  async build(ctx) {
    const now = Math.floor(ctx.now.getTime() / 1000);
    const lastMonth = { start: now - 30 * DAY_SECONDS, endExclusive: now + 1, currency: ctx.currency.code };
    return {
      ctes: sql`${salesOrdersCte(lastMonth)}, ${salesLinesCtes()}, ${VARIANT_UNITS_CTE}`,
      select: sql`select x.*,
          case when x.units_sold_30_days > 0 then x.available * 30.0 / x.units_sold_30_days end as days_of_cover
        from (
          select product_variants.id as id, p.name as product, ${VARIANT_LABEL} as variant,
            product_variants.sku as sku,
            product_variants.stock - product_variants.reserved_stock as available,
            ${effectiveLowStockThresholdSql()} as threshold,
            coalesce(vs.units_sold, 0) as units_sold_30_days,
            p.id as link_product_id
          from product_variants
          join products p on p.id = product_variants.product_id
          left join vs on vs.variant_id = product_variants.id
          where ${LIVE_VARIANT} and p.is_active = 1 and product_variants.track_inventory = 1
            and ${operationalSkuRowPredicate()} and ${buildNeedsRestockCondition()}
        ) x`,
    };
  },
};

/**
 * Per tracked SKU: net units sold in the range, units on hand now,
 * sell-through (sold ÷ (sold + on hand)), the average daily pace and the
 * days of cover it gives. Unsold SKUs stay in the list (0% is dead stock).
 */
const inventorySellThrough: SqlReport = {
  kind: "sql",
  async build(ctx, params) {
    const range = requireRange(params);
    const days = analyticsRangeDays(range);
    return {
      ctes: sql`${salesCtes(ctx, range)},
        ${VARIANT_UNITS_CTE}`,
      select: sql`select x.*,
          case when x.units_sold + x.units_on_hand > 0
            then x.units_sold * 100.0 / (x.units_sold + x.units_on_hand) end as sell_through_rate,
          x.units_sold * 1.0 / ${sql.raw(String(days))} as average_daily_sales,
          case when x.units_sold > 0 then x.units_on_hand * ${sql.raw(String(days))} * 1.0 / x.units_sold end as days_of_cover
        from (
          select product_variants.id as id, p.name as product, ${VARIANT_LABEL} as variant,
            product_variants.sku as sku, coalesce(vs.units_sold, 0) as units_sold,
            product_variants.stock as units_on_hand, p.id as link_product_id
          from product_variants
          join products p on p.id = product_variants.product_id
          left join vs on vs.variant_id = product_variants.id
          where ${LIVE_VARIANT} and product_variants.track_inventory = 1 and ${operationalSkuRowPredicate()}
        ) x`,
    };
  },
  finishTotals(totals, params) {
    const sold = num(totals.units_sold);
    const onHand = num(totals.units_on_hand);
    const days = params.range ? analyticsRangeDays(params.range) : 0;
    totals.sell_through_rate = percentOf(sold, sold + onHand);
    totals.average_daily_sales = days > 0 ? sold / days : null;
    totals.days_of_cover = sold > 0 && days > 0 ? (onHand * days) / sold : null;
  },
};

// ─── Finance ────────────────────────────────────────────────────────────────

function ordersInRange(ctx: AnalyticsContext, range: AnalyticsRange): SQL {
  const { start, endExclusive } = rangeInstants(ctx, range);
  return sql`o.deleted_at is null and o.created_at >= ${start} and o.created_at < ${endExclusive}
    and o.shop_currency = ${ctx.currency.code}`;
}

/** Payment records (charges and refunds) of the orders placed in the range, by method, kind and status. */
const financePayments: ReportImplementation = {
  kind: "rows",
  async rows(ctx, params) {
    const range = requireRange(params);
    const fields = ["payment_method", "kind", "status", "transactions", "amount"] as const;
    const rows = await selectRows(ctx, sql`select p.payment_method as payment_method,
        case when p.payment_type = 'refund' then 'refund' else 'payment' end as kind,
        p.status as status, count(*) as transactions, coalesce(sum(${orderShopMinorSql("p.amount_minor", ctx.currency.code)}), 0) as amount
      from orders o join order_payments p on p.order_id = o.id
      where ${ordersInRange(ctx, range)} and p.currency = o.currency_code
      group by p.payment_method, case when p.payment_type = 'refund' then 'refund' else 'payment' end, p.status`, fields);
    return {
      rows: rows.map((row) => ({
        id: `${row.payment_method}|${row.kind}|${row.status}`,
        values: {
          payment_method: String(row.payment_method ?? ""),
          kind: String(row.kind ?? ""),
          status: String(row.status ?? ""),
          transactions: num(row.transactions),
          amount: num(row.amount),
        },
      })),
    };
  },
};

/** Refunds on the range's placed orders (an unfinished checkout is none, as in the overview's Refunded): done, in flight and failed, by method. */
const financeRefunds: ReportImplementation = {
  kind: "rows",
  async rows(ctx, params) {
    const range = requireRange(params);
    const fields = ["payment_method", "orders", "refunds", "refunded", "pending", "failed"] as const;
    const rows = await selectRows(ctx, sql`select p.payment_method as payment_method,
        count(distinct p.order_id) as orders, count(*) as refunds,
        coalesce(sum(case when p.status = 'refunded' then ${orderShopMinorSql("p.amount_minor", ctx.currency.code)} else 0 end), 0) as refunded,
        coalesce(sum(case when p.status = 'pending' then ${orderShopMinorSql("p.amount_minor", ctx.currency.code)} else 0 end), 0) as pending,
        coalesce(sum(case when p.status in ('failed', 'cancelled') then ${orderShopMinorSql("p.amount_minor", ctx.currency.code)} else 0 end), 0) as failed
      from orders o join order_payments p on p.order_id = o.id
      where ${ordersInRange(ctx, range)} and o.status <> 'incomplete' and p.payment_type = 'refund' and p.currency = o.currency_code
      group by p.payment_method`, fields);
    return {
      rows: rows.map((row) => ({
        id: String(row.payment_method ?? ""),
        values: {
          payment_method: String(row.payment_method ?? ""),
          orders: num(row.orders),
          refunds: num(row.refunds),
          refunded: num(row.refunded),
          pending: num(row.pending),
          failed: num(row.failed),
        },
      })),
    };
  },
};

const COD_STATES = ["collected", "delivered_unpaid", "with_courier", "not_shipped", "returned_to_sender"] as const;

/**
 * Cash-on-delivery sales orders of the range by where their cash stands:
 * collected, delivered with its cash not recorded yet (the rider or courier
 * still owes it), still out with the courier, not shipped yet, or returned to
 * the sender uncollected (`returned` or `refunded`: the overview's
 * returned-to-sender orders; nothing owed). Outstanding is the balance still
 * due on orders that can yet be collected.
 */
const financeCod: ReportImplementation = {
  kind: "rows",
  async rows(ctx, params) {
    const range = requireRange(params);
    const fields = ["cod_state", "orders", "order_value", "collected", "outstanding"] as const;
    const money = (column: string) => orderShopMinorSql(column, ctx.currency.code);
    const rows = await selectRows(ctx, sql`with cs as (
        select
          case
            when coalesce(ct.cod_status, '') = 'collected' then 'collected'
            when o.status in ('returned', 'refunded') then 'returned_to_sender'
            when o.status in ('delivered', 'completed') then 'delivered_unpaid'
            when o.status = 'shipped' or o.fulfillment_status <> 'pending' then 'with_courier'
            else 'not_shipped'
          end as cod_state,
          ${money("o.total_amount_minor")} as total, ${money("o.balance_due_minor")} as due,
          case when ct.cod_status = 'collected' then ${money("coalesce(ct.collected_amount_minor, 0)")} else 0 end as collected
        from orders o left join cod_tracking ct on ct.order_id = o.id
        where ${ordersInRange(ctx, range)} and o.payment_method = 'cod' and o.status not in (${NON_SALES})
      )
      select cs.cod_state as cod_state, count(*) as orders, coalesce(sum(cs.total), 0) as order_value,
        coalesce(sum(cs.collected), 0) as collected,
        coalesce(sum(case when cs.cod_state in ('delivered_unpaid', 'with_courier', 'not_shipped') then cs.due else 0 end), 0) as outstanding
      from cs group by cs.cod_state`, fields);
    const found = new Map(rows.map((row) => [String(row.cod_state), row]));
    return {
      rows: COD_STATES.map((state) => {
        const row = found.get(state);
        return {
          id: state,
          values: {
            cod_state: state,
            orders: num(row?.orders),
            order_value: num(row?.order_value),
            collected: num(row?.collected),
            outstanding: num(row?.outstanding),
          },
        };
      }),
    };
  },
};

const GIFT_CARD_MEASURES = [
  "outstanding_balance",
  "unusable_balance",
  "issued_purchase",
  "issued_manual",
  "issued_refund",
  "redeemed",
] as const;

/**
 * Gift card liability now (the balance on active, unexpired cards; balance on
 * disabled or expired cards separately), cards issued in the range by source,
 * and the amount redeemed on orders placed in the range (net of releases).
 */
const financeGiftCards: ReportImplementation = {
  kind: "rows",
  async rows(ctx, params) {
    const range = requireRange(params);
    const { start, endExclusive } = rangeInstants(ctx, range);
    const now = Math.floor(ctx.now.getTime() / 1000);
    const currency = ctx.currency.code;
    const rows = await selectRows(ctx, sql`select 'outstanding_balance' as measure, count(*) as cards,
        coalesce(sum(g.balance_minor), 0) as amount
      from gift_cards g
      where g.status = 'active' and g.currency_code = ${currency} and g.balance_minor > 0
        and (g.expires_at is null or g.expires_at > ${now})
      union all
      select 'unusable_balance', count(*), coalesce(sum(g.balance_minor), 0)
      from gift_cards g
      where g.currency_code = ${currency} and g.balance_minor > 0
        and (g.status = 'disabled' or (g.expires_at is not null and g.expires_at <= ${now}))
      union all
      select 'issued_' || g.source, count(*), coalesce(sum(g.initial_amount_minor), 0)
      from gift_cards g
      where g.status in ('active', 'disabled') and g.created_at >= ${start} and g.created_at < ${endExclusive}
        and g.currency_code = ${currency}
      group by g.source
      union all
      select 'redeemed', count(distinct t.gift_card_id), coalesce(-sum(t.amount_minor), 0)
      from orders o join gift_card_transactions t on t.order_id = o.id
      where ${ordersInRange(ctx, range)} and t.kind in ('redeem', 'release')`, ["measure", "cards", "amount"]);
    const found = new Map(rows.map((row) => [String(row.measure), row]));
    return {
      rows: GIFT_CARD_MEASURES.map((measure, index) => ({
        id: String(index).padStart(2, "0"),
        values: { measure, cards: num(found.get(measure)?.cards), amount: num(found.get(measure)?.amount) },
      })),
    };
  },
};

/** Tax kept on the range's sales by line tax class, plus the tax on shipping and on the apps' charges; the sales column adds up to net sales plus shipping plus charges. */
const taxes: ReportImplementation = {
  kind: "rows",
  async rows(ctx, params) {
    const range = requireRange(params);
    const rows = await selectRows(ctx, sql`with ${salesCtes(ctx, range)}
      select coalesce(ts.tax_class_name, '') as tax_class,
        coalesce(sum(lv.gross - lv.disc - lv.returns), 0) as taxable_sales,
        coalesce(sum(lv.kept_tax), 0) as tax_collected
      from lv left join order_item_tax_snapshots ts on ts.order_item_id = lv.line_id
      group by coalesce(ts.tax_class_name, '')
      union all
      select '__shipping', coalesce(sum(so.shipping), 0), coalesce(sum(so.shipping_tax), 0)
      from so
      union all
      select '__charges', coalesce(sum(so.charges), 0), coalesce(sum(so.charge_tax), 0)
      from so
      union all
      select '${sql.raw(BESIDE_GOODS)}', -1 * given.beside, given.tax
      from (select coalesce(sum(so.beside), 0) as beside, coalesce(sum(so.beside_tax), 0) as tax from so) as given where given.beside <> 0 or given.tax <> 0`, ["tax_class", "taxable_sales", "tax_collected"]);
    return {
      rows: rows
        .filter((row) => !["__shipping", "__charges"].includes(String(row.tax_class)) || num(row.taxable_sales) !== 0 || num(row.tax_collected) !== 0)
        .map((row) => ({
          id: String(row.tax_class ?? ""),
          values: {
            tax_class: String(row.tax_class ?? ""),
            taxable_sales: num(row.taxable_sales),
            tax_collected: num(row.tax_collected),
          },
        })),
    };
  },
};

// ─── Operations ─────────────────────────────────────────────────────────────

/** Who carried a parcel: the name staff or the courier gave, else its provider; `__own_courier` is the store's own rider, unnamed. */
const PARCEL_COURIER = sql.raw("coalesce(nullif(trim(ds.courier_name), ''), case when ds.provider_type = 'manual' then '__own_courier' else ds.provider_type end)");

/**
 * Parcels booked for orders placed in the range, by courier: outcomes,
 * delivery and return rates (of parcels with an outcome), days from order to
 * booking, and for cash-on-delivery parcels days from booking to the cash
 * being recorded (the only delivery timestamp the store keeps).
 */
const deliveryPerformance: ReportImplementation = {
  kind: "rows",
  async rows(ctx, params) {
    const range = requireRange(params);
    const fields = ["courier", "parcels", "delivered", "returned", "failed", "in_transit", "dispatch_days", "collect_days"] as const;
    const rows = await selectRows(ctx, sql`select
        ${PARCEL_COURIER} as courier,
        count(*) as parcels,
        coalesce(sum(case when ds.status in ('delivered', 'partial_delivered') then 1 else 0 end), 0) as delivered,
        coalesce(sum(case when ds.status = 'returned' then 1 else 0 end), 0) as returned,
        coalesce(sum(case when ds.status in ('delivery_failed', 'failed', 'pickup_failed') then 1 else 0 end), 0) as failed,
        coalesce(sum(case when ds.status not in ('delivered', 'partial_delivered', 'returned', 'delivery_failed', 'failed', 'pickup_failed') then 1 else 0 end), 0) as in_transit,
        avg(case when ds.created_at >= o.created_at then (ds.created_at - o.created_at) * 1.0 / 86400 end) as dispatch_days,
        avg(case when ct.cod_status = 'collected' and ct.collected_at >= ds.created_at
          then (ct.collected_at - ds.created_at) * 1.0 / 86400 end) as collect_days
      from orders o
      join delivery_shipments ds on ds.order_id = o.id
      left join cod_tracking ct on ct.order_id = o.id
      where ${ordersInRange(ctx, range)} and o.status <> 'incomplete'
        and ds.status not in ('cancelled', 'creating')
      group by ${PARCEL_COURIER}`, fields);
    return {
      rows: rows.map((row) => {
        const delivered = num(row.delivered);
        const returned = num(row.returned);
        return {
          id: String(row.courier ?? ""),
          values: {
            courier: String(row.courier ?? ""),
            parcels: num(row.parcels),
            delivered,
            returned,
            failed: num(row.failed),
            in_transit: num(row.in_transit),
            delivery_rate: percentOf(delivered, delivered + returned),
            return_rate: percentOf(returned, delivered + returned),
            average_days_to_dispatch: row.dispatch_days === null || row.dispatch_days === undefined ? null : num(row.dispatch_days),
            average_days_to_collect: row.collect_days === null || row.collect_days === undefined ? null : num(row.collect_days),
          },
        };
      }),
    };
  },
  finishTotals(totals) {
    const delivered = num(totals.delivered);
    const returned = num(totals.returned);
    totals.delivery_rate = percentOf(delivered, delivered + returned);
    totals.return_rate = percentOf(returned, delivered + returned);
  },
};

/**
 * Abandoned checkouts started in the range; reachable ones left a phone;
 * recovered ones were followed by a sales order from that phone within
 * {@link ABANDONED_RECOVERY_WINDOW_DAYS} days of the buyer's last activity, an
 * order recovering only the shopper's latest checkout before it. Recovered
 * sales are those orders' total sales.
 * A checkout the buyer finished is deleted at once, so every row here was
 * really abandoned. Rows older than the retention window are gone.
 */
const abandonedCheckouts: ReportImplementation = {
  kind: "rows",
  async rows(ctx, params) {
    const range = requireRange(params);
    const granularity = requireGranularity(params);
    const { start, endExclusive } = rangeInstants(ctx, range);
    const bucket = bucketStartSql(rangeDaySql(ctx, range, "ac.created_at"), granularity, range, ctx.weekStart);
    const window = ABANDONED_RECOVERY_WINDOW_DAYS * DAY_SECONDS;
    const fields = ["bucket", "abandoned", "reachable", "recovered", "recovered_sales"] as const;
    const rows = await selectRows(ctx, sql`with ac as (
        select a.id, a.customer_phone, a.created_at, a.updated_at, (
          select o.id from orders o
          where a.customer_phone is not null and o.customer_phone = a.customer_phone
            and o.deleted_at is null and o.status not in (${NON_SALES})
            and o.created_at >= a.created_at and o.created_at < a.updated_at + ${window}
          order by o.created_at, o.id limit 1
        ) as order_id
        from abandoned_checkouts a
        where a.created_at >= ${start} and a.created_at < ${endExclusive}
      )
      select ${bucket} as bucket, count(*) as abandoned,
        coalesce(sum(case when ac.customer_phone is not null then 1 else 0 end), 0) as reachable,
        count(rf.order_id) as recovered,
        coalesce(sum(case when rf.shop_currency = ${ctx.currency.code} then ${sql.raw(factTotalSalesSql("rf"))} else 0 end), 0) as recovered_sales
      from ac left join analytics_order_facts rf on rf.order_id = ac.order_id and not exists (
        select 1 from abandoned_checkouts later
        where later.customer_phone = ac.customer_phone
          and (later.created_at > ac.created_at or (later.created_at = ac.created_at and later.id > ac.id))
          and later.created_at <= rf.created_at and rf.created_at < later.updated_at + ${window}
      )
      group by ${bucket}`, fields);
    const found = new Map(rows.map((row) => {
      const reachable = num(row.reachable);
      const recovered = num(row.recovered);
      return [bucketKeyOf(row.bucket), {
        abandoned_checkouts: num(row.abandoned),
        reachable,
        recovered,
        recovery_rate: percentOf(recovered, reachable),
        recovered_sales: num(row.recovered_sales),
      } as Record<string, ReportCell>];
    }));
    const empty = () => ({ abandoned_checkouts: 0, reachable: 0, recovered: 0, recovery_rate: null, recovered_sales: 0 });
    const oldest = Math.floor(ctx.now.getTime() / 1000) - ABANDONED_RETENTION_DAYS * DAY_SECONDS;
    return {
      rows: bucketRows(ctx, range, granularity, found, empty),
      notes: start < oldest ? ["abandoned_retention"] : [],
    };
  },
  finishTotals(totals) {
    totals.recovery_rate = percentOf(num(totals.recovered), num(totals.reachable));
  },
};

// ─── Profit ─────────────────────────────────────────────────────────────────

/**
 * Gross profit by product from the unit cost recorded on each order line at
 * the time of sale. Lines without a recorded cost are left out of cost and
 * profit (never priced at today's cost); coverage says how much was costed.
 * A sold unit costs the store unless it is back on the shelf, or never left
 * (`costedLinesCtes`): goods refunded and not sent back, or back damaged, are lost.
 * Money given back beside the returned goods lowers profit by its whole amount.
 * A product none of whose sales has a cost has no cost of goods and no profit
 * to show, rather than nothing of either.
 */
const profitByProduct: SqlReport = {
  kind: "sql",
  async build(ctx, params) {
    return {
      ctes: sql`${rangeSalesOrders(ctx, requireRange(params), { costs: true })}, ${costedLinesCtes()}`,
      select: sql`select x.*,
          case when x.costed_net_sales > 0 then x.gross_profit * 100.0 / x.costed_net_sales end as gross_margin,
          case when x.items_kept > 0 then x.costed_items * 100.0 / x.items_kept end as cost_coverage
        from (
          select lv.product_id as id, ${sql.raw(PRODUCT_NAME)} as product,
            coalesce(sum(lv.kept), 0) as items_kept,
            coalesce(sum(case when lv.unit_cost is not null then lv.kept else 0 end), 0) as costed_items,
            coalesce(sum(lv.gross - lv.disc - lv.returns), 0) as net_sales,
            sum(case when lv.unit_cost is not null then lv.unit_cost * lv.kept end) as cost_of_goods,
            sum(case when lv.unit_cost is not null then lv.gross - lv.disc - lv.returns - lv.unit_cost * lv.kept end) as gross_profit,
            coalesce(sum(case when lv.unit_cost is not null then lv.gross - lv.disc - lv.returns else 0 end), 0) as costed_net_sales,
            lv.product_id as link_product_id
          from lv left join products p on p.id = lv.product_id
          group by lv.product_id, p.name
          union all
          select '${sql.raw(BESIDE_GOODS)}', '${sql.raw(BESIDE_GOODS)}', 0, 0, -1 * given.beside, 0, -1 * given.beside, 0, null
          from ${BESIDE_GOODS_SQL}
        ) x`,
    };
  },
  finishTotals(totals) {
    const profit = num(totals.gross_profit);
    const costedSales = profit + num(totals.cost_of_goods);
    totals.gross_margin = percentOf(profit, costedSales);
    totals.cost_coverage = percentOf(num(totals.costed_items), num(totals.items_kept));
  },
};

export const REPORT_IMPLEMENTATIONS: Record<AnalyticsReportId, ReportImplementation> = {
  sales_over_time: salesOverTime,
  sales_by_product: salesByProduct,
  sales_by_variant: salesByVariant,
  sales_by_category: salesByCategory,
  sales_by_brand: salesByBrand,
  sales_by_collection: salesByCollection,
  sales_by_discount: salesByDiscount,
  sales_by_channel: salesByChannel,
  sales_by_payment_method: salesByPaymentMethod,
  sales_by_city: salesByCity,
  sales_by_delivery_zone: salesByDeliveryZone,
  sales_by_location: salesByLocation,
  customers_top: customersTop,
  customers_over_time: customersOverTime,
  inventory_by_location: inventoryByLocation,
  inventory_on_hand: inventoryOnHand,
  inventory_low_stock: inventoryLowStock,
  inventory_sell_through: inventorySellThrough,
  finance_payments: financePayments,
  finance_refunds: financeRefunds,
  finance_cod: financeCod,
  finance_gift_cards: financeGiftCards,
  taxes,
  delivery_performance: deliveryPerformance,
  abandoned_checkouts: abandonedCheckouts,
  profit_by_product: profitByProduct,
};
