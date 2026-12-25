// What a store owes for returned goods, in one place: the order list, the
// order page, "Keep the rest" and the refund the dashboard suggests all read
// it. A refund belongs to the lines it names: naming a unit settles it,
// whatever the amount (a restocking fee is the merchant's call), and a refund
// that names none is goodwill, so it takes nothing off what a returned item
// is worth.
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
} from "@scalius/database/schema";
import { refundLineValueSql } from "@scalius/shared/refund-line-value";
import type { Database } from "@scalius/database/client";
import { qualifiedColumn } from "../../utils/qualified-column";

/** `metadata.source` of a refund made at the provider, outside Scalius: it names no lines and has no record. */
export const EXTERNAL_REFUND_SOURCE = "external_refund_webhook";

/** Units of an order line (`itemId`) that refunds which did not fail already name. */
export function refundedUnitsSql(itemId: SQL): SQL<number> {
  return sql<number>`COALESCE((
    SELECT CAST(SUM(${qualifiedColumn(orderRefundLines.quantity)}) AS BIGINT) FROM ${orderRefundLines}
    INNER JOIN ${orderRefunds} ON ${qualifiedColumn(orderRefunds.id)} = ${qualifiedColumn(orderRefundLines.refundId)}
    WHERE ${qualifiedColumn(orderRefundLines.orderItemId)} = ${itemId} AND ${qualifiedColumn(orderRefunds.status)} <> 'failed'
  ), 0)`.mapWith(Number);
}

/** Units of an order line that came back and no refund names yet. */
export function returnOwedUnitsSql(itemId: SQL): SQL<number> {
  const received = sql`COALESCE((
    SELECT CAST(SUM(${qualifiedColumn(orderReturnLines.receivedQuantity)}) AS BIGINT) FROM ${orderReturnLines}
    INNER JOIN ${orderReturns} ON ${qualifiedColumn(orderReturns.id)} = ${qualifiedColumn(orderReturnLines.returnId)}
    WHERE ${qualifiedColumn(orderReturnLines.orderItemId)} = ${itemId}
      AND ${qualifiedColumn(orderReturns.status)} NOT IN ('cancelled', 'rejected')
  ), 0)`;
  return sql<number>`(SELECT CASE WHEN back.units > 0 THEN back.units ELSE 0 END
    FROM (SELECT ${received} - ${refundedUnitsSql(itemId)} AS units) AS back)`.mapWith(Number);
}

/**
 * The value of an order's returned units no refund names, minor units. It
 * starts at the order's return lines (an index probe that finds none on most
 * orders). Correlated to the outer select's `orders` row.
 */
export function returnOwedValueSql(): SQL<number> {
  // The tax mode is the outer row's: another `orders` in here would capture its id.
  const net = sql`${qualifiedColumn(orderItems.lineSubtotalMinor)} - ${qualifiedColumn(orderItems.discountAmountMinor)}
    + CASE WHEN ${qualifiedColumn(orders.pricesIncludeTax)} = 1 THEN 0 ELSE ${qualifiedColumn(orderItems.taxAmountMinor)} END`;
  return sql<number>`COALESCE((
    SELECT SUM(${sql.raw(refundLineValueSql({ net: "line.net", quantity: "line.quantity", refunded: "line.refunded", units: "line.owed" }))})
    FROM (
      SELECT ${net} AS net, ${qualifiedColumn(orderItems.quantity)} AS quantity,
        ${refundedUnitsSql(qualifiedColumn(orderItems.id))} AS refunded,
        ${returnOwedUnitsSql(qualifiedColumn(orderItems.id))} AS owed
      FROM ${orderItems}
      WHERE ${qualifiedColumn(orderItems.quantity)} > 0 AND ${qualifiedColumn(orderItems.id)} IN (
        SELECT came_back.order_item_id FROM ${orderReturnLines} AS came_back
        WHERE came_back.order_id = ${qualifiedColumn(orders.id)} AND came_back.received_quantity > 0
      )
    ) AS line
  ), 0)`.mapWith(Number);
}

/**
 * Money that settles returned goods without naming them: what staff chose to
 * keep of it (`refund_kept` entries: `returnedMinor`, never the part a failed
 * goodwill refund left; an entry without it was all for returned goods), and refunds made at the provider outside
 * Scalius (nobody can say what those were for, and a false debt invites
 * paying the buyer twice). Correlated to the outer select's `orders` row.
 */
export function returnSettledSql(): SQL<number> {
  return sql<number>`(COALESCE((
    SELECT SUM(CAST(COALESCE(json_extract(${qualifiedColumn(orderEvents.data)}, '$.returnedMinor'), json_extract(${qualifiedColumn(orderEvents.data)}, '$.amountMinor')) AS INTEGER)) FROM ${orderEvents}
    WHERE ${qualifiedColumn(orderEvents.orderId)} = ${qualifiedColumn(orders.id)} AND ${qualifiedColumn(orderEvents.kind)} = 'refund_kept'
  ), 0) + COALESCE((
    SELECT SUM(${qualifiedColumn(orderPayments.amountMinor)}) FROM ${orderPayments}
    WHERE ${qualifiedColumn(orderPayments.orderId)} = ${qualifiedColumn(orders.id)} AND ${qualifiedColumn(orderPayments.paymentType)} = 'refund'
      AND ${qualifiedColumn(orderPayments.status)} = ${PaymentRecordStatus.REFUNDED}
      AND json_extract(${qualifiedColumn(orderPayments.metadata)}, '$.source') = ${EXTERNAL_REFUND_SOURCE}
  ), 0))`.mapWith(Number);
}

/** Money refunded so far, minor units. Correlated to the outer select's `orders` row. */
export function refundedMinorSql(): SQL<number> {
  return sql<number>`COALESCE((
    SELECT SUM(${qualifiedColumn(orderPayments.amountMinor)}) FROM ${orderPayments}
    WHERE ${qualifiedColumn(orderPayments.orderId)} = ${qualifiedColumn(orders.id)} AND ${qualifiedColumn(orderPayments.paymentType)} = 'refund'
      AND ${qualifiedColumn(orderPayments.status)} = ${PaymentRecordStatus.REFUNDED}
  ), 0)`.mapWith(Number);
}

/**
 * What is owed for returned goods now: their value less what settled it, never
 * more than the store still has. Money a bank took back in a dispute is with
 * the buyer already.
 */
export function returnOwedMinor(order: { returnOwedValueMinor: number; returnSettledMinor: number; paidAmountMinor: number; disputedMinor: number }): number {
  const unsettled = (Number(order.returnOwedValueMinor) || 0) - (Number(order.returnSettledMinor) || 0);
  return Math.max(0, Math.min(unsettled, order.paidAmountMinor) - (Number(order.disputedMinor) || 0));
}

/** The returned lines an order owes for, with exactly what is owed; no lines when nothing is. */
export async function owedReturnRefund(
  db: Database,
  orderId: string,
): Promise<{ amountMinor: number; lines: Array<{ orderItemId: string; quantity: number }> }> {
  const [orderRows, items] = await db.batch([
    db.select({
      returnOwedValueMinor: returnOwedValueSql(),
      returnSettledMinor: returnSettledSql(),
      paidAmountMinor: orders.paidAmountMinor,
      disputedMinor: orders.disputedMinor,
    }).from(orders).where(eq(orders.id, orderId)),
    db.select({ orderItemId: orderItems.id, quantity: returnOwedUnitsSql(qualifiedColumn(orderItems.id)) })
      .from(orderItems).where(eq(orderItems.orderId, orderId)),
  ]);
  const amountMinor = orderRows[0] ? returnOwedMinor(orderRows[0]) : 0;
  return { amountMinor, lines: amountMinor > 0 ? items.filter((line) => line.quantity > 0) : [] };
}
