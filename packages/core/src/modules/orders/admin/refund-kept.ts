// "Keep the rest": money staff decided to give back and then kept stops
// showing as owed. What was kept is a timeline entry (`refund_kept`,
// data.amountMinor, and in data.returnedMinor how much of it was owed for
// returned goods) that the order's refund-owed facts subtract, so the
// decision and its amount stay on the record. Two kinds of owed money: a
// return the store does not refund (all of it, or a restocking fee), and
// a refund that did not go back (`triedRefundSql`).
import { orderEventData } from "../../../utils/agent-attribution";
import { and, eq, sql, type SQL } from "drizzle-orm";
import { orderEvents, orderRefunds, orders, refundAttempts } from "@scalius/database/schema";
import { fromMinor } from "@scalius/shared/money";
import { buildBatchGuard, isBatchGuardError, type Database } from "@scalius/database/client";
import { ConflictError, NotFoundError, ValidationError } from "@scalius/core/errors";
import { markMoneyOwedBack, writeOrderRows } from "../../order-kernel";
import { lateReturnDueSql } from "../../payments";
import { qualifiedColumn } from "../../../utils/qualified-column";
import { knownStaffId, orderEventIdForRequest } from "../timeline";
import { readMoneyToReturn } from "./money-to-return";

const REFUND_KEPT_CONFLICT = "REFUND_KEPT_CONFLICT";
const KEEP_ROUNDS = 3;

export interface KeepOwedRefundResult {
    keptMinor: number;
    /** True when this exact state was already kept (a double click or retry). */
    replayed: boolean;
}

/**
 * What staff decided to give back, minor units, that did not go back and that
 * nobody decided anew: a refund that ended `failed` or `partial`, less its own
 * attempts that went back. A try owes nothing by itself. One made after it
 * failed takes its place, whether that one went back, failed too or was for
 * another amount, and so does "Keep the rest": a retry is the same money, and
 * erring low is the safe side, for a false debt invites paying the buyer
 * twice. Two stand together only when neither was made after the other had
 * failed: a refund its provider turned back a month after it completed, beside
 * one made in that month. Money that came late is not among them: its own mark
 * says exactly what is left of it (`lateMoneyToReturnSql`).
 * One correlated read per order through the refund records' order index.
 * `goodwill` is written out: D1's batch names a column by its text, and two
 * with one text are one.
 */
export function triedRefundSql(orderId: SQL, goodwill?: boolean): SQL<number> {
    return sql<number>`coalesce((
        SELECT sum(tried.amount_minor - coalesce((
            SELECT sum(CASE WHEN ${qualifiedColumn(refundAttempts.status)} = 'refunded' OR ${lateReturnDueSql(qualifiedColumn(refundAttempts.sourcePaymentId))}
                THEN ${qualifiedColumn(refundAttempts.amountMinor)} ELSE 0 END)
            FROM ${refundAttempts} WHERE ${refundAttempts.refundGroupId} = tried.id
        ), 0))
        FROM ${orderRefunds} AS tried
        WHERE tried.order_id = ${orderId} AND tried.status IN ('failed', 'partial')${sql.raw(goodwill === undefined ? "" : ` AND tried.goodwill = ${goodwill ? 1 : 0}`)}
          AND NOT EXISTS (SELECT 1 FROM ${orderRefunds} AS later
            WHERE later.order_id = tried.order_id AND later.created_at >= tried.updated_at
              AND (later.created_at > tried.created_at OR (later.created_at = tried.created_at AND later.id > tried.id)))
          AND NOT EXISTS (SELECT 1 FROM ${orderEvents}
            WHERE ${orderEvents.orderId} = tried.order_id AND ${orderEvents.kind} = 'refund_kept' AND ${orderEvents.createdAt} >= tried.updated_at)
    ), 0)`.mapWith(Number);
}

/**
 * Keeps the whole refund owed on an order now; refused when nothing is owed.
 * The amount holds only on the order it was read from: money that moves
 * meanwhile (a colleague's refund, a dispute) decides it again.
 */
export async function keepOwedRefund(db: Database, orderId: string, actorId: string | null): Promise<KeepOwedRefundResult> {
    let lostTo: string | null = null;
    for (let round = 0; round < KEEP_ROUNDS; round += 1) {
        const order = await db.select({
            version: orders.version,
            currencyDecimalPlaces: orders.currencyDecimalPlaces,
            deletedAt: orders.deletedAt,
        }).from(orders)
            .where(eq(orders.id, orderId))
            .get();
        if (!order || order.deletedAt) throw new NotFoundError("Order not found");
        // Read after the version it is kept against. What was paid beyond the total is nobody's to keep.
        const { goodsMinor, triedMinor } = (await readMoneyToReturn(db, [orderId])).get(orderId)!;
        const owedMinor = goodsMinor + triedMinor;
        if (owedMinor <= 0) {
            // The other half of a double click kept it.
            const kept = lostTo && await db.select({ id: orderEvents.id }).from(orderEvents).where(eq(orderEvents.id, lostTo)).get();
            if (kept) return { keptMinor: 0, replayed: true };
            throw new ValidationError("This order has no refund owed.");
        }
        const asRead = and(eq(orders.id, orderId), eq(orders.version, order.version));
        const id = await orderEventIdForRequest(orderId, "refund_kept", `refund-kept:${order.version}`);
        try {
            await writeOrderRows(db, orderId, [
                buildBatchGuard(db, sql`EXISTS (SELECT 1 FROM ${orders} WHERE ${asRead})`, REFUND_KEPT_CONFLICT),
                db.update(orders).set({ version: order.version + 1, updatedAt: sql`unixepoch()` }).where(eq(orders.id, orderId)),
                db.insert(orderEvents).values({
                    id,
                    orderId,
                    kind: "refund_kept",
                    data: orderEventData({ amount: fromMinor(owedMinor, order.currencyDecimalPlaces), amountMinor: owedMinor, returnedMinor: goodsMinor }),
                    actorId: knownStaffId(actorId),
                    createdAt: sql`unixepoch()`,
                }),
                ...markMoneyOwedBack(db, orderId),
            ]);
            return { keptMinor: owedMinor, replayed: false };
        } catch (error) {
            if (!isBatchGuardError(error, REFUND_KEPT_CONFLICT)) throw error;
            lostTo = id;
        }
    }
    throw new ConflictError("The order's money changed while this was being saved. Reload and review it.");
}
