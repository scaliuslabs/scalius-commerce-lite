// How much each order on Money to return holds that is the buyer's: one number per row of that list.
import { orderPayments, orders, OrderStatus, PaymentRecordStatus } from "@scalius/database/schema";
import { sql, type SQL } from "drizzle-orm";
import type { Database } from "@scalius/database/client";
import { inJsonArray } from "../../../utils/in-json-array";
import { qualifiedColumn } from "../../../utils/qualified-column";
import { beyondTotalMinorSql, returnOwedMinorSql, setAsideMarkSql } from "../../order-kernel";
import { lateMoneyLeftSql, lateRefundMarkedSql, setAsideHeldSql } from "../../payments";
import { failedRefundOwedSql } from "./refund-kept";

/**
 * Minor units per order, by the reasons `moneyToReturnCondition` lists one
 * for. A cancelled order gives back all it holds. Any other owes for its
 * returned goods and what it was paid beyond its total; a refund of that
 * which failed, and a late payment counted on the order, are the same money
 * and never added to it. Money set aside, and a hold the order could not
 * take, come on top.
 */
export async function readMoneyToReturn(db: Database, orderIds: string[]): Promise<Map<string, number>> {
    if (orderIds.length === 0) return new Map();
    const id = qualifiedColumn(orders.id);
    // On top of what the order counts as paid: set aside, or only held at the provider.
    const onTop = sql`(${setAsideMarkSql(sql`late.metadata`)} OR late.status = ${PaymentRecordStatus.AUTHORIZED})`;
    const late = (which: SQL) => sql<number>`(SELECT coalesce(sum(${lateMoneyLeftSql()}), 0) FROM ${orderPayments} AS late
        WHERE late.order_id = ${id} AND ${lateRefundMarkedSql(sql`late.metadata`)} AND ${which})`.mapWith(Number);
    const [owed, came] = await db.batch([
        db.select({
            id: orders.id,
            status: orders.status,
            paid: orders.paidAmountMinor,
            disputed: orders.disputedMinor,
            goods: returnOwedMinorSql(),
            beyond: beyondTotalMinorSql(),
        }).from(orders).where(inJsonArray(orders.id, orderIds)),
        db.select({
            id: orders.id,
            failed: failedRefundOwedSql(id),
            setAside: setAsideHeldSql(id),
            lateCounted: late(sql`NOT ${onTop}`),
            lateAside: late(onTop),
        }).from(orders).where(inJsonArray(orders.id, orderIds)),
    ]);
    const rest = new Map(came.map((row) => [row.id, row]));
    return new Map(owed.map((order) => {
        const { failed, setAside, lateCounted, lateAside } = rest.get(order.id)!;
        const held = Math.max(0, order.paid - order.disputed);
        const minor = order.status === OrderStatus.CANCELLED
            ? held
            : Math.max(order.goods + order.beyond, Math.min(failed, held + Math.max(0, setAside)), Math.min(lateCounted, held));
        return [order.id, minor + lateAside];
    }));
}
