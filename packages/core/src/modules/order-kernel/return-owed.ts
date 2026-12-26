// What a store has to give back, in one place: the order list, Money to
// return, the order page, "Keep the rest", the return's message and the
// refund the dashboard suggests all read it. Two sums per order:
//
//   goods  = the value of every unit that came back − the refunds that settled it
//   beyond = what was paid and never let off − what the order costs
//
// Every refund keeps how much of it is money the order did not cost or owes
// again (`not_forgiven_minor`, payments/payment-state.ts `notForgivenOf`), so
// one taka never counts in both sums. While the buyer still owes, goods that
// came back first lower that (`unsettledGoodsMinorSql` is part of the order's
// ledger): nothing is asked and given back at once. The rest of a refund settles returned
// goods, but for a gift: all of a goodwill refund, and the part of one that
// names units still with the buyer; and the delivery given back with items.
// What a bank took back and what staff kept settle goods first. A rest no cash
// can pay is settled too, once money went back by hand (`settledRestSql`).
import { eq, sql, type SQL } from "drizzle-orm";
import type { SQLiteColumn } from "drizzle-orm/sqlite-core";
import {
  deliveryShipments,
  orderEvents,
  orderFulfillmentLines,
  orderFulfillments,
  orderItems,
  orderPayments,
  orderRefundLines,
  orderRefunds,
  orderReturnLines,
  orderReturns,
  orders,
  PaymentRecordStatus,
  refundAttempts,
} from "@scalius/database/schema";
import { refundLineValueSql } from "@scalius/shared/refund-line-value";
import { cashIncrementSql } from "@scalius/shared/currency-policy";
import { HAND_SETTLED_PAYMENT_METHODS } from "@scalius/shared/order-payment-methods";
import type { Database } from "@scalius/database/client";
import { qualifiedColumn } from "../../utils/qualified-column";
import { refundsChargesMinorSql } from "./order-charges";
import { orderIsOverSql } from "./order-end";
import { setAsideMarkSql, setAsideRowSql } from "./set-aside";

/** A sum over an order line's (`itemId`) refunds that did not fail. */
const overRefundLinesSql = (itemId: SQL, amount: SQL) => sql<number>`COALESCE((
    SELECT CAST(SUM(${amount}) AS BIGINT) FROM ${orderRefundLines}
    INNER JOIN ${orderRefunds} ON ${qualifiedColumn(orderRefunds.id)} = ${qualifiedColumn(orderRefundLines.refundId)}
    WHERE ${qualifiedColumn(orderRefundLines.orderItemId)} = ${itemId} AND ${qualifiedColumn(orderRefunds.status)} <> 'failed'
  ), 0)`.mapWith(Number);

/**
 * Whether everything paid for the refund's order is back with the buyer, and
 * nothing of it is due. `asIf` reads it so for a refund about to say it.
 */
const allMoneyBackSql = (asIf = false) => asIf ? sql`1 = 1`
  : sql`(SELECT sold.payment_status FROM ${orders} AS sold WHERE sold.id = ${qualifiedColumn(orderRefunds.orderId)}) = 'refunded'`;

/** Of a refund's line, the units it took off the order: all it names, but of a price reduction only those that were back; the rest are cheaper. */
const UNITS_TAKEN_OFF = sql`CASE WHEN ${qualifiedColumn(orderRefunds.priceReduction)} = 1 THEN ${qualifiedColumn(orderRefundLines.backQuantity)} ELSE ${qualifiedColumn(orderRefundLines.quantity)} END`;

/**
 * Units of the `order_items` row that refunds took off the order. Once all the
 * order's money is back nobody paid for the units a price reduction named
 * either: they are off it too, whichever refund gave the rest.
 */
export function refundedUnitsSql(allMoneyBack = false): SQL<number> {
  const taken = sql`CASE WHEN ${qualifiedColumn(orderRefunds.priceReduction)} = 1 AND ${allMoneyBackSql(allMoneyBack)} THEN ${qualifiedColumn(orderRefundLines.quantity)} ELSE ${UNITS_TAKEN_OFF} END`;
  const ordered = qualifiedColumn(orderItems.quantity);
  // Two price reductions may have named the same unit.
  return sql<number>`(SELECT CASE WHEN off_order.units > ${ordered} THEN ${ordered} ELSE off_order.units END
    FROM (SELECT ${overRefundLinesSql(qualifiedColumn(orderItems.id), taken)} AS units) AS off_order)`.mapWith(Number);
}

/** Of them, those that were back when their refund was made: it was for those. */
export const refundedForBackSql = (itemId: SQL) => overRefundLinesSql(itemId, qualifiedColumn(orderRefundLines.backQuantity));

/** What price reductions took off the `order_items` row's units still on the order, minor units, and how many units they made cheaper. */
export const loweredMinorSql = () => overRefundLinesSql(qualifiedColumn(orderItems.id), sql`CASE WHEN ${allMoneyBackSql()} THEN 0 ELSE ${qualifiedColumn(orderRefundLines.loweredMinor)} END`);
export const loweredUnitsSql = () => overRefundLinesSql(qualifiedColumn(orderItems.id), sql`CASE WHEN ${allMoneyBackSql()} THEN 0 ELSE ${qualifiedColumn(orderRefundLines.quantity)} - ${UNITS_TAKEN_OFF} END`);

/**
 * Nobody paid for what this parcel holds: its order is over, or refunds took
 * every unit of it off the order, with or without the delivery's money. That
 * is so when the units still paid for are all with the buyer already: one that
 * is only on its way in another parcel says nothing of which is the paid one.
 * Correlated to the outer select's `orders` row.
 */
export function parcelUnpaidForSql(shipmentId: string): SQL<number> {
  const q = qualifiedColumn;
  const held = sql`(SELECT handed.id FROM ${orderFulfillments} AS handed WHERE handed.shipment_id = ${shipmentId} ORDER BY handed.created_at DESC, handed.id DESC LIMIT 1)`;
  const lines = sql`${orderFulfillmentLines} INNER JOIN ${orderItems} ON ${q(orderItems.id)} = ${q(orderFulfillmentLines.orderItemId)} WHERE ${q(orderFulfillmentLines.fulfillmentId)} = ${held}`;
  // Given over the counter, or in a parcel that was delivered, less what came back of those.
  const reached = (shipment: SQL) => sql`(${shipment} IS NULL OR (${shipment} <> ${shipmentId} AND (SELECT other.status FROM ${deliveryShipments} AS other WHERE other.id = ${shipment}) IN ('delivered', 'partial_delivered')))`;
  // Of a partly delivered parcel whose rest nobody counted yet only this is sure: of its one item, one unit.
  const sure = sql`CASE WHEN EXISTS (SELECT 1 FROM ${deliveryShipments} AS part WHERE part.id = handed.shipment_id AND part.status = 'partial_delivered' AND part.returning_at IS NOT NULL)
      THEN CASE WHEN (SELECT count(*) FROM ${orderFulfillmentLines} AS beside WHERE beside.fulfillment_id = handed.id) = 1 THEN 1 ELSE 0 END ELSE given.quantity END`;
  const withBuyer = sql`(SELECT coalesce(sum(${sure}), 0) FROM ${orderFulfillmentLines} AS given INNER JOIN ${orderFulfillments} AS handed ON handed.id = given.fulfillment_id
      WHERE given.order_item_id = ${q(orderItems.id)} AND handed.status = 'active' AND ${reached(sql`handed.shipment_id`)})
    - (SELECT coalesce(sum(back.received_quantity), 0) FROM ${orderReturnLines} AS back INNER JOIN ${orderReturns} AS ret ON ret.id = back.return_id
      WHERE back.order_item_id = ${q(orderItems.id)} AND ret.status NOT IN ('cancelled', 'rejected') AND (ret.source <> 'courier_return' OR ${reached(sql`ret.source_reference_id`)}))`;
  const paidFor = sql`(${q(orderItems.quantity)} - ${refundedUnitsSql()})`;
  return sql<number>`CASE WHEN ${orderIsOverSql()} THEN 1
    WHEN ${q(orders.paymentStatus)} = 'partially_refunded' AND EXISTS (SELECT 1 FROM ${lines}) AND NOT EXISTS (SELECT 1 FROM ${lines} AND ${paidFor} > 0 AND ${paidFor} > ${withBuyer}) THEN 1 ELSE 0 END`.mapWith(Number);
}

/** Units of an order line that came back. */
export const receivedUnitsSql = (itemId: SQL) => overReturnLinesSql(itemId, orderReturnLines.receivedQuantity);

/** Of them, those that came back damaged: neither on the shelf again nor of an item whose stock is not counted (`untracked_quantity`). */
export const damagedUnitsSql = (itemId: SQL) => overReturnLinesSql(itemId, orderReturnLines.damagedQuantity);

/** Of them, those on the shelf again. */
export const restockedUnitsSql = (itemId: SQL) => overReturnLinesSql(itemId, orderReturnLines.restockQuantity);

function overReturnLinesSql(itemId: SQL, units: SQLiteColumn): SQL<number> {
  return sql<number>`COALESCE((
    SELECT CAST(SUM(${qualifiedColumn(units)}) AS BIGINT) FROM ${orderReturnLines}
    INNER JOIN ${orderReturns} ON ${qualifiedColumn(orderReturns.id)} = ${qualifiedColumn(orderReturnLines.returnId)}
    WHERE ${qualifiedColumn(orderReturnLines.orderItemId)} = ${itemId}
      AND ${qualifiedColumn(orderReturns.status)} NOT IN ('cancelled', 'rejected')
  ), 0)`;
}

/**
 * Units of the `order_items` row whose money is owed because they came back:
 * no refund was for them, and the buyer paid for more units than are with
 * them. What a refund of the owed money suggests. Correlated to the row.
 */
export function returnOwedUnitsSql(): SQL<number> {
  const id = qualifiedColumn(orderItems.id);
  return sql<number>`(SELECT ${owedOfSql(sql`line.back`, sql`line.for_back`, sql`line.short`)} FROM (SELECT ${receivedUnitsSql(id)} AS back, ${refundedForBackSql(id)} AS for_back,
    ${qualifiedColumn(orderItems.quantity)} - ${qualifiedColumn(orderItems.fulfilledQuantity)} - ${refundedUnitsSql()} AS short) AS line)`.mapWith(Number);
}

/**
 * Units owed of those `back`: at most what no refund was for, and at most
 * what the buyer paid for and does not have (`short`: ordered, less handed
 * over, less refunded; and those back).
 */
const owedOfSql = (back: SQL, forBack: SQL, short: SQL) => sql`CASE WHEN ${back} <= ${forBack} OR ${short} + ${back} <= 0 THEN 0
    WHEN ${short} + ${back} < ${back} - ${forBack} THEN ${short} + ${back} ELSE ${back} - ${forBack} END`;

/** Refund payments to read as though a write under way had moved them: these completed, this one not. */
export interface RefundsAsIf { completed?: readonly string[]; not?: string }

/** The `order_payments` row named `row` is a refund that completed. */
const completedRefundSql = (row: SQL, { completed = [], not }: RefundsAsIf = {}) => sql`((${row}.status = ${PaymentRecordStatus.REFUNDED}
    ${completed.length > 0 ? sql`OR ${row}.id IN (SELECT value FROM json_each(${JSON.stringify(completed)}))` : sql``})${not ? sql` AND ${row}.id <> ${not}` : sql``})`;

/** A sum over the order's completed refunds of its own money, never of money set aside. Correlated to the outer select's `orders` row. */
const overRefundsSql = (amount: SQL, asIf?: RefundsAsIf) => sql<number>`COALESCE((
    SELECT SUM(${amount}) FROM ${orderPayments}
    WHERE ${qualifiedColumn(orderPayments.orderId)} = ${qualifiedColumn(orders.id)} AND ${qualifiedColumn(orderPayments.paymentType)} = 'refund'
      AND ${completedRefundSql(sql`${orderPayments}`, asIf)} AND NOT ${setAsideRowSql()}
  ), 0)`.mapWith(Number);

/** The order's own money given back so far, minor units: by refunds, and a gift card's when the order was cancelled (its payment itself reads refunded). */
export const refundedMinorSql = (): SQL<number> => sql<number>`CAST(COALESCE((
    SELECT SUM(${qualifiedColumn(orderPayments.amountMinor)}) FROM ${orderPayments}
    WHERE ${qualifiedColumn(orderPayments.orderId)} = ${qualifiedColumn(orders.id)} AND ${qualifiedColumn(orderPayments.status)} = ${PaymentRecordStatus.REFUNDED} AND NOT ${setAsideRowSql()}
  ), 0) AS BIGINT)`.mapWith(Number);

/** Of it, what let the buyer off. */
const forgivenMinorSql = (asIf?: RefundsAsIf) => overRefundsSql(sql`${qualifiedColumn(orderPayments.amountMinor)} - ${qualifiedColumn(orderPayments.notForgivenMinor)}`, asIf);

/** What came in for the order and was not taken back while it was owed: what its cost less this leaves is due. */
const cameInMinorSql = (asIf?: RefundsAsIf) => sql`COALESCE((
    SELECT SUM(CASE WHEN ${qualifiedColumn(orderPayments.paymentType)} = 'refund' THEN -${qualifiedColumn(orderPayments.notForgivenMinor)} ELSE ${qualifiedColumn(orderPayments.amountMinor)} END) FROM ${orderPayments}
    WHERE ${qualifiedColumn(orderPayments.orderId)} = ${qualifiedColumn(orders.id)} AND NOT ${setAsideRowSql()}
      AND CASE WHEN ${qualifiedColumn(orderPayments.paymentType)} = 'refund' THEN ${completedRefundSql(sql`${orderPayments}`, asIf)}
        ELSE ${qualifiedColumn(orderPayments.status)} IN (${PaymentRecordStatus.SUCCEEDED}, ${PaymentRecordStatus.REFUNDED}) END
  ), 0)`;

/** An order line's net price, with its tax when prices exclude it (the outer row's mode: another `orders` in here would capture its id). */
const lineNetSql = () => sql`${qualifiedColumn(orderItems.lineSubtotalMinor)} - ${qualifiedColumn(orderItems.discountAmountMinor)}
  + CASE WHEN ${qualifiedColumn(orders.pricesIncludeTax)} = 1 THEN 0 ELSE ${qualifiedColumn(orderItems.taxAmountMinor)} END`;

/** Whether any unit of the order came back. Correlated to the outer select's `orders` row. */
export function cameBackSql(): SQL<number> {
  return sql<number>`EXISTS (SELECT 1 FROM ${orderReturnLines} AS came_back
    WHERE came_back.order_id = ${qualifiedColumn(orders.id)} AND came_back.received_quantity > 0)`;
}

/**
 * The value of every unit that is off the order, back or refunded and never
 * back, of the lines that had any back. Divided once per line: units that go
 * one at a time are worth the whole line. What the latter were worth when they
 * were refunded comes off beside it (`away`), so the last unit back has the
 * rest of the line, its last minor unit included.
 */
function returnedValueSql(): SQL {
  return sql`COALESCE((
    SELECT SUM(${sql.raw(refundLineValueSql({ net: "line.net", quantity: "line.quantity", refunded: "0", units: "(line.off_order + line.owed)" }))})
    FROM (
      SELECT units.net AS net, units.quantity AS quantity, units.off_order AS off_order, ${owedOfSql(sql`units.back`, sql`units.for_back`, sql`(units.quantity - units.handed_over - units.off_order)`)} AS owed
      FROM (SELECT ${lineNetSql()} AS net, ${qualifiedColumn(orderItems.quantity)} AS quantity, ${qualifiedColumn(orderItems.fulfilledQuantity)} AS handed_over,
        ${overRefundLinesSql(qualifiedColumn(orderItems.id), UNITS_TAKEN_OFF)} AS off_order, ${refundedForBackSql(qualifiedColumn(orderItems.id))} AS for_back,
        ${receivedUnitsSql(qualifiedColumn(orderItems.id))} AS back
      FROM ${orderItems}
      WHERE ${qualifiedColumn(orderItems.quantity)} > 0 AND ${qualifiedColumn(orderItems.id)} IN (
        SELECT came_back.order_item_id FROM ${orderReturnLines} AS came_back
        WHERE came_back.order_id = ${qualifiedColumn(orders.id)} AND came_back.received_quantity > 0
      )) AS units
    ) AS line
  ), 0)`;
}

/**
 * What staff kept of the money owed for returned goods (`refund_kept` entries:
 * `returnedMinor`, never the part a failed goodwill refund left; an entry
 * without it was all for returned goods); with `until`, by then.
 */
export function keptMinorSql(until?: SQL): SQL {
  return sql`COALESCE((
    SELECT SUM(CAST(COALESCE(json_extract(${qualifiedColumn(orderEvents.data)}, '$.returnedMinor'), json_extract(${qualifiedColumn(orderEvents.data)}, '$.amountMinor')) AS INTEGER)) FROM ${orderEvents}
    WHERE ${qualifiedColumn(orderEvents.orderId)} = ${qualifiedColumn(orders.id)} AND ${qualifiedColumn(orderEvents.kind)} = 'refund_kept'${until ? sql` AND ${qualifiedColumn(orderEvents.createdAt)} <= ${until}` : sql``}
  ), 0)`;
}

/**
 * `answer` over what the goods that came back are still worth (`goods.worth`,
 * below zero when more than settled), what staff kept of that (`goods.kept`),
 * what refunds let the buyer off (`goods.forgiven`) and how much of that by
 * refunds that said neither what for nor that they were a gift
 * (`goods.by_amount`). That settles goods, but for gifts (all of a goodwill
 * refund; of one that names units still with the buyer, what it gave beyond
 * its units that came back) the charges it names, and the delivery given back
 * beside items, as far as the order charged any: what refunds gave beyond
 * their units, once it made up for what those before fell short of: not what
 * only lowered the due, nor what staff kept or a refund for nothing paid since. The units back that are not owed (`owedOfSql`) are
 * those of the refunds made for them, then of the earliest others. Of a price
 * reduction, the owed units' share is settled; units a refund took off the
 * order took theirs with them. The sums are one aggregate row, which SQLite
 * reads once instead of copying into each use: D1 bounds the tables of a
 * statement.
 */
const fromGoodsSql = (answer: SQL, asIf?: RefundsAsIf): SQL => {
  const beyond = sql`CASE WHEN refund.back < refund.given THEN refund.given - refund.back ELSE 0 END`;
  const besideItems = sql`CASE WHEN refund.goodwill = 0 AND refund.units > 0 AND refund.kept_by_buyer = 0 THEN ${beyond} ELSE 0 END`;
  // Of two in one second, the one that fell short first.
  const soFar = sql`ORDER BY refund.made_at, ${besideItems}, refund.refund_id ROWS UNBOUNDED PRECEDING`;
  const cancelled = sql`COALESCE(${UNITS_TAKEN_OFF}, 0)`;
  const lowered = sql`COALESCE(${qualifiedColumn(orderRefundLines.loweredMinor)}, 0)`;
  const ofLine = sql`PARTITION BY ${qualifiedColumn(orderRefundLines.orderItemId)}`;
  const before = sql`ORDER BY ${qualifiedColumn(orderRefunds.createdAt)}, ${qualifiedColumn(orderRefunds.id)} ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING`;
  const unitsWorth = (from: string, units: string) => sql.raw(refundLineValueSql({ net: "split.net", quantity: "split.quantity", refunded: from, units }));
  /** `units` of those before them, at most `most`. */
  const within = (units: SQL, most: SQL) => sql`CASE WHEN ${units} <= 0 THEN 0 WHEN ${units} < ${most} THEN ${units} ELSE ${most} END`;
  // The charges it names beside items: their part of what went back is no goods' money (`chargesPartOf`, in SQL). One refunded alone is goodwill, all of it.
  const chargesMinor = sql`(CASE WHEN ${qualifiedColumn(orderRefunds.goodwill)} = 1 OR ${qualifiedColumn(orderRefundLines.id)} IS NULL THEN 0 ELSE ${refundsChargesMinorSql()} END)`;
  const missing = sql`(${qualifiedColumn(orderRefunds.amountMinor)} - COALESCE((
      SELECT CAST(SUM(sent.amount_minor) AS BIGINT) FROM ${refundAttempts} INNER JOIN ${orderPayments} AS sent ON sent.id = ${qualifiedColumn(refundAttempts.refundPaymentId)} AND ${completedRefundSql(sql`sent`, asIf)}
      WHERE ${qualifiedColumn(refundAttempts.refundGroupId)} = ${qualifiedColumn(orderRefunds.id)}), 0))`;
  const charged = sql`CASE WHEN named.missing <= 0 THEN named.charges WHEN named.charges > named.missing THEN named.charges - named.missing ELSE 0 END`;
  const named = sql`SELECT ${qualifiedColumn(orderRefunds.id)} AS refund_id, ${qualifiedColumn(orderRefunds.createdAt)} AS made_at, ${qualifiedColumn(orderRefunds.goodwill)} AS goodwill,
      COALESCE((
        SELECT SUM(paid_back.amount_minor - paid_back.not_forgiven_minor) FROM ${refundAttempts}
        INNER JOIN ${orderPayments} AS paid_back ON paid_back.id = ${qualifiedColumn(refundAttempts.refundPaymentId)} AND ${completedRefundSql(sql`paid_back`, asIf)}
        INNER JOIN ${orderPayments} AS paid ON paid.id = ${qualifiedColumn(refundAttempts.sourcePaymentId)} AND NOT ${setAsideMarkSql(sql`paid.metadata`)}
        WHERE ${qualifiedColumn(refundAttempts.refundGroupId)} = ${qualifiedColumn(orderRefunds.id)}
      ), 0) AS given, ${chargesMinor} AS charges, ${missing} AS missing,
      COALESCE(${qualifiedColumn(orderRefundLines.quantity)}, 0) AS units, ${cancelled} AS taken_off, COALESCE(${qualifiedColumn(orderRefundLines.backQuantity)}, 0) AS were_back, ${lowered} AS lowered,
      ${lineNetSql()} AS net, ${qualifiedColumn(orderItems.quantity)} AS quantity,
      CAST(COALESCE(SUM(${cancelled}) OVER (${ofLine} ${before}), 0) AS BIGINT) AS named_before,
      CAST(COALESCE(SUM(COALESCE(${qualifiedColumn(orderRefundLines.backQuantity)}, 0)) OVER (${ofLine} ${before}), 0) AS BIGINT) AS back_before,
      CAST(SUM(COALESCE(${qualifiedColumn(orderRefundLines.quantity)}, 0) - ${cancelled}) OVER (${ofLine}) AS BIGINT) AS lowered_units,
      CAST(COALESCE(SUM(CASE WHEN ${lowered} > 0 THEN ${lowered} ELSE 0 END) OVER (${ofLine} ${before}), 0) + SUM(CASE WHEN ${lowered} < 0 THEN ${lowered} ELSE 0 END) OVER (${ofLine}) AS BIGINT) AS lowered_still,
      CAST(SUM(COALESCE(${qualifiedColumn(orderRefundLines.backQuantity)}, 0)) OVER (${ofLine}) AS BIGINT) AS for_back,
      CAST(SUM(${cancelled}) OVER (${ofLine}) AS BIGINT) AS cancelled, ${qualifiedColumn(orderItems.fulfilledQuantity)} AS handed_over,
      ${receivedUnitsSql(qualifiedColumn(orderItems.id))} AS received
    FROM ${orderRefunds}
    LEFT JOIN ${orderRefundLines} ON ${qualifiedColumn(orderRefundLines.refundId)} = ${qualifiedColumn(orderRefunds.id)}
    LEFT JOIN ${orderItems} ON ${qualifiedColumn(orderItems.id)} = ${qualifiedColumn(orderRefundLines.orderItemId)}
    WHERE ${qualifiedColumn(orderRefunds.orderId)} = ${qualifiedColumn(orders.id)} AND ${qualifiedColumn(orderRefunds.status)} <> 'failed'`;
  return sql`(SELECT ${answer} FROM (SELECT sums.returned - sums.away - sums.forgiven + sums.gifts + CASE WHEN sums.delivery < sums.shipping THEN sums.delivery ELSE sums.shipping END AS worth,
      sums.kept AS kept, sums.forgiven AS forgiven, sums.forgiven - sums.told AS by_amount
    FROM (SELECT ${returnedValueSql()} AS returned, ${forgivenMinorSql(asIf)} AS forgiven, ${keptMinorSql()} AS kept, ${qualifiedColumn(orders.shippingAmountMinor)} AS shipping, COALESCE(SUM(refund.away), 0) AS away,
      COALESCE(SUM(CASE WHEN refund.goodwill = 1 OR refund.units > 0 THEN refund.given + refund.charged ELSE 0 END), 0) AS told,
      COALESCE(SUM(CASE WHEN refund.goodwill = 1 THEN refund.given WHEN refund.kept_by_buyer > 0 THEN ${beyond} ELSE 0 END + refund.charged), 0) AS gifts,
      COALESCE(MAX(CASE WHEN refund.short_yet <= 0 THEN refund.beside WHEN refund.beside > refund.short_yet THEN refund.beside - refund.short_yet ELSE 0 END), 0) AS delivery
    FROM (SELECT refund.*, SUM(${besideItems}) OVER (${soFar}) AS beside,
      SUM(CASE WHEN refund.goodwill = 1 THEN 0 WHEN refund.units = 0 THEN -refund.given WHEN refund.given < refund.back THEN refund.back - refund.given ELSE 0 END) OVER (${soFar}) - ${keptMinorSql(sql`refund.made_at`)} - ${orZero(sql`${total()} - ${cameInMinorSql(asIf)}`)} AS short_yet
    FROM (
      SELECT split.refund_id AS refund_id, MIN(split.made_at) AS made_at, MIN(split.goodwill) AS goodwill, SUM(split.units) AS units, SUM(split.units - split.back - split.back_since) AS kept_by_buyer, MIN(split.charged) AS charged,
        CASE WHEN MIN(split.given - split.charged) + SUM(split.of_price) > 0 THEN MIN(split.given - split.charged) + SUM(split.of_price) ELSE 0 END AS given,
        SUM(CASE WHEN split.back > 0 THEN ${unitsWorth("split.named_before", "split.back")} ELSE 0 END
          + CASE WHEN split.back_since > 0 THEN ${unitsWorth("(split.named_before + split.back)", "split.back_since")} ELSE 0 END
          + CASE WHEN split.lowered <= 0 THEN 0 WHEN split.owed_units < split.cheaper_units THEN (split.lowered + split.of_price) * split.owed_units / split.cheaper_units ELSE split.lowered + split.of_price END) AS back,
        SUM(CASE WHEN split.received > 0 AND split.taken_off > split.back + split.back_since THEN ${unitsWorth("(split.named_before + split.back + split.back_since)", "(split.taken_off - split.back - split.back_since)")} ELSE 0 END) AS away
      FROM (
        SELECT owing.*,
          CASE WHEN owing.lowered_units < owing.quantity - owing.cancelled THEN owing.lowered_units ELSE owing.quantity - owing.cancelled END AS cheaper_units,
          ${within(sql`owing.received - owing.owed_units - owing.back_before`, sql`owing.were_back`)} AS back,
          ${within(sql`owing.received - owing.owed_units - owing.for_back - owing.named_before + owing.back_before`, sql`(owing.taken_off - owing.were_back)`)} AS back_since,
          CASE WHEN owing.lowered <= 0 THEN -owing.lowered WHEN owing.lowered_still + owing.lowered <= 0 THEN -owing.lowered WHEN owing.lowered_still < 0 THEN owing.lowered_still ELSE 0 END AS of_price
        FROM (SELECT named.*, ${charged} AS charged, ${owedOfSql(sql`named.received`, sql`named.for_back`, sql`(named.quantity - named.handed_over - named.cancelled)`)} AS owed_units FROM (${named}) AS named) AS owing
      ) AS split
      GROUP BY split.refund_id
    ) AS refund) AS refund) AS sums) AS goods)`;
};

const paid = () => qualifiedColumn(orders.paidAmountMinor);
const disputed = () => qualifiedColumn(orders.disputedMinor);
const total = () => qualifiedColumn(orders.totalAmountMinor);

/** The lower of two amounts read once each: `min` is an aggregate on PostgreSQL. */
const lowerSql = (one: SQL, other: SQL) => sql`(SELECT CASE WHEN two.a < two.b THEN two.a ELSE two.b END FROM (SELECT ${one} AS a, ${other} AS b) AS two)`;

/**
 * What the goods that came back take off what the buyer owes: their worth no
 * refund paid for and staff did not keep, minor units. A refund that names
 * nothing pays for goods only as far as money was owed for them: it never
 * leaves the buyer owing it again. Part of the order's ledger
 * (payments/payment-state.ts). Correlated to the outer select's `orders` row.
 */
export function unsettledGoodsMinorSql(asIf?: RefundsAsIf): SQL<number> {
  const answer = sql`(SELECT cost.goods + CASE WHEN cost.unpaid <= cost.goods THEN 0
      WHEN cost.unpaid - cost.goods < goods.by_amount THEN cost.unpaid - cost.goods ELSE goods.by_amount END
    FROM (SELECT CASE WHEN goods.worth > goods.kept THEN goods.worth - goods.kept ELSE 0 END AS goods, ${total()} - ${cameInMinorSql(asIf)} AS unpaid) AS cost)`;
  return sql<number>`(CASE WHEN ${cameBackSql()} THEN ${fromGoodsSql(answer, asIf)} ELSE 0 END)`.mapWith(Number);
}

/**
 * The line every breakdown of a placed order's total shows after it: the part
 * of the total neither refunded, nor paid, nor due (`orderDueMinor`), minor
 * units. While the order is open that is what the items that came back before
 * they were paid for were worth; once it is over, all that is left. A column
 * of the read that has the order: an order with nothing back costs one probe,
 * never a trip. Correlated to the outer select's `orders` row.
 */
export function returnedNotChargedMinorSql(): SQL<number> {
  const left = sql`${total()} - ${paid()} - ${refundedMinorSql()}`;
  return sql<number>`(CASE WHEN ${orderIsOverSql()} THEN ${orZero(left)}
    WHEN ${cameBackSql()} THEN ${orZero(lowerSql(sql`${left} - ${qualifiedColumn(orders.balanceDueMinor)}`, unsettledGoodsMinorSql()))} ELSE 0 END)`.mapWith(Number);
}

/**
 * What the goods are owed before a bank's share, below zero when nothing:
 * their worth, less what the buyer still owes, never more than was paid.
 */
const goodsOwedSql = () => sql`(${lowerSql(paid(), lowerSql(sql`goods.worth`, sql`goods.worth + ${paid()} + goods.forgiven - ${total()}`))} - goods.kept)`;

/**
 * What was paid and not let off, less what the order costs, never more than
 * the store holds beside what it owes for goods. `goodsOwed` is that debt
 * before a bank's share: what the bank took settles it first.
 */
const beyondSql = (forgiven: SQL, goodsOwed: SQL) => sql`(SELECT ${lowerSql(
  sql`${paid()} + ${forgiven} - ${total()} - CASE WHEN due_back.goods <= 0 THEN ${disputed()} WHEN due_back.goods < ${disputed()} THEN ${disputed()} - due_back.goods ELSE 0 END`,
  sql`${paid()} - CASE WHEN due_back.goods < ${disputed()} THEN ${disputed()} ELSE due_back.goods END`,
)} FROM (SELECT ${goodsOwed} AS goods) AS due_back)`;
const beyondBesideGoodsSql = () => beyondSql(sql`goods.forgiven`, goodsOwedSql());
const beyondAloneSql = () => beyondSql(forgivenMinorSql(), sql.raw("0"));

/**
 * What is owed at most counts as settled: less than the smallest step of cash
 * once money of the order went back by hand, for nobody hands 33 paisa over.
 * A provider sends the exact sum, so nothing is left there.
 */
export function settledRestSql(): SQL<number> {
  return sql<number>`(CASE WHEN EXISTS (SELECT 1 FROM ${orderPayments} AS by_hand WHERE by_hand.order_id = ${qualifiedColumn(orders.id)}
      AND by_hand.payment_type = 'refund' AND by_hand.status = ${PaymentRecordStatus.REFUNDED}
      AND (by_hand.payment_method IN (${sql.raw(HAND_SETTLED_PAYMENT_METHODS.map((method) => `'${method}'`).join(", "))}) OR EXISTS (SELECT 1 FROM ${refundAttempts}
        WHERE ${qualifiedColumn(refundAttempts.refundPaymentId)} = by_hand.id AND ${qualifiedColumn(refundAttempts.providerStatus)} = 'manual_confirmed')))
    THEN ${cashStep()} - 1 ELSE 0 END)`.mapWith(Number);
}
const cashStep = () => sql`${sql.raw(cashIncrementSql(`"orders"."currency_code"`))}`;

/** The amount, or nothing when it is no more than what counts as settled, read once. */
const owedSql = (amount: SQL) => sql`(SELECT CASE WHEN one.a > 0 AND one.a > ${settledRestSql()} THEN one.a ELSE 0 END FROM (SELECT ${amount} AS a) AS one)`;

/** The amount, or nothing when it is below zero, read once. */
const orZero = (amount: SQL) => sql`(SELECT CASE WHEN one.a > 0 THEN one.a ELSE 0 END FROM (SELECT ${amount} AS a) AS one)`;

/**
 * What the order owes for returned goods now, minor units, never more than
 * the store still has of it. Correlated to the outer select's `orders` row.
 */
export function returnOwedMinorSql(): SQL<number> {
  return sql<number>`(CASE WHEN ${cameBackSql()} THEN ${fromGoodsSql(owedSql(sql`${goodsOwedSql()} - ${disputed()}`))} ELSE 0 END)`.mapWith(Number);
}

/**
 * What the store was paid beyond what the order costs, minor units, beside
 * what it owes for returned goods: a delivery charge that came down after the
 * order was paid, cash above the balance, a payment that came twice. None for
 * a cancelled order, which gives back all it holds. Correlated to the outer
 * select's `orders` row.
 */
export function beyondTotalMinorSql(): SQL<number> {
  return sql<number>`(CASE WHEN ${qualifiedColumn(orders.status)} = 'cancelled' THEN 0
    WHEN ${cameBackSql()} THEN ${fromGoodsSql(owedSql(beyondBesideGoodsSql()))} ELSE ${owedSql(beyondAloneSql())} END)`.mapWith(Number);
}

/**
 * Whether either is owed (above `settledRestSql`), the goods read once and compared flat: the
 * list's statement is near D1's expression depth. Correlated to the outer
 * select's `orders` row.
 */
export function owesMoneyBackSql(): SQL<number> {
  const cancelled = sql`${qualifiedColumn(orders.status)} = 'cancelled'`;
  return sql<number>`(CASE WHEN ${cameBackSql()} THEN ${fromGoodsSql(sql`CASE WHEN ${goodsOwedSql()} > ${disputed()} + ${settledRestSql()} THEN 1
      WHEN ${cancelled} THEN 0 WHEN ${beyondBesideGoodsSql()} > ${settledRestSql()} THEN 1 ELSE 0 END`)}
    WHEN ${cancelled} THEN 0 WHEN ${beyondAloneSql()} > ${settledRestSql()} THEN 1 ELSE 0 END)`.mapWith(Number);
}

/**
 * The order's row once goods came back while the buyer still owed: it owes
 * what `deriveOrderPaymentState` (payments/payment-state.ts) says of the rows
 * now, in the batch that receives them. Payment pages open for the amount
 * before are the caller's to close.
 */
export function owesLessForReturnedGoods(db: Database, orderId: string) {
  const due = sql`(${total()} - ${paid()} - ${forgivenMinorSql()} - ${unsettledGoodsMinorSql()})`;
  return db.update(orders).set({
    balanceDueMinor: orZero(due),
    paymentStatus: sql`CASE WHEN ${due} > 0 THEN ${orders.paymentStatus}
      WHEN ${paid()} <= 0 THEN CASE WHEN ${refundedMinorSql()} > 0 THEN 'refunded' ELSE ${orders.paymentStatus} END
      WHEN ${forgivenMinorSql()} > 0 AND ${total()} > ${paid()} THEN 'partially_refunded' ELSE 'paid' END`,
    version: sql`${orders.version} + 1`,
    updatedAt: sql`unixepoch()`,
  }).where(sql`${orders.id} = ${orderId} AND ${orders.balanceDueMinor} > 0`);
}

/**
 * Marks the order's returns and refunds by whether it still owes money, so
 * Money to return reads the marked few (`order_returns_owes_refund_idx`,
 * `order_refunds_owes_rest_idx`) and never every return and refund there was.
 * Goods received, a refund and money kept end with it; triggers mark them
 * again when the store holds more of the order's money
 * (`order_returns_owe_again`, `order_refunds_owe_again`). A mark is only a
 * candidate: readers check what is owed.
 */
export function markMoneyOwedBack(db: Database, orderId: string) {
  const owes = sql`(SELECT ${owesMoneyBackSql()} FROM ${orders} WHERE ${qualifiedColumn(orders.id)} = ${orderId})`;
  return [
    db.update(orderReturns).set({ owesRefund: owes }).where(eq(orderReturns.orderId, orderId)),
    db.update(orderRefunds).set({ owesRest: owes }).where(eq(orderRefunds.orderId, orderId)),
  ] as const;
}
