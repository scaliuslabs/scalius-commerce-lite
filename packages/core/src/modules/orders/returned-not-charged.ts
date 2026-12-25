import { eq } from "drizzle-orm";
import { orders } from "@scalius/database/schema";
import type { Database } from "@scalius/database/client";
import { unsettledGoodsMinorSql } from "../order-kernel";

/**
 * What an order never charges its buyer: items that came back before they
 * were paid for, minor units. It is the part of the total that was neither
 * refunded, nor paid, nor is due; read only when there is one.
 */
export async function returnedNotChargedMinor(db: Database, orderId: string, order: { totalMinor: number; refundedMinor: number; paidMinor: number; dueMinor: number }): Promise<number> {
    const uncharged = order.totalMinor - order.refundedMinor - order.paidMinor - order.dueMinor;
    if (uncharged <= 0) return 0;
    const goods = await db.select({ minor: unsettledGoodsMinorSql() }).from(orders).where(eq(orders.id, orderId)).get();
    return Math.min(uncharged, goods?.minor ?? 0);
}
