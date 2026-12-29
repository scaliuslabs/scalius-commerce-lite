// One monetary definition for the transactionally maintained projection and the reports by line.
// Pure SQL text: no core imports, bindings, or database access.
export function shopMinorSql(expr: string, alias = "so"): string {
  return `(case when ${alias}.fx = 0 then (${expr}) else cast(round((${expr}) * ${alias}.fxm, 0) as bigint) end)`;
}

/** The order's shop-currency multiplier: its rate times 10^(shop places − order places), literals only. */
export function fxMultiplierText(shopDecimalPlaces: number, alias = "o"): string {
  const shifts = [0, 1, 2, 3].map((places) => {
    const shift = shopDecimalPlaces - places;
    return ` when ${places} then ${shift >= 0 ? `${10 ** shift}.0` : `${1 / 10 ** -shift}`}`;
  }).join("");
  return `cast(${alias}.fx_rate as double precision) * (case ${alias}.currency_decimal_places${shifts} else 1.0 end)`;
}

export const NON_SALES_STATUSES = ["incomplete", "cancelled"] as const;
/** The whole order was sent back or refunded: its sale is reversed in full. */
export const REVERSED_STATUSES = ["returned", "refunded"] as const;
/** A return case whose lines reverse sales (the merchant accepted it). */
export const COUNTED_RETURN_STATUSES = ["approved", "receiving", "completed"] as const;

const quoted = (values: readonly string[]) => values.map((value) => `'${value}'`).join(", ");

export interface SalesLineOptions {
  /**
   * Profit reports only: read `order_items.unit_cost_minor`, the sale-time unit
   * cost, and `kept`, the units that cost the store something. The value is the
   * SQL of those units for the line `oi`, asked only of an order that a return,
   * a refund or a withheld unit touched (`so.touched`); any other keeps all it sold.
   */
  unitsCosted?: string;
}

/**
 * `sl` → `lv`: the merchandise lines of the sales orders `so` (id, incl,
 * reversed, fx, fxm, beside) with their measures. A gift-card line is a liability
 * sold, not merchandise, and is left out.
 *
 * - gross: line subtotal, less its included tax when prices include tax
 * - disc: the line's discount allocation
 * - returned_qty: every unit of a reversed order, else units in accepted
 *   return cases (capped at the line quantity)
 * - returns: the returned share of (gross − disc), floored to the minor unit,
 *   and what was given back for units a refund names that did not come back
 *   (`nr`: of the order's money beside its returned goods, never more)
 * - kept_tax: the line tax less the returned share
 */
export function salesLinesCtesText(options: SalesLineOptions = {}): string {
  const unitCost = options.unitsCosted ? `, oi.unit_cost_minor as unit_cost, case when so.touched = 1 then ${options.unitsCosted} end as units_costed` : "";
  // Accepted return quantities of the scope's lines, read once through
  // order_return_lines(order_id, order_item_id) and joined by line, rather
  // than a correlated subquery the planner may repeat for every reference.
  // `so cross join` keeps the scope's orders the outer loop on SQLite (D1
  // keeps no table statistics): joined plainly, the planner walked every
  // line in the store and probed `so` (18 s a period on a million orders).
  // PostgreSQL plans a cross join with a WHERE key as the same inner join.
  // `nu` reads again only the lines of orders that gave money back beside returned goods, each asking what names it:
  // every CTE a statement reads twice counts twice against the engine's bound (analytics-statement-size.test.ts).
  const unitsOf = (units: string, from: string, alias: string, where: string) => `(select cast(coalesce(sum(${units}), 0) as bigint)
          from ${from} where ${alias}.order_id = oi.order_id and ${alias}.order_item_id = oi.id and ${where})`;
  const capped = (units: string) => `(case when ${units} > nu.quantity then nu.quantity else ${units} end)`;
  const [named, back] = [capped("nu.named"), capped("nu.back")].map((units) => lineReturnsSql("nu.gross", "nu.disc", "nu.quantity", units)) as [string, string];
  /** What the units a refund names were sold for, less those of the line that came back. */
  const worth = `(case when ${named} > ${back} then ${named} - ${back} else 0 end)`;
  return `rq as (
    select rl.order_item_id, cast(sum(rl.approved_quantity) as bigint) as approved
    from so
    cross join order_return_lines rl
    join order_returns rr on rr.id = rl.return_id
    where rl.order_id = so.id and rr.status in (${quoted(COUNTED_RETURN_STATUSES)})
    group by rl.order_item_id
  ),
  nu as materialized (
    select oi.id as line_id, oi.order_id, oi.quantity, so.beside,
      ${shopMinorSql("oi.line_subtotal_minor - case when so.incl = 1 then oi.tax_amount_minor else 0 end")} as gross,
      ${shopMinorSql("oi.discount_amount_minor")} as disc,
      ${unitsOf("rl.quantity", "order_refund_lines rl join order_refunds r on r.id = rl.refund_id", "rl", `r.status in (${SETTLED_REFUNDS})`)} as named,
      ${unitsOf("rl.approved_quantity", "order_return_lines rl join order_returns r on r.id = rl.return_id", "rl", `r.status in (${quoted(COUNTED_RETURN_STATUSES)})`)} as back
    from so
    cross join order_items oi
    where so.beside > 0 and oi.order_id = so.id and oi.fulfillment_type <> 'gift_card'
  ),
  nr as (
    select ns.line_id, case when ns.beside >= ns.whole then ns.worth
      else cast(round(ns.upto * (cast(ns.beside as double precision) / ns.whole), 0) as bigint)
        - cast(round((ns.upto - ns.worth) * (cast(ns.beside as double precision) / ns.whole), 0) as bigint) end as given
    from (
      select nu.line_id, nu.beside, ${worth} as worth, cast(sum(${worth}) over (partition by nu.order_id) as bigint) as whole,
        cast(sum(${worth}) over (partition by nu.order_id order by nu.line_id) as bigint) as upto
      from nu where nu.named > 0
    ) as ns where ns.worth > 0
  ),
  sl as (
    select oi.id as line_id, oi.order_id, oi.product_id, oi.variant_id, oi.quantity, oi.product_name, oi.variant_label${unitCost},
      ${shopMinorSql("oi.line_subtotal_minor - case when so.incl = 1 then oi.tax_amount_minor else 0 end")} as gross,
      ${shopMinorSql("oi.discount_amount_minor")} as disc,
      ${shopMinorSql("oi.tax_amount_minor")} as tax,
      case when so.reversed = 1 or rq.approved > oi.quantity then oi.quantity else coalesce(rq.approved, 0) end as returned_qty
    from so
    cross join order_items oi
    left join rq on rq.order_item_id = oi.id
    where oi.order_id = so.id and oi.fulfillment_type <> 'gift_card'
  ),
  lv as (
    select sl.*,${options.unitsCosted ? " coalesce(sl.units_costed, sl.quantity - sl.returned_qty) as kept," : ""}
      ${lineReturnsSql("sl.gross", "sl.disc", "sl.quantity", "sl.returned_qty")} + coalesce(nr.given, 0) as returns,
      ${lineKeptTaxSql("sl.tax", "sl.quantity", "sl.returned_qty")} as kept_tax
    from sl left join nr on nr.line_id = sl.line_id
  )`;
}

/** The returned share of a line's (gross − discount) for `returned` of `quantity` units, floored. */
export function lineReturnsSql(gross: string, disc: string, quantity: string, returned: string): string {
  return `(case when ${returned} = 0 then 0 when ${returned} = ${quantity} then ${gross} - ${disc}
    else ((${gross} - ${disc}) * ${returned}) / ${quantity} end)`;
}

/** A line's tax less its returned share. */
export function lineKeptTaxSql(tax: string, quantity: string, returned: string): string {
  return `(case when ${returned} = 0 then ${tax} when ${returned} = ${quantity} then 0
    else ${tax} - (${tax} * ${returned}) / ${quantity} end)`;
}

/**
 * The money an order gave back, in its own currency's minor units: its total,
 * less what the store still holds of it and what the buyer still owes. The
 * order row alone says it, for whatever the money was for: a refund and a
 * bank's withdrawal are given back; the return of a payment that came twice is
 * not (the store still holds the total), nor is one the buyer owes again (a
 * part-paid invoice). Every row holds its balance (`deriveOrderPaymentState`;
 * migration 0239 filled the ones placed before it was kept).
 */
export function orderMoneyBackSql(o: string): string {
  return `max(${o}.total_amount_minor - ${o}.balance_due_minor - ${o}.paid_amount_minor + ${o}.disputed_minor, 0)`;
}

/**
 * The money an order gave back on what it sold: `orderMoneyBackSql` less what
 * its refunds paid back for gift card lines they name. A gift card is no sale,
 * so its refund takes nothing off the goods beside it. A refund that names no
 * line stays the goods' (nothing says otherwise). `back` and `orderId`: SQL
 * expressions of the money given back and of the order.
 */
export function salesMoneyBackSql(back: string, orderId: string): string {
  return `max(${back} - coalesce((
    select cast(sum(min(r.amount_minor, g.paid)) as bigint) from (
      select rl.refund_id, cast(sum(rl.quantity * (i.line_subtotal_minor - i.discount_amount_minor) / i.quantity) as bigint) as paid
      from order_refund_lines rl join order_items i on i.id = rl.order_item_id
      where rl.order_id = ${orderId} and i.fulfillment_type = 'gift_card' group by rl.refund_id
    ) g join order_refunds r on r.id = g.refund_id where r.status in (${SETTLED_REFUNDS})), 0), 0)`;
}

/** An `order_refunds` status whose money, all or part of it, went back. */
const SETTLED_REFUNDS = "'refunded', 'partial'";

/**
 * What an order gave back, in shop-currency minor units: the one definition
 * behind the projection's measures (`analyticsFactMeasureSql`), which every
 * reader takes its sales figures from, so they agree with the money the store
 * kept. Each argument is an SQL expression of a sales order.
 *
 * - A reversed order (`returned`, `refunded`) returns all its merchandise,
 *   its delivery, its charges and its taxes.
 * - Once money went back (`refund`: `orderMoneyBackSql`), the money decides, whatever it was for (returned
 *   goods, a goodwill refund, both, or a return less a restocking fee): it
 *   comes off the taxes the returned goods already took out, then off the
 *   merchandise (`returns`), then off the delivery (`shippingBack`), then off
 *   the apps' charges (`chargesBack`), and what is left over off the taxes
 *   still counted (`taxesBack`). So total sales =
 *   charged − given back.
 * - Until any money went back, the accepted returned goods count, refunded
 *   later or never owed (cash on delivery never paid).
 */
export function orderGivenBackText(order: {
  reversed: string;
  /** Gross less discounts. */
  merchandise: string;
  itemReturns: string;
  reversedReturns: string;
  /** The tax of the returned goods, which the order's taxes no longer count. */
  itemReturnsTax: string;
  refund: string;
  shipping: string;
  /** The apps' charges, without the tax they include. */
  charges: string;
  /** The taxes the order still counts: those of the goods kept, the delivery's and the charges'. */
  taxes: string;
}): { returns: string; shippingBack: string; chargesBack: string; taxesBack: string } {
  const { reversed, merchandise, itemReturns, reversedReturns, itemReturnsTax, refund, shipping, charges, taxes } = order;
  const before = `${refund} - ${itemReturnsTax} - max(${merchandise}, 0) - max(${shipping}, 0)`;
  const given = `(${refund} - ${itemReturnsTax})`;
  return {
    returns: `(case when ${reversed} = 1 then ${reversedReturns}
      when ${refund} <= 0 then ${itemReturns}
      when ${given} <= 0 or ${merchandise} <= 0 then 0
      when ${given} < ${merchandise} then ${given} else ${merchandise} end)`,
    shippingBack: `(case when ${reversed} = 1 or ${refund} <= 0 or ${given} <= ${merchandise} or ${shipping} <= 0 then 0
      when ${given} - ${merchandise} < ${shipping} then ${given} - ${merchandise} else ${shipping} end)`,
    chargesBack: `(case when ${reversed} = 1 or ${refund} <= 0 then 0 else max(min(${before}, ${charges}), 0) end)`,
    taxesBack: `(case when ${reversed} = 1 or ${refund} <= 0 then 0
      else max(min(${before} - ${charges}, ${taxes}), 0) end)`,
  };
}
