// How many units of an order line may still leave the store, in one place:
// every hand-over (sent, booked, picked up, done, issued), the stock an order
// holds, the packing slip, the actions and the lists read it, and the
// `order_fulfillment_lines_bounds_insert` trigger holds it in the write:
//
//   left = ordered − handed over − kept back
//
// Kept back are the units refunds took off the order (one that gave less than
// they cost the buyer only lowers their price, until all the order's money is
// back), less those that were for goods that came back; and the units a refund's gift-card settlement
// withheld. A buyer's return leaves the rest as it is: what comes back is
// owed money (./return-owed), never another unit. Together the units left and
// the units owed are exactly those the buyer paid for and has not got.
import type { Database } from "@scalius/database/client";
import { orderFulfillmentLines, orderItems, orderRefundLines, orderRefunds, orderReturnLines, orderReturns, orders, orderWithheldUnits } from "@scalius/database/schema";
import { and, eq, or, sql, type SQL } from "drizzle-orm";
import type { SQLiteColumn } from "drizzle-orm/sqlite-core";
import { qualifiedColumn } from "../../utils/qualified-column";
import { receivedUnitsSql, refundedForBackSql, refundedUnitsSql } from "./return-owed";

/**
 * A hand-over with an item of which units came back, or are coming back, on a
 * return: undone, they could be back in the store twice. No record says which
 * parcel a returned unit was in, so none that holds the item is undone,
 * whatever its courier says later; its units come back on a return too.
 */
export function handOverReturnedSql(fulfillmentId: SQLiteColumn): SQL<boolean> {
  return sql<boolean>`EXISTS (SELECT 1 FROM ${orderFulfillmentLines}
    INNER JOIN ${orderReturnLines} ON ${qualifiedColumn(orderReturnLines.orderItemId)} = ${qualifiedColumn(orderFulfillmentLines.orderItemId)}
    INNER JOIN ${orderReturns} ON ${qualifiedColumn(orderReturns.id)} = ${qualifiedColumn(orderReturnLines.returnId)}
    WHERE ${qualifiedColumn(orderFulfillmentLines.fulfillmentId)} = ${qualifiedColumn(fulfillmentId)} AND ${qualifiedColumn(orderReturns.status)} NOT IN ('cancelled', 'rejected')
      AND CASE WHEN ${qualifiedColumn(orderReturns.status)} = 'requested' THEN ${qualifiedColumn(orderReturnLines.requestedQuantity)} ELSE ${qualifiedColumn(orderReturnLines.approvedQuantity)} END > 0)`;
}

/**
 * Units of the `order_items` row that must not be handed over. Correlated to
 * it. `allMoneyBack` reads them as they are once a refund about to be written
 * has given back all that was left of the order's money; so for those below.
 */
export function unitsKeptBackSql(allMoneyBack = false): SQL<number> {
  const id = qualifiedColumn(orderItems.id);
  return sql<number>`(SELECT line.refunded - CASE WHEN line.back < line.for_back THEN line.back ELSE line.for_back END + line.withheld
    FROM (SELECT ${refundedUnitsSql(allMoneyBack)} AS refunded, ${refundedForBackSql(id)} AS for_back, ${receivedUnitsSql(id)} AS back, COALESCE((
      SELECT CAST(SUM(${qualifiedColumn(orderWithheldUnits.quantity)}) AS BIGINT) FROM ${orderWithheldUnits}
      WHERE ${qualifiedColumn(orderWithheldUnits.orderItemId)} = ${id}
    ), 0) AS withheld) AS line)`.mapWith(Number);
}

/** Units of the `order_items` row that may still leave the store. Correlated to it. */
export function unitsLeftSql(allMoneyBack = false): SQL<number> {
  const unsent = sql`${qualifiedColumn(orderItems.quantity)} - ${qualifiedColumn(orderItems.fulfilledQuantity)}`;
  // A line handed over whole reads no refund.
  return sql<number>`(CASE WHEN ${unsent} <= 0 THEN 0 ELSE (
    SELECT CASE WHEN rest.units > 0 THEN rest.units ELSE 0 END FROM (SELECT ${unsent} - ${unitsKeptBackSql(allMoneyBack)} AS units) AS rest
  ) END)`.mapWith(Number);
}

/**
 * The order still has ship units to send: what a courier parcel carries (a
 * pickup, a service or a digital line never ships), as the order's listed
 * `send` action says. `order` is its id, or the outer query's id column.
 */
export function shipUnitsLeftCondition(order: string | SQL): SQL {
  return sql`EXISTS (SELECT 1 FROM ${orderItems} WHERE ${qualifiedColumn(orderItems.orderId)} = ${order}
    AND ${qualifiedColumn(orderItems.fulfillmentType)} = 'ship' AND ${unitsLeftSql()} > 0)`;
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
export function statusWithNothingLeftSql(orderId: string, allMoneyBack = false): SQL<"shipped" | "delivered" | null> {
  const type = qualifiedColumn(orderItems.fulfillmentType);
  const units = (amount: SQL, types: SQL) => sql`coalesce(sum(CASE WHEN ${type} IN (${types}) THEN ${amount} ELSE 0 END), 0)`;
  const handedOver = qualifiedColumn(orderItems.fulfilledQuantity);
  const ship = sql`'ship'`;
  const counter = sql`'pickup', 'service'`;
  return sql<"shipped" | "delivered" | null>`(SELECT CASE
    WHEN ${units(unitsLeftSql(allMoneyBack), ship)} > 0 THEN NULL
    WHEN ${units(handedOver, ship)} > 0 THEN 'shipped'
    WHEN ${units(qualifiedColumn(orderItems.quantity), ship)} > 0 OR ${units(unitsLeftSql(allMoneyBack), counter)} > 0 THEN NULL
    WHEN ${units(handedOver, counter)} > 0 THEN 'delivered' END
    FROM ${orderItems} WHERE ${qualifiedColumn(orderItems.orderId)} = ${orderId})`;
}

/**
 * The order's row once a refund (or a part of one) ended without its money
 * going back: the units it named are left to send again. Writes nothing when
 * the status already says so, unless the refund ended `partial` and names a
 * gift card: what went back of it for the card is no sale's from now on
 * (`salesMoneyBackSql`), so what the order earned changed with no money moving.
 */
export function fulfilmentStatusAgain(db: Database, orderId: string) {
  return db.update(orders).set({
    fulfillmentStatus: orderFulfilmentStatusSql(orderId),
    version: sql`${orders.version} + 1`,
    updatedAt: sql`unixepoch()`,
  }).where(and(eq(orders.id, orderId), or(
    sql`${orders.fulfillmentStatus} <> ${orderFulfilmentStatusSql(orderId)}`,
    sql`EXISTS (SELECT 1 FROM ${orderRefunds} AS ended
      JOIN ${orderRefundLines} AS named ON named.order_id = ended.order_id AND named.refund_id = ended.id
      JOIN ${orderItems} AS card ON card.id = named.order_item_id
      WHERE ended.order_id = ${orderId} AND ended.status = 'partial' AND card.fulfillment_type = 'gift_card')`,
  )));
}
