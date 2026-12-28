// The private analytics projection (migration 0146). Pure SQL text: no core
// imports, bindings or database access; the migration, the readers and the
// rebuild share every expression here.
//
// - `analytics_order_facts`: one row per order with the order's own state and
//   running sums of its lines. A write moves only the columns its changed rows
//   feed (O(changed rows)); nothing re-reads a whole order except a change of
//   its FX rate or tax mode, which reconverts every line.
// - Measures are derived from those columns on read (`analyticsFactMeasureSql`).
// - `analytics_sales_buckets` (UTC days by dimension, 15-minute totals) count
//   only for days in `analytics_sealed_days`. Maintenance seals finished days
//   from their facts; a later write to a fact of a sealed day unseals it, and
//   readers take an unsealed day from its facts. No request writes a bucket,
//   so concurrent checkouts share no projection row.
// - Identity is the customer record, else the order itself: no phone number
//   is copied into the projection, and phoneless guests never merge.
import { currencyExponent, EXCLUDED_CURRENCY_CODES, SUPPORTED_CURRENCY_CODES } from "@scalius/shared/currency-policy";
import {
  COUNTED_RETURN_STATUSES, NON_SALES_STATUSES, REVERSED_STATUSES, lineKeptTaxSql, lineReturnsSql, orderGivenBackText, orderMoneyBackSql, salesMoneyBackSql,
} from "./analytics-sales-sql";
import { symmetricDifference } from "./derived-projections";

export const ANALYTICS_MEASURES = ["order_count", "placed", "cancelled", "gross", "disc", "returns", "shipping", "taxes", "net_units", "cod", "rts", "cod_delivered", "refunded", "charges"] as const;
export const ANALYTICS_BUCKET_KEYS = ["grain_seconds", "dimension_kind", "bucket_start", "shop_currency", "key1", "key2"] as const;
const DIMENSIONS = ["created_at", "shop_currency", "channel", "channel_source", "payment_method", "city_name", "shipping_method_id", "shipping_method_kind", "requires_shipping", "fulfillment_location_id"] as const;
const ORDER_COLUMNS = ["order_id", "created_at", "shop_currency", "identity", "channel", "channel_source", "payment_method", "city_name", "shipping_method_id", "shipping_method_kind", "requires_shipping", "fulfillment_location_id", "order_count", "placed", "cancelled", "reversed", "delivered", "incl", "fx_rate", "fx_shift", "order_shipping", "order_discount", "order_tax"] as const;
const LINE_SUMS = ["line_gross", "line_disc", "line_returns", "line_kept_tax", "line_units", "line_rev_returns", "line_rev_kept_tax", "line_disc_all", "line_tax_all"] as const;
export const ANALYTICS_FACT_COLUMNS = [...ORDER_COLUMNS, ...LINE_SUMS, "refund_sum", "cod_collected", "dispute_sum", "given_sum", "charge_sum", "charge_tax_sum"] as const;
/** The columns without a default: an upsert that only moves sums still names them. */
const REQUIRED = ["order_id", "created_at", "shop_currency", "identity", "channel", "payment_method", "requires_shipping"] as const;

const quoted = (values: readonly string[]) => values.map((value) => `'${value}'`).join(", ");
const COUNTED = quoted(COUNTED_RETURN_STATUSES);

/** An SQL string literal (ids read back from the database). */
export function sqlText(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}

/**
 * The decimal-place shift from the order's currency to the shop's, the
 * `fxMultiplierText` exponent (0 for unknown places), or null when the order
 * was sold in the shop currency. Shop places follow `getDecimalPlaces`.
 */
function orderFxShift(o: string): string {
  const codes = [...SUPPORTED_CURRENCY_CODES, ...EXCLUDED_CURRENCY_CODES];
  const shopPlaces = `(case ${[0, 3, 4].map((places) => `when upper(trim(${o}.shop_currency)) in (${quoted(codes.filter((code) => currencyExponent(code) === places))}) then ${places}`).join(" ")} else 2 end)`;
  return `(case when ${o}.currency_code = ${o}.shop_currency then null
    when ${o}.currency_decimal_places in (0, 1, 2, 3) then ${shopPlaces} - ${o}.currency_decimal_places else 0 end)`;
}

/** The shop-currency multiplier of a row with fx_rate and fx_shift: the live reports' double. */
function fxm(ref: string): string {
  const factor = (shift: number) => shift >= 0 ? `${10 ** shift}.0` : `${1 / 10 ** -shift}`;
  return `(cast(${ref}.fx_rate as double precision) * (case ${ref}.fx_shift ${[4, 3, 2, 1, 0, -1, -2, -3].map((shift) => `when ${shift} then ${factor(shift)}`).join(" ")} end))`;
}

/** The shop-currency multiplier of a fact; null when the order was sold in the shop currency. */
export function factFxMultiplierSql(f: string): string {
  return fxm(f);
}

/** `expr` (order-currency minor units) in shop-currency minor units, for a row with fx_rate and fx_shift. */
function shop(expr: string, ref: string): string {
  return `(case when ${ref}.fx_shift is null then (${expr}) else cast(round((${expr}) * ${fxm(ref)}, 0) as bigint) end)`;
}

/** The order-level fact columns of the orders row `o`; amounts converted once. */
function orderState(o: string, from = "", given?: string): string {
  const live = `${o}.deleted_at is null`;
  const flag = (condition: string) => `(case when ${condition} then 1 else 0 end)`;
  const inner = [
    `${o}.id as order_id`, `${o}.created_at as created_at`, `${o}.shop_currency as shop_currency`,
    `(case when ${o}.customer_id is not null then 'c:' || ${o}.customer_id else 'o:' || ${o}.id end) as identity`,
    ...["channel", "channel_source", "payment_method", "city_name", "shipping_method_id", "shipping_method_kind", "requires_shipping", "fulfillment_location_id"].map((c) => `${o}.${c} as ${c}`),
    `${flag(`${live} and ${o}.status not in (${quoted(NON_SALES_STATUSES)})`)} as order_count`,
    `${flag(`${live} and ${o}.status <> 'incomplete'`)} as placed`,
    `${flag(`${live} and ${o}.status = 'cancelled'`)} as cancelled`,
    `${flag(`${o}.status in (${quoted(REVERSED_STATUSES)})`)} as reversed`,
    `${flag(`${o}.status in ('delivered', 'completed')`)} as delivered`,
    `${flag(`${o}.prices_include_tax = 1`)} as incl`,
    `${o}.fx_rate as fx_rate`, `${orderFxShift(o)} as fx_shift`,
    `${o}.shipping_amount_minor as order_shipping`, `${o}.discount_amount_minor as order_discount`, `${o}.tax_amount_minor as order_tax`,
    ...(given ? [`${given} as given_sum`] : []),
  ];
  // The multiplier once, beside the row: these triggers are near D1's statement limit.
  const converted = (c: string) => `(case when s.fx_shift is null then s.${c} else cast(round(s.${c} * s.fxm, 0) as bigint) end) as ${c}`;
  const outer = ORDER_COLUMNS.map((c) => c.startsWith("order_") && c !== "order_id" && c !== "order_count" ? converted(c) : `s.${c}`);
  if (given) outer.push("s.given_sum");
  return `select ${outer.join(", ")} from (select i.*, ${fxm("i")} as fxm from (select ${inner.join(", ")}${from}) as i) as s`;
}

/** Accepted return units of an order line: approved units of its own order's counted return cases. */
function acceptedUnits(orderId: string, itemId: string): string {
  return `(select cast(coalesce(sum(rl.approved_quantity), 0) as bigint) from order_return_lines rl
    join order_returns rr on rr.id = rl.return_id
    where rl.order_id = ${orderId} and rl.order_item_id = ${itemId} and rr.status in (${COUNTED}))`;
}

const LINE_FIELDS = ["quantity", "line_subtotal_minor", "discount_amount_minor", "tax_amount_minor", "fulfillment_type"] as const;
const lineFields = (ref: string) => [`${ref}.order_id as order_id`, ...LINE_FIELDS.map((c) => `${ref}.${c} as ${c}`)].join(", ");

/**
 * Per-order sums of `rows` (order_id, line fields, fx_rate, fx_shift, incl, raw accepted
 * units, sign). Each line is converted per line, then summed: the projection's
 * rounding equals the live reports' (`salesLinesCtesText`).
 */
function lineSumCtes(rows: string): string {
  const convert = (expr: string) => shop(expr, "lr");
  return `lr as materialized (${rows}),
    lb as materialized (select lr.order_id, lr.sign, lr.quantity as q,
        (case when lr.raw > lr.quantity then lr.quantity else lr.raw end) as rq,
        (case when lr.fulfillment_type = 'gift_card' then 1 else 0 end) as gc,
        ${convert("lr.line_subtotal_minor - (case when lr.incl = 1 then lr.tax_amount_minor else 0 end)")} as g,
        ${convert("lr.discount_amount_minor")} as d, ${convert("lr.tax_amount_minor")} as t
      from lr)`;
}

const merchandise = (expr: string) => `(case when lb.gc = 0 then ${expr} else 0 end)`;
const sumOf = (expr: string, name: string) => `cast(sum(lb.sign * ${expr}) as bigint) as ${name}`;
const LINE_SUM_SELECT = `select lb.order_id, ${[
  sumOf(merchandise("lb.g"), "line_gross"),
  sumOf(merchandise("lb.d"), "line_disc"),
  sumOf(merchandise(lineReturnsSql("lb.g", "lb.d", "lb.q", "lb.rq")), "line_returns"),
  sumOf(merchandise(lineKeptTaxSql("lb.t", "lb.q", "lb.rq")), "line_kept_tax"),
  sumOf(merchandise("(lb.q - lb.rq)"), "line_units"),
  // A reversed order returns every unit: the formulas above with returned = quantity.
  sumOf(merchandise("(case when lb.q = 0 then 0 else lb.g - lb.d end)"), "line_rev_returns"),
  sumOf(merchandise("(case when lb.q = 0 then lb.t else 0 end)"), "line_rev_kept_tax"),
  sumOf("lb.d", "line_disc_all"),
  sumOf("lb.t", "line_tax_all"),
].join(", ")}
  from lb group by lb.order_id`;

function lineSums(rows: string): string {
  return `(with ${lineSumCtes(rows)} ${LINE_SUM_SELECT})`;
}

/** Moves (or, with `reset`, sets) the line sums of the facts `rows` touch. */
function applyLineSums(rows: string, reset?: string): string {
  const value = (c: string) => reset ? `coalesce(s.${c}, 0)` : `f.${c} + s.${c}`;
  return `insert into analytics_order_facts (${[...REQUIRED, ...LINE_SUMS].join(", ")})
    select ${[...REQUIRED.map((c) => `f.${c}`), ...LINE_SUMS.map(value)].join(", ")}
    from analytics_order_facts f ${reset ? "left join" : "join"} ${lineSums(rows)} as s on s.order_id = f.order_id
    where ${reset ? `f.order_id = ${reset}` : "1 = 1"}
    on conflict (order_id) do update set ${LINE_SUMS.map((c) => `${c} = excluded.${c}`).join(", ")}`;
}

/** The 13 report measures of a fact row (`f`: alias, NEW or OLD). */
export function analyticsFactMeasureSql(f: string): Record<(typeof ANALYTICS_MEASURES)[number], string> {
  const sale = `${f}.order_count = 1`;
  const kept = `${sale} and ${f}.reversed = 0`;
  const cod = `${sale} and ${f}.payment_method = 'cod'`;
  // Charged shipping less its discount (order discount − line discounts) and included shipping tax.
  const chargeTax = shop(`${f}.charge_tax_sum`, f);
  const shipping = `(${f}.order_shipping - (${f}.order_discount - ${f}.line_disc_all)
      - (case when ${f}.incl = 1 then ${f}.order_tax - ${f}.line_tax_all - ${chargeTax} else 0 end))`;
  // The apps' charges, less the tax they include: a figure of their own, never goods and never delivery.
  const charges = `(${shop(`${f}.charge_sum`, f)} - (case when ${f}.incl = 1 then ${chargeTax} else 0 end))`;
  const taxes = `(${f}.line_kept_tax + ${f}.order_tax - ${f}.line_tax_all)`;
  const givenBack = orderGivenBackText({
    reversed: `${f}.reversed`,
    merchandise: `(${f}.line_gross - ${f}.line_disc)`,
    itemReturns: `${f}.line_returns`,
    reversedReturns: `${f}.line_rev_returns`,
    itemReturnsTax: `(${f}.line_tax_all - ${f}.line_kept_tax)`,
    // Refunds, and money a bank took in a dispute (`orderMoneyBackSql`).
    refund: shop(`${f}.given_sum`, f),
    shipping,
    charges,
    taxes,
  });
  return {
    order_count: `${f}.order_count`,
    placed: `${f}.placed`,
    cancelled: `${f}.cancelled`,
    gross: `(case when ${sale} then ${f}.line_gross else 0 end)`,
    disc: `(case when ${sale} then ${f}.line_disc else 0 end)`,
    // What went back, by the live reports' rule (`orderGivenBackText`).
    returns: `(case when not (${sale}) then 0 else ${givenBack.returns} end)`,
    shipping: `(case when ${kept} then ${shipping} - ${givenBack.shippingBack} else 0 end)`,
    taxes: `(case when not (${sale}) then 0 when ${f}.reversed = 1 then ${f}.line_rev_kept_tax
      else ${taxes} - ${givenBack.taxesBack} end)`,
    net_units: `(case when ${kept} then ${f}.line_units else 0 end)`,
    cod: `(case when ${cod} then 1 else 0 end)`,
    rts: `(case when ${cod} and ${f}.reversed = 1 and ${f}.cod_collected = 0 then 1 else 0 end)`,
    cod_delivered: `(case when ${cod} and (${f}.delivered = 1 or ${f}.cod_collected > 0) then 1 else 0 end)`,
    // Money that went back, on any placed order: a cancelled order's refund left the store too.
    refunded: `(case when ${f}.placed = 1 then ${shop(`${f}.refund_sum`, f)} else 0 end)`,
    charges: `(case when ${kept} then ${charges} - ${givenBack.chargesBack} else 0 end)`,
  };
}

/** The returned goods of a fact, line by line: its `returns` less what was given back beside them. */
export function factItemReturnsSql(f: string): string {
  return `(case when ${f}.reversed = 1 then ${f}.line_rev_returns else ${f}.line_returns end)`;
}

/** The tax on an order's charges, in shop-currency minor units (the rest of `order_tax` beside the lines' is the delivery's). */
export function factChargeTaxSql(f: string): string {
  return shop(`${f}.charge_tax_sum`, f);
}

/** An order's total sales: net sales plus shipping plus charges plus taxes. */
export function factTotalSalesSql(f: string): string {
  const measure = analyticsFactMeasureSql(f);
  return `(${measure.gross} - ${measure.disc} - ${measure.returns} + ${measure.shipping} + ${measure.charges} + ${measure.taxes})`;
}

/** The measure expressions of `f` in ANALYTICS_MEASURES order, for a positional union with bucket columns. */
export function analyticsFactMeasures(f: string): string {
  const measures = analyticsFactMeasureSql(f);
  return ANALYTICS_MEASURES.map((name) => `${measures[name]} as ${name}`).join(", ");
}

/**
 * What names a fact's delivery zone: its shipping method, or for an order that
 * ships with no rate (the order desk, Facebook) its address as zones compare
 * one (`DeliveryDestination`), read from the order: `BD|area|thana|city`, or
 * `country|postal code|region|` elsewhere. Plain text, not JSON, which each
 * database would space its own way. Readers turn either into the
 * zone as it stands then. A sealed day keeps it as its delivery buckets'
 * `key2`, so only days not sealed yet read the orders behind their facts.
 */
export function factDeliveryKeySql(f: string): string {
  const text = (column: string) => `coalesce(${column}, '')`;
  const clean = (value: string) => `replace(replace(replace(upper(${value}), ' ', ''), '-', ''), '|', '')`;
  return `(case when ${f}.shipping_method_id is not null then ${f}.shipping_method_id
    when ${f}.requires_shipping = 0 or ${f}.shipping_method_kind = 'pickup' then ''
    else (select case when coalesce(o.shipping_country_code, 'BD') = 'BD' then 'BD|' || ${text("o.area")} || '|' || ${text("o.zone")} || '|' || ${text("o.city")}
      else o.shipping_country_code || '|' || ${clean(text("o.shipping_postal_code"))} || '|' || replace(${text("o.shipping_admin_area")}, '|', '') || '|' end
      from orders o where o.id = ${f}.order_id) end)`;
}

/** Bucket-shaped rows of facts: dimension columns and signed measures. */
function factContributions(f: string, sign: 1 | -1, tail: string): string {
  const measures = analyticsFactMeasureSql(f);
  return `select ${DIMENSIONS.map((c) => `${f}.${c} as ${c}`).join(", ")}, ${factDeliveryKeySql(f)} as delivery_key, ${ANALYTICS_MEASURES.map((c) => `${sign === 1 ? "" : "-1 * "}${measures[c]} as ${c}`).join(", ")} ${tail}`;
}

/** Floor to a UTC bucket, including fractional seconds before the Unix epoch. */
function bucketStart(column: string, grain: number): string {
  const truncated = `cast(${column} / ${grain} as bigint)`;
  return `((${truncated} - case when ${column} < 0 and ${column} <> ${truncated} * ${grain} then 1 else 0 end) * ${grain})`;
}

/**
 * The bucket dimensions (kind, key1, key2 over facts `f`): every day-grain
 * row has one of these kinds, and the 15-minute grain only `total`. Raw
 * dimensions are typed by separate columns, so actual IDs cannot collide with
 * fallback keys.
 */
const BUCKET_DIMENSIONS = [
  ["total", "''", "''"], ["channel", "f.channel", "coalesce(f.channel_source, '')"],
  ["payment", "f.payment_method", "''"], ["city", "coalesce(f.city_name, '')", "''"],
  ["delivery", "case when f.requires_shipping = 0 then 'none' when f.shipping_method_kind = 'pickup' then 'pickup' when f.shipping_method_id is null then 'unknown' else 'method' end", "f.delivery_key"],
  ["location", "case when f.fulfillment_location_id is null then 'default' else 'id' end", "coalesce(f.fulfillment_location_id, '')"],
] as const;

/**
 * Bucket rows of [from, through) through the primary key (grain, kind,
 * bucket_start, ...): the prefix names every grain and kind a seal writes, so
 * the range is one seek per (grain, kind), never a walk of the bucket table.
 */
function bucketRange(alias: string, from: number, through: number): string {
  const a = alias ? `${alias}.` : "";
  return `${a}grain_seconds in (86400, 900) and ${a}dimension_kind in (${BUCKET_DIMENSIONS.map(([kind]) => `'${kind}'`).join(", ")})
    and ${a}bucket_start >= ${from} and ${a}bucket_start < ${through}`;
}

function bucketContributions(source: string): string {
  const salesMeasures = new Set<string>(["order_count", "gross", "disc", "returns", "shipping", "taxes", "net_units", "charges"]);
  const measures = (total: boolean) => ANALYTICS_MEASURES
    .map((c) => total || salesMeasures.has(c) ? `f.${c}` : `0 as ${c}`).join(", ");
  const parts = BUCKET_DIMENSIONS.map(([kind, k1, k2]) => `select 86400 as grain_seconds, '${kind}' as dimension_kind,
    ${bucketStart("f.created_at", 86400)} as bucket_start,
    f.shop_currency, ${k1} as key1, ${k2} as key2, ${measures(kind === "total")}
    from d f where ${kind === "total" ? "f.placed <> 0" : "f.order_count <> 0"}`);
  parts.push(`select 900 as grain_seconds, 'total' as dimension_kind,
    ${bucketStart("f.created_at", 900)} as bucket_start,
    f.shop_currency, '' as key1, '' as key2, ${measures(true)} from d f where f.placed <> 0`);
  // The D1 compound-select budget is five terms, including inside trigger statements.
  return `with d as materialized (${source})
    select * from (${parts.slice(0, 4).join(" union all ")}) as first_dimensions
    union all select * from (${parts.slice(4).join(" union all ")}) as last_dimensions`;
}

/** The bucket rows of `source` (fact-shaped rows with measures). */
function bucketRows(source: string): string {
  const keys = ANALYTICS_BUCKET_KEYS.join(", ");
  return `select ${keys}, ${ANALYTICS_MEASURES.map((c) => `sum(contributions.${c}) as ${c}`).join(", ")}
    from (${bucketContributions(source)}) as contributions group by ${keys}`;
}

/** The facts of the UTC days [from, through) as bucket-shaped rows. */
function dayFacts(from: number, through: number): string {
  return factContributions("f", 1, `from analytics_order_facts f where f.created_at >= ${from} and f.created_at < ${through}`);
}

/** Contiguous runs of UTC day starts. */
function dayRuns(days: readonly number[]): Array<[number, number]> {
  const runs: Array<[number, number]> = [];
  for (const day of [...new Set(days)].sort((left, right) => left - right)) {
    if (!Number.isSafeInteger(day) || day % 86400 !== 0) throw new Error("A sealed day must be a UTC day start.");
    const last = runs.at(-1);
    if (last && last[1] === day) last[1] = day + 86400;
    else runs.push([day, day + 86400]);
  }
  return runs;
}

/**
 * Seals UTC days: rebuilds their buckets from their facts and marks them, in
 * one batch, behind the row the changes of finished days share
 * (`holdNamed(db, "days")`): a facts write either precedes the read here or
 * removes the mark after it.
 */
export function analyticsSealStatements(days: readonly number[]): string[] {
  return dayRuns(days).flatMap(([from, through]) => [
    `delete from analytics_sales_buckets where ${bucketRange("", from, through)}`,
    `insert into analytics_sales_buckets (${[...ANALYTICS_BUCKET_KEYS, ...ANALYTICS_MEASURES].join(", ")}) ${bucketRows(dayFacts(from, through))}`,
    `insert into analytics_sealed_days (day) values ${Array.from({ length: (through - from) / 86400 }, (_, i) => `(${from + i * 86400})`).join(", ")} on conflict (day) do nothing`,
  ]);
}

/**
 * Unsealed UTC days before `through`, oldest first. By default the span starts
 * after the newest sealed day (the days no seal has reached: one primary-key
 * seek). `holes` starts it at the first fact's day instead, to also find older
 * days a late write unsealed; that costs about a row per day of history, so
 * the nightly pass does it, not every sweep. The first fact's day floors
 * `min(created_at)` outside the aggregate, so the minimum is one index seek,
 * not a walk of every fact.
 */
export function analyticsUnsealedDaysSql(through: number, limit: number, options: { holes?: boolean } = {}): string {
  const firstFactDay = `(select ${bucketStart("m.at", 86400)} from (select min(f.created_at) as at from analytics_order_facts f) as m)`;
  const start = options.holes
    ? firstFactDay
    : `coalesce((select max(s.day) + 86400 from analytics_sealed_days s), ${firstFactDay})`;
  return `with recursive span (day) as (
      select ${start}
      union all select day + 86400 from span where day + 86400 < ${through})
    select day from span where day < ${through}
      and not exists (select 1 from analytics_sealed_days s where s.day = span.day)
    order by day limit ${limit}`;
}

/** Sealed days of [from, through) whose bucket rows differ from their facts (both directions). */
export function analyticsBucketDriftSql(from: number, through: number): string {
  const keys = [...ANALYTICS_BUCKET_KEYS, ...ANALYTICS_MEASURES];
  const columns = keys.join(", ");
  const sealedDay = (column: string) => `exists (select 1 from analytics_sealed_days s where s.day = ${bucketStart(column, 86400)})`;
  const expected = `select * from (${bucketRows(dayFacts(from, through))}) as e where ${sealedDay("e.bucket_start")}`;
  const stored = `select ${columns} from analytics_sales_buckets b
    where ${bucketRange("b", from, through)} and ${sealedDay("b.bucket_start")}`;
  return symmetricDifference(keys, expected, stored);
}

/**
 * Every fact column recomputed from the sources, for the orders `orderScope`
 * selects (alias o, e.g. `o.id > 'x' order by o.id limit 500`).
 */
export function analyticsFactsSelect(orderScope: string): string {
  const rows = `select ${lineFields("oi")}, so.fx_rate as fx_rate, so.fx_shift as fx_shift, so.incl as incl,
    ${acceptedUnits("oi.order_id", "oi.id")} as raw, 1 as sign
    from so cross join order_items oi where oi.order_id = so.order_id`;
  const refunds = `(select cast(coalesce(sum(p.amount_minor), 0) as bigint) from order_payments p
    where p.order_id = so.order_id and p.payment_type = 'refund' and p.status = 'refunded')`;
  const collected = `(select count(*) from cod_tracking ct where ct.order_id = so.order_id and ct.cod_status = 'collected')`;
  const disputed = `(select cast(coalesce(sum(d.counted_minor), 0) as bigint) from payment_disputes d
    where d.order_id = so.order_id and d.funds = '${DISPUTE_WITHDRAWN}')`;
  return `with so as materialized (${orderState("o", ` from orders o where ${orderScope}`)}),
    ${lineSumCtes(rows)}, ls as (${LINE_SUM_SELECT})
    select ${[...ORDER_COLUMNS.map((c) => `so.${c}`), ...LINE_SUMS.map((c) => `coalesce(ls.${c}, 0) as ${c}`),
      `${refunds} as refund_sum`, `${collected} as cod_collected`, `${disputed} as dispute_sum`,
      `(select ${salesMoneyBackSql(orderMoneyBackSql("mo"), "mo.id")} from orders mo where mo.id = so.order_id) as given_sum`,
      ...(["amount_minor as charge_sum", "tax_minor as charge_tax_sum"] as const).map((column) => {
        const [amount, name] = column.split(" as ");
        return `(select cast(coalesce(sum(oc.${amount}), 0) as bigint) from order_charges oc where oc.order_id = so.order_id) as ${name}`;
      })].join(", ")}
    from so left join ls on ls.order_id = so.order_id`;
}

/** Every order's facts, into an empty projection (the migration, bulk-loaded fixtures). */
export function analyticsFactsBackfillStatement(): string {
  return `insert into analytics_order_facts (${ANALYTICS_FACT_COLUMNS.join(", ")}) ${analyticsFactsSelect("1 = 1")}`;
}

/** Upserts recomputed facts for `orderScope`, writing only rows that differ. */
export function analyticsFactsRepairStatement(orderScope: string): string {
  const updates = ANALYTICS_FACT_COLUMNS.filter((c) => c !== "order_id");
  return `insert into analytics_order_facts (${ANALYTICS_FACT_COLUMNS.join(", ")})
    select * from (${analyticsFactsSelect(orderScope)}) as recomputed where 1 = 1
    on conflict (order_id) do update set ${updates.map((c) => `${c} = excluded.${c}`).join(", ")}
    where ${updates.map((c) => `analytics_order_facts.${c} is not excluded.${c}`).join(" or ")}`;
}

/** Fact rows of `orderScope` that differ from their recomputation (both directions). */
export function analyticsFactsDriftSql(orderScope: string): string {
  const columns = ANALYTICS_FACT_COLUMNS.join(", ");
  const expected = `select ${columns} from (${analyticsFactsSelect(orderScope)}) as e`;
  const stored = `select ${columns} from analytics_order_facts where order_id in (select o.id from orders o where ${orderScope})`;
  return symmetricDifference(ANALYTICS_FACT_COLUMNS, expected, stored);
}

export interface AnalyticsRollupTrigger { name: string; table: string; sqlite: string }

function trigger(name: string, event: string, table: string, body: string, guard?: string): AnalyticsRollupTrigger {
  return { name, table, sqlite: `CREATE TRIGGER ${name}\nAFTER ${event} ON ${table}${guard ? `\nWHEN ${guard}` : ""}\nBEGIN\n  ${body};\nEND` };
}

const changed = (columns: readonly string[]) => columns.map((c) => `OLD.${c} IS NOT NEW.${c}`).join(" OR ");
const counted = (returnId: string) => `EXISTS (SELECT 1 FROM order_returns r WHERE r.id = ${returnId} AND r.status IN (${COUNTED}))`;
const SIGNS = "(select 1 as sign union all select -1 as sign) as x";

/** The maintenance triggers of the projection (migration 0146; those of an order's address and money again since, the charges' in 0294). */
export function generateAnalyticsRollupTriggers(): AnalyticsRollupTrigger[] {
  // A moved address changes no fact column, but the zone its day's buckets name: the write unseals the day.
  const orderColumns = ["created_at", "deleted_at", "status", "shop_currency", "currency_code", "currency_decimal_places", "fx_rate", "prices_include_tax", "shipping_amount_minor", "discount_amount_minor", "tax_amount_minor", "customer_id", "channel", "channel_source", "payment_method", "city_name", "shipping_method_id", "shipping_method_kind", "requires_shipping", "fulfillment_location_id", "area", "zone", "city", "shipping_country_code", "shipping_admin_area", "shipping_postal_code"];
  const fxColumns = ["shop_currency", "currency_code", "currency_decimal_places", "fx_rate", "prices_include_tax"];
  const upsert = (columns: readonly string[], state: string) => `insert into analytics_order_facts (${columns.join(", ")})
    select * from (${state}) as o where 1 = 1
    on conflict (order_id) do update set ${columns.filter((c) => c !== "order_id").map((c) => `${c} = excluded.${c}`).join(", ")}`;
  const reconvert = applyLineSums(`select ${lineFields("oi")}, x.fx_rate as fx_rate, x.fx_shift as fx_shift, x.incl as incl,
      ${acceptedUnits("oi.order_id", "oi.id")} as raw, 1 as sign
    from order_items oi cross join (select NEW.fx_rate as fx_rate, ${orderFxShift("NEW")} as fx_shift,
      (case when NEW.prices_include_tax = 1 then 1 else 0 end) as incl) as x
    where oi.order_id = NEW.id`, "NEW.id");
  const itemRow = (ref: "NEW" | "OLD") => `select ${lineFields(ref)}, c.fx_rate as fx_rate, c.fx_shift as fx_shift, c.incl as incl,
      ${acceptedUnits(`${ref}.order_id`, `${ref}.id`)} as raw, ${ref === "NEW" ? 1 : -1} as sign
    from analytics_order_facts c where c.order_id = ${ref}.order_id`;
  const itemColumns = ["id", "order_id", ...LINE_FIELDS];

  // A return line moves the accepted units of the order line it counts against:
  // each affected line once now (+1) and once as it was before the write (−1).
  const returnLineRows = (refs: ReadonlyArray<"NEW" | "OLD">) => {
    const matches = (ref: string) => `(oi.id = ${ref}.order_item_id and oi.order_id = ${ref}.order_id)`;
    const units = (ref: string) => `(case when ${matches(ref)} and ${counted(`${ref}.return_id`)} then ${ref}.approved_quantity else 0 end)`;
    const before = refs.map((ref) => `${ref === "NEW" ? "-" : "+"} ${units(ref)}`).join(" ");
    return `select ${lineFields("oi")}, c.fx_rate as fx_rate, c.fx_shift as fx_shift, c.incl as incl,
        ${acceptedUnits("oi.order_id", "oi.id")} + (case when x.sign = 1 then 0 else ${before} end) as raw, x.sign as sign
      from order_items oi join analytics_order_facts c on c.order_id = oi.order_id cross join ${SIGNS}
      where ${refs.map(matches).join(" or ")}`;
  };
  const statusCounted = (ref: string) => `(case when ${ref}.status in (${COUNTED}) then 1 else 0 end)`;
  const returnRows = `select ${lineFields("oi")}, c.fx_rate as fx_rate, c.fx_shift as fx_shift, c.incl as incl,
      ${acceptedUnits("oi.order_id", "oi.id")} + (case when x.sign = 1 then 0
        else (${statusCounted("OLD")} - ${statusCounted("NEW")}) * rl.approved_quantity end) as raw, x.sign as sign
    from order_return_lines rl join order_items oi on oi.id = rl.order_item_id and oi.order_id = rl.order_id
    join analytics_order_facts c on c.order_id = oi.order_id cross join ${SIGNS}
    where rl.return_id = NEW.id`;

  const refund = (ref: string) => `${ref}.payment_type = 'refund' AND ${ref}.status = 'refunded'`;
  const collected = (ref: string) => `${ref}.cod_status = 'collected'`;
  /** A counter column moved by the rows a payment or COD write qualifies. */
  const counter = (column: string, amount: (ref: string) => string, qualifies: (ref: string) => string, refs: ReadonlyArray<"NEW" | "OLD">) => {
    const term = (ref: string) => `${ref === "NEW" ? "+" : "-"} (case when order_id = ${ref}.order_id and ${qualifies(ref)} then ${amount(ref)} else 0 end)`;
    return `UPDATE analytics_order_facts SET ${column} = ${column} ${refs.map(term).join(" ")} WHERE order_id IN (${refs.map((ref) => `${ref}.order_id`).join(", ")})`;
  };
  const refundAmount = (ref: string) => `coalesce(${ref}.amount_minor, 0)`;
  const one = () => "1";
  const paymentColumns = ["order_id", "payment_type", "status", "amount_minor"];
  const codColumns = ["order_id", "cod_status"];

  // A changed fact unseals its day (old and new): readers take it from facts until resealed.
  const day = (ref: string) => bucketStart(`${ref}.created_at`, 86400);
  const sealed = (ref: string) => `EXISTS (SELECT 1 FROM analytics_sealed_days s WHERE s.day = ${day(ref)})`;
  const unseal = (refs: ReadonlyArray<"NEW" | "OLD">) => `DELETE FROM analytics_sealed_days WHERE day IN (${refs.map(day).join(", ")})`;

  return [
    trigger("analytics_orders_insert", "INSERT", "orders", upsert([...ORDER_COLUMNS, "given_sum"], orderState("NEW", "", orderMoneyBackSql("NEW")))),
    // Every order update asks the guard alone: naming the columns again would pass D1's statement limit.
    trigger("analytics_orders_update", "UPDATE", "orders", upsert(ORDER_COLUMNS, orderState("NEW")), changed(orderColumns)),
    // A payment or a sealed day's order edited changes no fact until money was given back.
    trigger("analytics_orders_money", "UPDATE OF total_amount_minor, balance_due_minor, paid_amount_minor, disputed_minor", "orders",
      `UPDATE analytics_order_facts SET given_sum = ${salesMoneyBackSql(orderMoneyBackSql("NEW"), "NEW.id")} WHERE order_id = NEW.id`,
      `${orderMoneyBackSql("OLD")} <> ${orderMoneyBackSql("NEW")}`),
    // A refund that names a gift card line settles beside the order's money, before or after it in the same batch.
    trigger("analytics_refunds_settled", "UPDATE OF status", "order_refunds",
      `UPDATE analytics_order_facts SET given_sum = (select ${salesMoneyBackSql(orderMoneyBackSql("o"), "o.id")} from orders o where o.id = NEW.order_id) WHERE order_id = NEW.order_id`,
      `OLD.status <> NEW.status AND EXISTS (SELECT 1 FROM order_refund_lines rl JOIN order_items i ON i.id = rl.order_item_id WHERE rl.refund_id = NEW.id AND i.fulfillment_type = 'gift_card')`),
    trigger("analytics_orders_reconvert", `UPDATE OF ${fxColumns.join(", ")}`, "orders", reconvert, changed(fxColumns)),
    trigger("analytics_order_items_insert", "INSERT", "order_items", applyLineSums(itemRow("NEW"))),
    trigger("analytics_order_items_update", `UPDATE OF ${itemColumns.join(", ")}`, "order_items",
      applyLineSums(`${itemRow("OLD")} union all ${itemRow("NEW")}`), changed(itemColumns)),
    trigger("analytics_order_items_delete", "DELETE", "order_items", applyLineSums(itemRow("OLD"))),
    trigger("analytics_return_lines_insert", "INSERT", "order_return_lines", applyLineSums(returnLineRows(["NEW"])),
      `NEW.approved_quantity <> 0 AND ${counted("NEW.return_id")}`),
    trigger("analytics_return_lines_update", "UPDATE OF order_id, return_id, order_item_id, approved_quantity", "order_return_lines",
      applyLineSums(returnLineRows(["OLD", "NEW"])),
      `(${changed(["order_id", "return_id", "order_item_id", "approved_quantity"])}) AND (${counted("OLD.return_id")} OR ${counted("NEW.return_id")})`),
    trigger("analytics_return_lines_delete", "DELETE", "order_return_lines", applyLineSums(returnLineRows(["OLD"])),
      `OLD.approved_quantity <> 0 AND ${counted("OLD.return_id")}`),
    trigger("analytics_returns_status", "UPDATE OF status", "order_returns", applyLineSums(returnRows),
      `${statusCounted("OLD")} <> ${statusCounted("NEW")}`),
    trigger("analytics_payments_insert", "INSERT", "order_payments", counter("refund_sum", refundAmount, refund, ["NEW"]), refund("NEW")),
    trigger("analytics_payments_update", `UPDATE OF ${paymentColumns.join(", ")}`, "order_payments",
      counter("refund_sum", refundAmount, refund, ["OLD", "NEW"]), `(${changed(paymentColumns)}) AND (${refund("OLD")} OR ${refund("NEW")})`),
    trigger("analytics_payments_delete", "DELETE", "order_payments", counter("refund_sum", refundAmount, refund, ["OLD"]), refund("OLD")),
    trigger("analytics_cod_insert", "INSERT", "cod_tracking", counter("cod_collected", one, collected, ["NEW"]), collected("NEW")),
    trigger("analytics_cod_update", `UPDATE OF ${codColumns.join(", ")}`, "cod_tracking",
      counter("cod_collected", one, collected, ["OLD", "NEW"]), `(${changed(codColumns)}) AND (${collected("OLD")} OR ${collected("NEW")})`),
    trigger("analytics_cod_delete", "DELETE", "cod_tracking", counter("cod_collected", one, collected, ["OLD"]), collected("OLD")),
    trigger("analytics_facts_unseal_insert", "INSERT", "analytics_order_facts", unseal(["NEW"]), sealed("NEW")),
    trigger("analytics_facts_unseal_update", "UPDATE", "analytics_order_facts", unseal(["OLD", "NEW"]), `${sealed("OLD")} OR ${sealed("NEW")}`),
    trigger("analytics_facts_unseal_delete", "DELETE", "analytics_order_facts", unseal(["OLD"]), sealed("OLD")),
    ...chargeTriggers(),
  ];
}

/**
 * The projection's charge triggers: `charge_sum` and `charge_tax_sum` follow
 * the order's `order_charges` rows. An order without a charge writes no row
 * there, so none of these runs for it.
 */
function chargeTriggers(): AnalyticsRollupTrigger[] {
  const move = (refs: ReadonlyArray<"NEW" | "OLD">) => {
    const by = (column: string) => refs.map((ref) => `${ref === "NEW" ? "+" : "-"} ${ref}.${column}`).join(" ");
    return `UPDATE analytics_order_facts SET charge_sum = charge_sum ${by("amount_minor")}, charge_tax_sum = charge_tax_sum ${by("tax_minor")} WHERE order_id = ${refs.at(-1)}.order_id`;
  };
  return [
    trigger("analytics_charges_insert", "INSERT", "order_charges", move(["NEW"])),
    trigger("analytics_charges_update", "UPDATE OF amount_minor, tax_minor", "order_charges", move(["OLD", "NEW"]), changed(["amount_minor", "tax_minor"])),
    trigger("analytics_charges_delete", "DELETE", "order_charges", move(["OLD"])),
  ];
}

/** A dispute's funds the bank took and kept (`payment_disputes.funds`). */
const DISPUTE_WITHDRAWN = "withdrawn";

/**
 * The projection's dispute triggers (migration 0220): `dispute_sum` follows
 * the counted amount of the order's disputes whose funds are withdrawn, so a
 * lost dispute is lost revenue once (with the refunds, in Returns), and a
 * reinstatement gives it back.
 */
export function generateAnalyticsDisputeTriggers(): AnalyticsRollupTrigger[] {
  const qualifies = (ref: string) => `${ref}.funds = '${DISPUTE_WITHDRAWN}'`;
  const counter = (refs: ReadonlyArray<"NEW" | "OLD">) => {
    const term = (ref: string) => `${ref === "NEW" ? "+" : "-"} (case when order_id = ${ref}.order_id and ${qualifies(ref)} then coalesce(${ref}.counted_minor, 0) else 0 end)`;
    return `UPDATE analytics_order_facts SET dispute_sum = dispute_sum ${refs.map(term).join(" ")} WHERE order_id IN (${refs.map((ref) => `${ref}.order_id`).join(", ")})`;
  };
  const columns = ["order_id", "funds", "counted_minor"];
  return [
    trigger("analytics_disputes_insert", "INSERT", "payment_disputes", counter(["NEW"]), qualifies("NEW")),
    trigger("analytics_disputes_update", `UPDATE OF ${columns.join(", ")}`, "payment_disputes",
      counter(["OLD", "NEW"]), `(${changed(columns)}) AND (${qualifies("OLD")} OR ${qualifies("NEW")})`),
    trigger("analytics_disputes_delete", "DELETE", "payment_disputes", counter(["OLD"]), qualifies("OLD")),
  ];
}
