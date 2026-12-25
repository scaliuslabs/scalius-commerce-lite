// What a store has to give back, in one place: the order list, Money to
// return, the order page, "Keep the rest", the return's message and the
// refund the dashboard suggests all read it. Two sums per order:
//
//   goods  = the value of every unit that came back − the refunds that settled it
//   beyond = what was paid and never let off − what the order costs
//
// Every refund keeps how much of it is money the order did not cost or owes
// again (`not_forgiven_minor`, payments/payment-state.ts `notForgivenOf`), so
// one taka never counts in both sums. The rest of a refund settles returned
// goods, but for a gift: all of a goodwill refund, and the part of one that
// names units still with the buyer; and the delivery given back with items.
// What a bank took back and what staff kept settle goods first.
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

/** The units a refund's line names that had left the store when it was made: only they can be units that came back. */
export const UNITS_THAT_HAD_LEFT = sql`${qualifiedColumn(orderRefundLines.quantity)} - ${qualifiedColumn(orderRefundLines.unsentQuantity)}`;

/** Units of an order line (`itemId`) that refunds which did not fail already name. */
export function refundedUnitsSql(itemId: SQL, units: SQL = qualifiedColumn(orderRefundLines.quantity)): SQL<number> {
  return sql<number>`COALESCE((
    SELECT CAST(SUM(${units}) AS BIGINT) FROM ${orderRefundLines}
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

/** Units of an order line that came back and no refund names yet (one made before a unit left is not for one that came back): what a refund of the owed money suggests. */
export function returnOwedUnitsSql(itemId: SQL): SQL<number> {
  return sql<number>`(SELECT CASE WHEN back.units > 0 THEN back.units ELSE 0 END
    FROM (SELECT ${receivedUnitsSql(itemId)} - ${refundedUnitsSql(itemId, UNITS_THAT_HAD_LEFT)} AS units) AS back)`.mapWith(Number);
}

/** A sum over the order's completed refunds of its own money, never of money set aside. Correlated to the outer select's `orders` row. */
const overRefundsSql = (amount: SQL) => sql<number>`COALESCE((
    SELECT SUM(${amount}) FROM ${orderPayments}
    WHERE ${qualifiedColumn(orderPayments.orderId)} = ${qualifiedColumn(orders.id)} AND ${qualifiedColumn(orderPayments.paymentType)} = 'refund'
      AND ${qualifiedColumn(orderPayments.status)} = ${PaymentRecordStatus.REFUNDED} AND NOT ${setAsideRowSql()}
  ), 0)`.mapWith(Number);

/** The order's own money refunded so far, minor units. */
export const refundedMinorSql = (): SQL<number> => overRefundsSql(qualifiedColumn(orderPayments.amountMinor));

/** Of it, what let the buyer off. */
const forgivenMinorSql = () => overRefundsSql(sql`${qualifiedColumn(orderPayments.amountMinor)} - ${qualifiedColumn(orderPayments.notForgivenMinor)}`);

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

/**
 * `answer` over what the goods that came back are owed (`goods.owed`, before
 * a bank's share, below zero when more than settled) and what refunds let the
 * buyer off (`goods.forgiven`). That settles goods, but for gifts (all of a
 * goodwill refund; of one that names units still with the buyer, what it gave
 * beyond its units that came back) and the delivery given back beside items,
 * as far as the order charged any. Units come back for the earliest refund
 * that names them, never for one made before they left. The sums are one aggregate row, which SQLite reads once
 * instead of copying into each use: D1 bounds the tables of a statement.
 */
const fromGoodsSql = (answer: SQL): SQL => {
  const beyond = sql`CASE WHEN refund.back < refund.given THEN refund.given - refund.back ELSE 0 END`;
  const named = sql`SELECT ${qualifiedColumn(orderRefunds.id)} AS refund_id, ${qualifiedColumn(orderRefunds.goodwill)} AS goodwill,
      COALESCE((
        SELECT SUM(paid_back.amount_minor - paid_back.not_forgiven_minor) FROM ${refundAttempts}
        INNER JOIN ${orderPayments} AS paid_back ON paid_back.id = ${qualifiedColumn(refundAttempts.refundPaymentId)} AND paid_back.status = 'refunded'
        INNER JOIN ${orderPayments} AS paid ON paid.id = ${qualifiedColumn(refundAttempts.sourcePaymentId)} AND NOT ${setAsideMarkSql(sql`paid.metadata`)}
        WHERE ${qualifiedColumn(refundAttempts.refundGroupId)} = ${qualifiedColumn(orderRefunds.id)}
      ), 0) AS given,
      COALESCE(${qualifiedColumn(orderRefundLines.quantity)}, 0) AS units, COALESCE(${UNITS_THAT_HAD_LEFT}, 0) AS had_left, ${lineNetSql()} AS net, ${qualifiedColumn(orderItems.quantity)} AS quantity,
      COALESCE((
        SELECT CAST(SUM(earlier_line.quantity - earlier_line.unsent_quantity) AS BIGINT) FROM ${orderRefundLines} AS earlier_line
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
  const shipping = qualifiedColumn(orders.shippingAmountMinor);
  const paid = qualifiedColumn(orders.paidAmountMinor);
  const unsettled = sql`(sums.returned - sums.forgiven + sums.gifts + CASE WHEN sums.delivery < ${shipping} THEN sums.delivery ELSE ${shipping} END)`;
  return sql`(SELECT ${answer} FROM (SELECT CASE WHEN ${unsettled} < ${paid} THEN ${unsettled} ELSE ${paid} END - sums.kept AS owed, sums.forgiven AS forgiven
    FROM (SELECT ${returnedValueSql()} AS returned, ${forgivenMinorSql()} AS forgiven, ${keptMinorSql()} AS kept,
      COALESCE(SUM(CASE WHEN refund.goodwill = 1 THEN refund.given WHEN refund.kept_by_buyer > 0 THEN ${beyond} ELSE 0 END), 0) AS gifts,
      COALESCE(SUM(CASE WHEN refund.goodwill = 0 AND refund.units > 0 AND refund.kept_by_buyer = 0 THEN ${beyond} ELSE 0 END), 0) AS delivery
    FROM (
      SELECT MIN(split.goodwill) AS goodwill, MIN(split.given) AS given, SUM(split.units) AS units, SUM(split.units - split.back) AS kept_by_buyer,
        SUM(CASE WHEN split.back > 0 THEN ${sql.raw(refundLineValueSql({ net: "split.net", quantity: "split.quantity", refunded: "split.named_before", units: "split.back" }))} ELSE 0 END) AS back
      FROM (
        SELECT named.*, CASE WHEN named.received <= named.named_before THEN 0
          WHEN named.received - named.named_before < named.had_left THEN named.received - named.named_before ELSE named.had_left END AS back
        FROM (${named}) AS named
      ) AS split
      GROUP BY split.refund_id
    ) AS refund) AS sums) AS goods)`;
};

const disputed = () => qualifiedColumn(orders.disputedMinor);

/**
 * What was paid and not let off, less what the order costs, never more than
 * the store holds beside what it owes for goods. `goodsOwed` is that debt
 * before a bank's share: what the bank took settles it first.
 */
const beyondSql = (forgiven: SQL, goodsOwed: SQL) => sql`(SELECT CASE WHEN beyond.minor < beyond.room THEN beyond.minor ELSE beyond.room END FROM (SELECT
  ${qualifiedColumn(orders.paidAmountMinor)} + ${forgiven} - ${qualifiedColumn(orders.totalAmountMinor)}
    - CASE WHEN ${goodsOwed} <= 0 THEN ${disputed()} WHEN ${goodsOwed} < ${disputed()} THEN ${disputed()} - ${goodsOwed} ELSE 0 END AS minor,
  ${qualifiedColumn(orders.paidAmountMinor)} - CASE WHEN ${goodsOwed} < ${disputed()} THEN ${disputed()} ELSE ${goodsOwed} END AS room) AS beyond)`;
const beyondBesideGoodsSql = () => beyondSql(sql`goods.forgiven`, sql`goods.owed`);
const beyondAloneSql = () => beyondSql(forgivenMinorSql(), sql.raw("0"));

const orZero = (amount: SQL) => sql`CASE WHEN ${amount} > 0 THEN ${amount} ELSE 0 END`;

/**
 * What the order owes for returned goods now, minor units, never more than
 * the store still has of it. Correlated to the outer select's `orders` row.
 */
export function returnOwedMinorSql(): SQL<number> {
  return sql<number>`(CASE WHEN ${cameBackSql()} THEN ${fromGoodsSql(orZero(sql`(goods.owed - ${disputed()})`))} ELSE 0 END)`.mapWith(Number);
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
    WHEN ${cameBackSql()} THEN ${fromGoodsSql(orZero(beyondBesideGoodsSql()))} ELSE ${orZero(beyondAloneSql())} END)`.mapWith(Number);
}

/**
 * Whether either is above zero, the goods read once and compared flat: the
 * list's statement is near D1's expression depth. Correlated to the outer
 * select's `orders` row.
 */
export function owesMoneyBackSql(): SQL<number> {
  const cancelled = sql`${qualifiedColumn(orders.status)} = 'cancelled'`;
  return sql<number>`(CASE WHEN ${cameBackSql()} THEN ${fromGoodsSql(sql`CASE WHEN goods.owed > ${disputed()} THEN 1
      WHEN ${cancelled} THEN 0 WHEN ${beyondBesideGoodsSql()} > 0 THEN 1 ELSE 0 END`)}
    WHEN ${cancelled} THEN 0 WHEN ${beyondAloneSql()} > 0 THEN 1 ELSE 0 END)`.mapWith(Number);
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
