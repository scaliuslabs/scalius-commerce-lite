// What a store owes for returned goods, in one place: the order list, Money
// to return, the order page, "Keep the rest", the return's message and the
// refund the dashboard suggests all read it. One sum per order:
//
//   owed = the value of every unit that came back − the money that settled it
//
// Money settles whatever it was for: refunds, what a bank took back and what
// staff chose to keep. What a refund gave for something else settles nothing:
// one marked goodwill, the part of one that names units that have not come
// back, and the delivery given back with the items one names. The lines a
// refund names otherwise only say what the documents print.
import { eq, sql, type SQL } from "drizzle-orm";
import {
  orderEvents,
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
import type { Database } from "@scalius/database/client";
import { qualifiedColumn } from "../../utils/qualified-column";
import { setAsideMarkSql, setAsideRowSql } from "./set-aside";

/** Units of an order line (`itemId`) that refunds which did not fail already name. */
export function refundedUnitsSql(itemId: SQL): SQL<number> {
  return sql<number>`COALESCE((
    SELECT CAST(SUM(${qualifiedColumn(orderRefundLines.quantity)}) AS BIGINT) FROM ${orderRefundLines}
    INNER JOIN ${orderRefunds} ON ${qualifiedColumn(orderRefunds.id)} = ${qualifiedColumn(orderRefundLines.refundId)}
    WHERE ${qualifiedColumn(orderRefundLines.orderItemId)} = ${itemId} AND ${qualifiedColumn(orderRefunds.status)} <> 'failed'
  ), 0)`.mapWith(Number);
}

/** Units of an order line that came back. */
function receivedUnitsSql(itemId: SQL): SQL<number> {
  return sql<number>`COALESCE((
    SELECT CAST(SUM(${qualifiedColumn(orderReturnLines.receivedQuantity)}) AS BIGINT) FROM ${orderReturnLines}
    INNER JOIN ${orderReturns} ON ${qualifiedColumn(orderReturns.id)} = ${qualifiedColumn(orderReturnLines.returnId)}
    WHERE ${qualifiedColumn(orderReturnLines.orderItemId)} = ${itemId}
      AND ${qualifiedColumn(orderReturns.status)} NOT IN ('cancelled', 'rejected')
  ), 0)`;
}

/** Units of an order line that came back and no refund names yet: what a refund of the owed money suggests. */
export function returnOwedUnitsSql(itemId: SQL): SQL<number> {
  return sql<number>`(SELECT CASE WHEN back.units > 0 THEN back.units ELSE 0 END
    FROM (SELECT ${receivedUnitsSql(itemId)} - ${refundedUnitsSql(itemId)} AS units) AS back)`.mapWith(Number);
}

/** Units of an order line refunds name that never came back: before the parcel is packed, units it must not carry. */
export function refundedNotReturnedUnitsSql(itemId: SQL): SQL<number> {
  return sql<number>`(SELECT CASE WHEN kept.units > 0 THEN kept.units ELSE 0 END
    FROM (SELECT ${refundedUnitsSql(itemId)} - ${receivedUnitsSql(itemId)} AS units) AS kept)`.mapWith(Number);
}

/** The order's own money refunded so far (never money set aside), minor units. Correlated to the outer select's `orders` row. */
export function refundedMinorSql(): SQL<number> {
  return sql<number>`COALESCE((
    SELECT SUM(${qualifiedColumn(orderPayments.amountMinor)}) FROM ${orderPayments}
    WHERE ${qualifiedColumn(orderPayments.orderId)} = ${qualifiedColumn(orders.id)} AND ${qualifiedColumn(orderPayments.paymentType)} = 'refund'
      AND ${qualifiedColumn(orderPayments.status)} = ${PaymentRecordStatus.REFUNDED} AND NOT ${setAsideRowSql()}
  ), 0)`.mapWith(Number);
}

/** An order line's net price, with its tax when prices exclude it (the outer row's mode: another `orders` in here would capture its id). */
const lineNetSql = () => sql`${qualifiedColumn(orderItems.lineSubtotalMinor)} - ${qualifiedColumn(orderItems.discountAmountMinor)}
  + CASE WHEN ${qualifiedColumn(orders.pricesIncludeTax)} = 1 THEN 0 ELSE ${qualifiedColumn(orderItems.taxAmountMinor)} END`;

/** Whether any unit of the order came back. Correlated to the outer select's `orders` row. */
export function cameBackSql(): SQL<number> {
  return sql<number>`EXISTS (SELECT 1 FROM ${orderReturnLines} AS came_back
    WHERE came_back.order_id = ${qualifiedColumn(orders.id)} AND came_back.received_quantity > 0)`;
}

/** The value of every unit that came back, divided once per line: units sent back one at a time are worth the whole line. */
function returnedValueSql(): SQL {
  return sql`COALESCE((
    SELECT SUM(${sql.raw(refundLineValueSql({ net: "line.net", quantity: "line.quantity", refunded: "0", units: "line.units" }))})
    FROM (
      SELECT ${lineNetSql()} AS net, ${qualifiedColumn(orderItems.quantity)} AS quantity,
        ${receivedUnitsSql(qualifiedColumn(orderItems.id))} AS units
      FROM ${orderItems}
      WHERE ${qualifiedColumn(orderItems.quantity)} > 0 AND ${qualifiedColumn(orderItems.id)} IN (
        SELECT came_back.order_item_id FROM ${orderReturnLines} AS came_back
        WHERE came_back.order_id = ${qualifiedColumn(orders.id)} AND came_back.received_quantity > 0
      )
    ) AS line
  ), 0)`;
}

/**
 * `answer` over the value of the goods that came back (`goods.returned`) and
 * the refunded money that settled goods (`goods.settled`), and what refunds
 * paid for units they name that did not come back, unsent ones included
 * (`goods.with_buyer`, at most those units' value). The sums are one
 * aggregate row, which SQLite reads once instead of copying into each use:
 * D1 bounds the tables of a statement.
 *
 * Refunded money that settled no returned goods: all of a goodwill refund;
 * of a refund that names units still with the buyer, what it gave beyond the
 * value of its units that came back; and what refunds whose units all came
 * back gave beyond their value, which is delivery and what was paid beyond
 * the total, as far as the order had any. Units come back for the earliest
 * refund that names them.
 */
const fromGoodsSql = (answer: SQL): SQL => {
  // What a refund's attempts sent, of those that match.
  const sent = (matches: SQL) => sql`COALESCE((
        SELECT SUM(CASE WHEN ${qualifiedColumn(refundAttempts.status)} = 'refunded' AND ${matches} THEN ${qualifiedColumn(refundAttempts.amountMinor)} ELSE 0 END) FROM ${refundAttempts}
        WHERE ${qualifiedColumn(refundAttempts.refundGroupId)} = ${qualifiedColumn(orderRefunds.id)}
      ), 0)`;
  const named = sql`SELECT ${qualifiedColumn(orderRefunds.id)} AS refund_id, ${qualifiedColumn(orderRefunds.goodwill)} AS goodwill,
      CASE WHEN ${qualifiedColumn(orderRefunds.status)} = 'refunded' THEN ${qualifiedColumn(orderRefunds.amountMinor)} ELSE ${sent(sql`1 = 1`)} END - ${sent(sql`EXISTS (
        SELECT 1 FROM ${orderPayments} AS aside_paid
        WHERE aside_paid.id = ${qualifiedColumn(refundAttempts.sourcePaymentId)} AND ${setAsideMarkSql(sql`aside_paid.metadata`)})`)} AS given,
      COALESCE(${qualifiedColumn(orderRefundLines.quantity)}, 0) AS units, ${lineNetSql()} AS net, ${qualifiedColumn(orderItems.quantity)} AS quantity,
      COALESCE((
        SELECT CAST(SUM(earlier_line.quantity) AS BIGINT) FROM ${orderRefundLines} AS earlier_line
        INNER JOIN ${orderRefunds} AS earlier ON earlier.id = earlier_line.refund_id
        WHERE earlier_line.order_item_id = ${qualifiedColumn(orderRefundLines.orderItemId)} AND earlier.status <> 'failed'
          AND (earlier.created_at < ${qualifiedColumn(orderRefunds.createdAt)}
            OR (earlier.created_at = ${qualifiedColumn(orderRefunds.createdAt)} AND earlier.id < ${qualifiedColumn(orderRefunds.id)}))
      ), 0) AS named_before,
      ${receivedUnitsSql(qualifiedColumn(orderItems.id))} AS received
    FROM ${orderRefunds}
    LEFT JOIN ${orderRefundLines} ON ${qualifiedColumn(orderRefundLines.refundId)} = ${qualifiedColumn(orderRefunds.id)}
    LEFT JOIN ${orderItems} ON ${qualifiedColumn(orderItems.id)} = ${qualifiedColumn(orderRefundLines.orderItemId)}
    WHERE ${qualifiedColumn(orderRefunds.orderId)} = ${qualifiedColumn(orders.id)} AND ${qualifiedColumn(orderRefunds.status)} <> 'failed'`;
  const beyond = sql`CASE WHEN refund.back < refund.given THEN refund.given - refund.back ELSE 0 END`;
  // Beyond the items it names a refund gives back what was paid beyond the total and the delivery, as far as the order had any.
  const notForGoods = sql`${qualifiedColumn(orders.shippingAmountMinor)} + CASE WHEN ${qualifiedColumn(orders.paidAmountMinor)} + sums.refunded > ${qualifiedColumn(orders.totalAmountMinor)}
    THEN ${qualifiedColumn(orders.paidAmountMinor)} + sums.refunded - ${qualifiedColumn(orders.totalAmountMinor)} ELSE 0 END`;
  return sql`(SELECT ${answer} FROM (SELECT sums.returned AS returned, sums.with_buyer AS with_buyer,
      sums.refunded - sums.gifts - CASE WHEN sums.delivery < ${notForGoods} THEN sums.delivery ELSE ${notForGoods} END AS settled
    FROM (SELECT ${returnedValueSql()} AS returned, ${refundedMinorSql()} AS refunded,
      COALESCE(SUM(CASE WHEN refund.goodwill = 1 THEN refund.given WHEN refund.kept_by_buyer > 0 THEN ${beyond} ELSE 0 END), 0) AS gifts,
      COALESCE(SUM(CASE WHEN refund.goodwill = 0 AND refund.units > 0 AND refund.kept_by_buyer = 0 THEN ${beyond} ELSE 0 END), 0) AS delivery,
      COALESCE(SUM(CASE WHEN refund.goodwill = 1 OR refund.given <= refund.back THEN 0 WHEN refund.given < refund.named_value THEN refund.given - refund.back ELSE refund.named_value - refund.back END), 0) AS with_buyer
    FROM (
      SELECT MIN(split.goodwill) AS goodwill, MIN(split.given) AS given, SUM(split.units) AS units, SUM(split.units - split.back) AS kept_by_buyer,
        SUM(CASE WHEN split.back > 0 THEN ${sql.raw(refundLineValueSql({ net: "split.net", quantity: "split.quantity", refunded: "split.named_before", units: "split.back" }))} ELSE 0 END) AS back,
        SUM(CASE WHEN split.units > 0 THEN ${sql.raw(refundLineValueSql({ net: "split.net", quantity: "split.quantity", refunded: "split.named_before", units: "split.units" }))} ELSE 0 END) AS named_value
      FROM (
        SELECT named.*, CASE WHEN named.received <= named.named_before THEN 0
          WHEN named.received - named.named_before < named.units THEN named.received - named.named_before ELSE named.units END AS back
        FROM (${named}) AS named
      ) AS split
      GROUP BY split.refund_id
    ) AS refund) AS sums) AS goods)`;
};

/**
 * What staff kept of the money owed for returned goods (`refund_kept` entries:
 * `returnedMinor`, never the part a failed goodwill refund left; an entry
 * without it was all for returned goods).
 */
function keptMinorSql(): SQL {
  return sql`COALESCE((
    SELECT SUM(CAST(COALESCE(json_extract(${qualifiedColumn(orderEvents.data)}, '$.returnedMinor'), json_extract(${qualifiedColumn(orderEvents.data)}, '$.amountMinor')) AS INTEGER)) FROM ${orderEvents}
    WHERE ${qualifiedColumn(orderEvents.orderId)} = ${qualifiedColumn(orders.id)} AND ${qualifiedColumn(orderEvents.kind)} = 'refund_kept'
  ), 0)`;
}

/** What the goods still owe, below zero when more than settled. */
const goodsOwedSql = () => sql`(CASE WHEN goods.returned - goods.settled < ${qualifiedColumn(orders.paidAmountMinor)} THEN goods.returned - goods.settled ELSE ${qualifiedColumn(orders.paidAmountMinor)} END
  - ${qualifiedColumn(orders.disputedMinor)} - ${keptMinorSql()})`;

/** What the store holds less the total. */
const heldLessTotalSql = () => sql`(${qualifiedColumn(orders.paidAmountMinor)} - ${qualifiedColumn(orders.disputedMinor)} - ${qualifiedColumn(orders.totalAmountMinor)})`;

/** Whether money may have gone back for goods: a unit came back, or a refund names one. */
const goodsPaidBackSql = () => sql`(${cameBackSql()} OR EXISTS (SELECT 1 FROM ${orderRefundLines} AS named_line WHERE named_line.order_id = ${qualifiedColumn(orders.id)}))`;

/** What the store holds less what it may keep: the total less the goods paid back, returned (by a refund or through a bank) or named by a refund. */
const heldLessKeepableSql = () => sql`(${heldLessTotalSql()} + CASE WHEN goods.settled + ${qualifiedColumn(orders.disputedMinor)} < goods.returned THEN goods.settled + ${qualifiedColumn(orders.disputedMinor)} ELSE goods.returned END + goods.with_buyer)`;

const orZero = (amount: () => SQL) => sql`CASE WHEN ${amount()} > 0 THEN ${amount()} ELSE 0 END`;

/**
 * What the order owes for returned goods now, minor units, never more than
 * the store still has of it. Correlated to the outer select's `orders` row.
 */
export function returnOwedMinorSql(): SQL<number> {
  return sql<number>`(CASE WHEN ${cameBackSql()} THEN ${fromGoodsSql(orZero(goodsOwedSql))} ELSE 0 END)`.mapWith(Number);
}

/**
 * What the store holds beyond what it may keep, minor units, beside what it
 * owes for returned goods: a delivery charge that came down after the order
 * was paid. Money given back for anything but goods comes off this first.
 * None for a cancelled order, which gives back all it holds. Correlated to the
 * outer select's `orders` row.
 */
export function beyondTotalMinorSql(): SQL<number> {
  return sql<number>`(CASE WHEN ${qualifiedColumn(orders.status)} = 'cancelled' THEN 0
    WHEN ${goodsPaidBackSql()} THEN ${fromGoodsSql(orZero(heldLessKeepableSql))} ELSE ${orZero(heldLessTotalSql)} END)`.mapWith(Number);
}

/**
 * Whether either is above zero, the goods read once and compared flat: the
 * list's statement is near D1's expression depth. Correlated to the outer
 * select's `orders` row.
 */
export function owesMoneyBackSql(): SQL<number> {
  const paid = qualifiedColumn(orders.paidAmountMinor);
  const total = qualifiedColumn(orders.totalAmountMinor);
  const disputed = qualifiedColumn(orders.disputedMinor);
  const cancelled = sql`${qualifiedColumn(orders.status)} = 'cancelled'`;
  return sql<number>`(CASE WHEN ${goodsPaidBackSql()} THEN ${fromGoodsSql(sql`CASE
      WHEN goods.returned - goods.settled > ${disputed} + ${keptMinorSql()} AND ${paid} > ${disputed} + ${keptMinorSql()} THEN 1
      WHEN ${cancelled} THEN 0
      WHEN goods.settled + goods.with_buyer <= ${total} - ${paid} THEN 0
      WHEN goods.returned + goods.with_buyer <= ${total} + ${disputed} - ${paid} THEN 0
      ELSE 1 END`)}
    WHEN ${cancelled} THEN 0 WHEN ${paid} - ${disputed} > ${total} THEN 1 ELSE 0 END)`.mapWith(Number);
}

/**
 * Marks the order's returns and refunds by whether it still owes money, so
 * Money to return reads the marked few (`order_returns_owes_refund_idx`,
 * `order_refunds_owes_rest_idx`) and never every return and refund there was.
 * Goods received, a refund and money kept end with it. A trigger marks the
 * returns again when the store holds more of the order's money
 * (`order_returns_owe_again`); a refund made beside a dispute stays marked,
 * since the bank may give that money back. A mark is only a candidate:
 * readers check what is owed.
 */
export function markMoneyOwedBack(db: Database, orderId: string) {
  const answer = (owes: SQL) => sql`(SELECT ${owes} FROM ${orders} WHERE ${qualifiedColumn(orders.id)} = ${orderId})`;
  return [
    db.update(orderReturns).set({ owesRefund: answer(owesMoneyBackSql()) }).where(eq(orderReturns.orderId, orderId)),
    db.update(orderRefunds).set({ owesRest: answer(sql`CASE WHEN ${qualifiedColumn(orders.disputedMinor)} > 0 THEN 1 ELSE ${owesMoneyBackSql()} END`) }).where(eq(orderRefunds.orderId, orderId)),
  ] as const;
}
