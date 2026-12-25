import { orderItems } from "@scalius/database/schema";
import { sql, type SQL } from "drizzle-orm";

/**
 * No unit of the order left the store's hands (with a courier, over the
 * counter, delivered online or done as a service). An order something left
 * is never cancelled and its stock never goes back on sale: what left comes
 * back as a return, or its hand-over is voided, first.
 */
export function nothingHandedOverCondition(orderId: string): SQL {
    return sql`NOT EXISTS (
        SELECT 1 FROM ${orderItems}
        WHERE ${orderItems.orderId} = ${orderId}
          AND ${orderItems.fulfilledQuantity} > 0
    )`;
}
