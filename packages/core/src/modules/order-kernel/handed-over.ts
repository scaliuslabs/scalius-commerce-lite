import { orderItems } from "@scalius/database/schema";
import { sql, type SQL } from "drizzle-orm";
import { qualifiedColumn as q } from "../../utils/qualified-column";
import { receivedUnitsSql } from "./return-owed";

/**
 * No unit of the order ever left the store's hands (with a courier, over the
 * counter, delivered online or done as a service).
 */
export function nothingHandedOverCondition(orderId: string): SQL {
    return sql`NOT EXISTS (
        SELECT 1 FROM ${orderItems}
        WHERE ${orderItems.orderId} = ${orderId}
          AND ${orderItems.fulfilledQuantity} > 0
    )`;
}

/** Units of the `order_items` row that are out: they left, and no return brought them back. Correlated to it. */
export function unitsOutSql(): SQL<number> {
    return sql<number>`(CASE WHEN ${q(orderItems.fulfilledQuantity)} <= 0 THEN 0 ELSE ${q(orderItems.fulfilledQuantity)} - ${receivedUnitsSql(q(orderItems.id))} END)`.mapWith(Number);
}

/**
 * Nothing of the order is out, a parcel on its way back included: until staff
 * have it, its courier may still deliver it. Only such an order is cancelled:
 * what left comes back as a return, or its hand-over is voided, first.
 */
export function nothingOutCondition(orderId: string): SQL {
    return sql`NOT EXISTS (SELECT 1 FROM ${orderItems} WHERE ${q(orderItems.orderId)} = ${orderId} AND ${unitsOutSql()} > 0)`;
}
