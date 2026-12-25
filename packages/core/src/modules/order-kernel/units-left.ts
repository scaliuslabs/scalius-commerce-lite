// How many units of an order line may still leave the store, in one place:
// every hand-over (sent, booked, picked up, done, issued), the stock an order
// holds, the packing slip, the actions and the lists read it, and the
// `order_fulfillment_lines_bounds_insert` trigger holds it in the write:
//
//   left = ordered − handed over − kept back
//
// Kept back are the units refunds that did not fail name and that are in the
// store: those that had not left when the refund was made
// (`unsent_quantity`), and those that had and were taken back since; and the
// units a refund's gift-card settlement withheld. A buyer's return leaves
// them as they are: what comes back is owed money, never another unit.
import type { Database } from "@scalius/database/client";
import { orderFulfillmentLines, orderItems, orderRefundLines, orderRefunds, orderReturnLines, orderReturns, orders, orderWithheldUnits } from "@scalius/database/schema";
import { and, eq, sql, type SQL } from "drizzle-orm";
import type { SQLiteColumn } from "drizzle-orm/sqlite-core";
import { qualifiedColumn } from "../../utils/qualified-column";
import { refundedUnitsSql, returnOwedUnitsSql, UNITS_THAT_HAD_LEFT } from "./return-owed";

/** Units of the `order_items` row refunded before they left, and withheld ones: kept back whatever is handed over. */
export function unitsNeverSentSql(): SQL<number> {
  return sql<number>`(${refundedUnitsSql(qualifiedColumn(orderItems.id), qualifiedColumn(orderRefundLines.unsentQuantity))} + COALESCE((
    SELECT CAST(SUM(${qualifiedColumn(orderWithheldUnits.quantity)}) AS BIGINT) FROM ${orderWithheldUnits}
    WHERE ${qualifiedColumn(orderWithheldUnits.orderItemId)} = ${qualifiedColumn(orderItems.id)}
  ), 0))`.mapWith(Number);
}

/** Units of the `order_items` row that had left when they were refunded: kept back once they are in the store again without a return. */
export function unitsRefundedAfterSql(): SQL<number> {
  return refundedUnitsSql(qualifiedColumn(orderItems.id), UNITS_THAT_HAD_LEFT);
}

/**
 * A hand-over whose units came back, or are coming back, on a return: undone,
 * the same units would be back in the store twice. It was carried, whatever
 * its courier says later, and the rest of it comes back on a return too.
 */
export function handOverReturnedSql(fulfillmentId: SQLiteColumn): SQL<boolean> {
  return sql<boolean>`EXISTS (SELECT 1 FROM ${orderFulfillmentLines} INNER JOIN ${orderItems} ON ${qualifiedColumn(orderItems.id)} = ${qualifiedColumn(orderFulfillmentLines.orderItemId)}
    WHERE ${qualifiedColumn(orderFulfillmentLines.fulfillmentId)} = ${qualifiedColumn(fulfillmentId)}
      AND ${qualifiedColumn(orderItems.fulfilledQuantity)} - ${qualifiedColumn(orderFulfillmentLines.quantity)} < COALESCE((
        SELECT SUM(CASE WHEN ${qualifiedColumn(orderReturns.status)} = 'requested' THEN ${qualifiedColumn(orderReturnLines.requestedQuantity)} ELSE ${qualifiedColumn(orderReturnLines.approvedQuantity)} END)
        FROM ${orderReturnLines} INNER JOIN ${orderReturns} ON ${qualifiedColumn(orderReturns.id)} = ${qualifiedColumn(orderReturnLines.returnId)}
        WHERE ${qualifiedColumn(orderReturnLines.orderItemId)} = ${qualifiedColumn(orderItems.id)} AND ${qualifiedColumn(orderReturns.status)} NOT IN ('cancelled', 'rejected')), 0))`;
}

/** Units of the `order_items` row that must not be handed over. Correlated to it. */
export function unitsKeptBackSql(): SQL<number> {
  return sql<number>`(${unitsNeverSentSql()} + (SELECT CASE WHEN again.units > 0 THEN again.units ELSE 0 END
    FROM (SELECT ${unitsRefundedAfterSql()} - ${qualifiedColumn(orderItems.fulfilledQuantity)} AS units) AS again))`.mapWith(Number);
}

/** Units of the `order_items` row that may still leave the store. Correlated to it. */
export function unitsLeftSql(): SQL<number> {
  const unsent = sql`${qualifiedColumn(orderItems.quantity)} - ${qualifiedColumn(orderItems.fulfilledQuantity)}`;
  // A line handed over whole reads no refund.
  return sql<number>`(CASE WHEN ${unsent} <= 0 THEN 0 ELSE (
    SELECT CASE WHEN rest.units > 0 THEN rest.units ELSE 0 END FROM (SELECT ${unsent} - ${unitsKeptBackSql()} AS units) AS rest
  ) END)`.mapWith(Number);
}

/** `unitsLeftSql` over a line already read, for a hand-over about to be taken back. */
export function unitsLeft(line: { quantity: number; handedOver: number; neverSent: number; refundedAfter: number }): number {
  return Math.max(0, line.quantity - line.handedOver - line.neverSent - Math.max(0, line.refundedAfter - line.handedOver));
}

/**
 * How many of the `quantity` units a refund is about to name have not left the
 * store: it is taken to be for units already back that no refund names, then
 * for those not sent, then for those the buyer has. For the refund's own
 * write, before its line is there.
 */
export function refundedBeforeLeavingSql(orderItemId: string, quantity: number): SQL<number> {
  const units = sql`CAST(${quantity} AS INTEGER)`;
  return sql<number>`(SELECT CASE WHEN named.units - named.back <= 0 THEN 0 WHEN named.units - named.back < named.unsent THEN named.units - named.back ELSE named.unsent END
    FROM (SELECT ${units} AS units, ${returnOwedUnitsSql(qualifiedColumn(orderItems.id))} AS back, ${unitsLeftSql()} AS unsent
      FROM ${orderItems} WHERE ${qualifiedColumn(orderItems.id)} = ${orderItemId}) AS named)`;
}

/**
 * Units a refund took for ones the buyer had, and that are in the store after
 * all: from now on they count as never sent, so sending the rest does not let
 * them go again, and they settle nothing the buyer returns later. For the
 * batch that voids a hand-over, after it. Each line takes what the lines before
 * it leave, whatever order the rows are written in.
 */
export function keepRefundedUnitsBackStatement(db: Database, orderId: string) {
  const line = (column: SQLiteColumn) => qualifiedColumn(column);
  const named = sql`(${line(orderRefundLines.quantity)} - ${line(orderRefundLines.unsentQuantity)})`;
  const back = sql`(SELECT ${unitsRefundedAfterSql()} - ${line(orderItems.fulfilledQuantity)} FROM ${orderItems}
      WHERE ${line(orderItems.id)} = ${line(orderRefundLines.orderItemId)})
    - COALESCE((SELECT CAST(SUM(earlier.quantity - earlier.unsent_quantity) AS BIGINT) FROM ${orderRefundLines} AS earlier
      INNER JOIN ${orderRefunds} AS its_refund ON its_refund.id = earlier.refund_id AND its_refund.status <> 'failed'
      WHERE earlier.order_item_id = ${line(orderRefundLines.orderItemId)} AND earlier.id < ${line(orderRefundLines.id)}), 0)`;
  return db.update(orderRefundLines).set({
    unsentQuantity: sql`${line(orderRefundLines.unsentQuantity)} + CASE WHEN ${back} < ${named} THEN ${back} ELSE ${named} END`,
  }).where(and(
    eq(orderRefundLines.orderId, orderId),
    sql`${named} > 0 AND ${back} > 0`,
    sql`EXISTS (SELECT 1 FROM ${orderRefunds} AS of_line WHERE of_line.id = ${line(orderRefundLines.refundId)} AND of_line.status <> 'failed')`,
  ));
}

/**
 * `orders.fulfillment_status`, the one definition every writer uses: a
 * projection of the committed ledger and refunds (nothing left to hand over →
 * complete, or refunded when nothing ever left; nothing handed over →
 * pending; otherwise partial), never a transition. A writer evaluates it after its own ledger or refund rows, in
 * the same batch, and one that reports it reads it back from its own update
 * (`returning`).
 */
export function orderFulfilmentStatusSql(orderId: string): SQL<string> {
  const handedOver = sql`coalesce(sum(${qualifiedColumn(orderItems.fulfilledQuantity)}), 0)`;
  return sql<string>`(SELECT CASE
    WHEN count(*) = 0 THEN 'pending'
    WHEN coalesce(sum(${unitsLeftSql()}), 0) <= 0 THEN CASE WHEN ${handedOver} > 0 THEN 'complete' ELSE 'refunded' END
    WHEN ${handedOver} <= 0 THEN 'pending'
    ELSE 'partial' END
    FROM ${orderItems} WHERE ${qualifiedColumn(orderItems.orderId)} = ${orderId})`;
}

/**
 * The status a confirmed order reaches when its last unsent units are refunded
 * instead of handed over: `shipped` once parcels took all it still ships,
 * `delivered` once everything was picked up or done on an order that ships
 * nothing; null while something is left, or nothing left at all.
 */
export function statusWithNothingLeftSql(orderId: string): SQL<"shipped" | "delivered" | null> {
  const type = qualifiedColumn(orderItems.fulfillmentType);
  const units = (amount: SQL, types: SQL) => sql`coalesce(sum(CASE WHEN ${type} IN (${types}) THEN ${amount} ELSE 0 END), 0)`;
  const handedOver = qualifiedColumn(orderItems.fulfilledQuantity);
  const ship = sql`'ship'`;
  const counter = sql`'pickup', 'service'`;
  return sql<"shipped" | "delivered" | null>`(SELECT CASE
    WHEN ${units(unitsLeftSql(), ship)} > 0 THEN NULL
    WHEN ${units(handedOver, ship)} > 0 THEN 'shipped'
    WHEN ${units(qualifiedColumn(orderItems.quantity), ship)} > 0 OR ${units(unitsLeftSql(), counter)} > 0 THEN NULL
    WHEN ${units(handedOver, counter)} > 0 THEN 'delivered' END
    FROM ${orderItems} WHERE ${qualifiedColumn(orderItems.orderId)} = ${orderId})`;
}

/**
 * The fulfilment status of an order whose refund ended without its money going
 * back: the units it named are left to send again. Writes nothing when the
 * status already says so.
 */
export function fulfilmentStatusAgain(db: Database, orderId: string) {
  return db.update(orders).set({
    fulfillmentStatus: orderFulfilmentStatusSql(orderId),
    version: sql`${orders.version} + 1`,
    updatedAt: sql`unixepoch()`,
  }).where(and(eq(orders.id, orderId), sql`${orders.fulfillmentStatus} <> ${orderFulfilmentStatusSql(orderId)}`));
}
