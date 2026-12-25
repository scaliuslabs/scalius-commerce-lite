// How much each order on Money to return holds that is the buyer's: one sum for that
// list, the order page, "Keep the rest" and an assistant.
import { orderPayments, orders, OrderStatus, PaymentRecordStatus } from "@scalius/database/schema";
import { sql, type SQL } from "drizzle-orm";
import type { Database } from "@scalius/database/client";
import { inJsonArray } from "../../../utils/in-json-array";
import { qualifiedColumn } from "../../../utils/qualified-column";
import { beyondTotalMinorSql, returnOwedMinorSql, setAsideMarkSql, settledRestSql } from "../../order-kernel";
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
    const [owed, came] = await db.batch([
        db.select({
            id: orders.id,
            status: orders.status,
            paidAmountMinor: orders.paidAmountMinor,
            disputedMinor: orders.disputedMinor,
            returnOwedMinor: returnOwedMinorSql(),
            beyondMinor: beyondTotalMinorSql(),
        }).from(orders).where(inJsonArray(orders.id, orderIds)),
        db.select({ id: orders.id, ...moneyDecidedSelection() }).from(orders).where(inJsonArray(orders.id, orderIds)),
    ]);
    const decided = new Map(came.map((row) => [row.id, row]));
    return new Map(owed.map((order) => [order.id, moneyToReturnOf({ ...order, ...decided.get(order.id)! })]));
}

/** What the order's own sums do not know: refunds decided on that did not go back, money that came late and money set aside. Correlated to the outer select's `orders` row. */
export function moneyDecidedSelection() {
    const id = qualifiedColumn(orders.id);
    // On top of what the order counts as paid: set aside, or only held at the provider.
    const onTop = sql`(${setAsideMarkSql(sql`late.metadata`)} OR late.status = ${PaymentRecordStatus.AUTHORIZED})`;
    const late = (which: SQL) => sql<number>`(SELECT coalesce(sum(${lateMoneyLeftSql()}), 0) FROM ${orderPayments} AS late
        WHERE late.order_id = ${id} AND ${lateRefundMarkedSql(sql`late.metadata`)} AND ${which})`.mapWith(Number);
    return {
        gestureMinor: triedRefundSql(id, true),
        triedMinor: triedRefundSql(id, false),
        setAsideHeldMinor: setAsideHeldSql(id),
        lateCountedMinor: late(sql`NOT ${onTop}`),
        lateAsideMinor: late(onTop),
        settledRestMinor: settledRestSql(),
    };
}

/** The sum over an order's row that has all of it: a page that reads the order adds the columns and needs no other read. */
export function moneyToReturnOf(order: { status: string; paidAmountMinor: number; disputedMinor: number; returnOwedMinor: number; beyondMinor: number }
    & Record<keyof ReturnType<typeof moneyDecidedSelection>, number>): MoneyToReturn {
    const { returnOwedMinor: goodsMinor, beyondMinor } = order;
    const held = Math.max(0, order.paidAmountMinor - order.disputedMinor);
    const ownMinor = goodsMinor + beyondMinor;
    // What was paid beyond the total also goes back as a gesture, for no item.
    const besideMinor = Math.max(0, order.gestureMinor - beyondMinor) + Math.max(0, order.triedMinor - ownMinor);
    const triedMinor = Math.max(0, Math.min(besideMinor, held + Math.max(0, order.setAsideHeldMinor) - ownMinor));
    const minor = order.status === OrderStatus.CANCELLED ? (held > order.settledRestMinor ? held : 0) : Math.max(ownMinor + triedMinor, Math.min(order.lateCountedMinor, held));
    return { minor: minor + order.lateAsideMinor, goodsMinor, beyondMinor, triedMinor };
}
