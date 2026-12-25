// How much each order on Money to return holds that is the buyer's: one sum for that
// list, the order page, "Keep the rest" and an assistant.
import { orderPayments, orders, OrderStatus, PaymentRecordStatus } from "@scalius/database/schema";
import { sql, type SQL } from "drizzle-orm";
import type { Database } from "@scalius/database/client";
import { inJsonArray } from "../../../utils/in-json-array";
import { qualifiedColumn } from "../../../utils/qualified-column";
import { beyondTotalMinorSql, returnOwedMinorSql, setAsideMarkSql } from "../../order-kernel";
import { lateMoneyLeftSql, lateRefundMarkedSql, setAsideHeldSql } from "../../payments";
import { triedRefundSql } from "./refund-kept";

/** What an order has to give back, minor units, and what of it is for what. */
export interface MoneyToReturn {
    minor: number;
    /** Owed for returned goods. */
    goodsMinor: number;
    /** Paid beyond the total. */
    beyondMinor: number;
    /** On top of those: a refund staff decided on that did not go back. */
    triedMinor: number;
}

/**
 * An order owes for its returned goods and what it was paid beyond its total.
 * A refund of that which failed is the same money, and is why it is still
 * open; only what the refund was for besides comes on top: a goodwill gesture,
 * or money the order itself does not owe. A late payment counted on the order
 * is the same money too. A cancelled order gives back all it holds. Money set
 * aside, and a hold the order could not take, come on top.
 */
export async function readMoneyToReturn(db: Database, orderIds: string[]): Promise<Map<string, MoneyToReturn>> {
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
            goodsMinor: returnOwedMinorSql(),
            beyondMinor: beyondTotalMinorSql(),
        }).from(orders).where(inJsonArray(orders.id, orderIds)),
        db.select({
            id: orders.id,
            gesture: triedRefundSql(id, true),
            tried: triedRefundSql(id, false),
            setAside: setAsideHeldSql(id),
            lateCounted: late(sql`NOT ${onTop}`),
            lateAside: late(onTop),
        }).from(orders).where(inJsonArray(orders.id, orderIds)),
    ]);
    const rest = new Map(came.map((row) => [row.id, row]));
    return new Map(owed.map(({ id: orderId, status, paid, disputed, goodsMinor, beyondMinor }) => {
        const { gesture, tried, setAside, lateCounted, lateAside } = rest.get(orderId)!;
        const held = Math.max(0, paid - disputed);
        const ownMinor = goodsMinor + beyondMinor;
        // What was paid beyond the total also goes back as a gesture, for no item.
        const besideMinor = Math.max(0, gesture - beyondMinor) + Math.max(0, tried - ownMinor);
        const triedMinor = Math.max(0, Math.min(besideMinor, held + Math.max(0, setAside) - ownMinor));
        const minor = status === OrderStatus.CANCELLED ? held : Math.max(ownMinor + triedMinor, Math.min(lateCounted, held));
        return [orderId, { minor: minor + lateAside, goodsMinor, beyondMinor, triedMinor }];
    }));
}
