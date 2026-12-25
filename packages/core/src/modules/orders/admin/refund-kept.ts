// "Keep the rest": money staff decided to give back and then kept stops
// showing as owed. What was kept is a timeline entry (`refund_kept`,
// data.amountMinor, and in data.returnedMinor how much of it was owed for
// returned goods) that the order's refund-owed facts subtract, so the
// decision and its amount stay on the record. Two kinds of owed money: a
// return the store does not refund (all of it, or a restocking fee), and
// refunds that ended without all their money going back (`failedRefundOwedSql`).
import { orderEventData } from "../../../utils/agent-attribution";
import { and, eq, sql, type SQL } from "drizzle-orm";
import { orderEvents, orderRefunds, orders, refundAttempts } from "@scalius/database/schema";
import { fromMinor } from "@scalius/shared/money";
import { buildBatchGuard, isBatchGuardError, safeBatch, type Database } from "@scalius/database/client";
import { ConflictError, NotFoundError, ValidationError } from "@scalius/core/errors";
import { markMoneyOwedBack, returnOwedMinorSql } from "../../order-kernel";
import { lateReturnDueSql, setAsideHeldSql } from "../../payments";
import { qualifiedColumn } from "../../../utils/qualified-column";
import { knownStaffId, orderEventIdForRequest } from "../timeline";

const REFUND_KEPT_CONFLICT = "REFUND_KEPT_CONFLICT";
const KEEP_ROUNDS = 3;

export interface KeepOwedRefundResult {
    keptMinor: number;
    /** True when this exact state was already kept (a double click or retry). */
    replayed: boolean;
}

/**
 * What the order's refunds that ended without all their money going back
 * still owe the buyer: each `failed` or `partial` refund's amount less its own
 * attempts that went back (one the provider put back in progress and
 * completed counts once it completes), summed, less the refunds made after
 * the earliest of them ended that completed (a redo, or any later refund:
 * dated by when they were made, never by their record's last change) and
 * less what staff kept since then (`refund_kept`). Erring low is the safe
 * side: a false debt invites paying the buyer twice. A refund the provider
 * failed a month after it completed counts from when it failed, so neither a
 * refund made before that nor an earlier keep hides it. Money that came late
 * is not among them: its own mark says exactly what is left of it
 * (`lateMoneyToReturnSql`). Never below zero.
 * One correlated read per order through the refund records' order index (the
 * attempts by their refund group, never a status over the history).
 */
export function failedRefundOwedSql(orderIdColumn: SQL): SQL<number> {
    return sql<number>`coalesce((
        SELECT CASE WHEN owed > 0 THEN owed ELSE 0 END FROM (
            SELECT unsettled.unpaid
                - coalesce((SELECT sum(later.amount_minor) FROM ${orderRefunds} AS later
                    WHERE later.order_id = unsettled.order_id AND later.status = 'refunded' AND later.created_at >= unsettled.since), 0)
                - coalesce((SELECT sum(CAST(json_extract(${orderEvents.data}, '$.amountMinor') AS INTEGER)) FROM ${orderEvents}
                    WHERE ${orderEvents.orderId} = unsettled.order_id AND ${orderEvents.kind} = 'refund_kept'
                      AND ${orderEvents.createdAt} >= unsettled.since), 0) AS owed
            FROM (
                SELECT ended.order_id AS order_id, min(ended.updated_at) AS since, sum(ended.amount_minor - coalesce((
                    SELECT sum(CASE WHEN ${qualifiedColumn(refundAttempts.status)} = 'refunded' OR ${lateReturnDueSql(qualifiedColumn(refundAttempts.sourcePaymentId))}
                        THEN ${qualifiedColumn(refundAttempts.amountMinor)} ELSE 0 END)
                    FROM ${refundAttempts} WHERE ${refundAttempts.refundGroupId} = ended.id
                ), 0)) AS unpaid
                FROM ${orderRefunds} AS ended
                WHERE ended.order_id = ${orderIdColumn} AND ended.status IN ('failed', 'partial')
                GROUP BY ended.order_id
            ) AS unsettled
        ) AS owing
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
            returnedMinor: returnOwedMinorSql(),
            paidAmountMinor: orders.paidAmountMinor,
            disputedMinor: orders.disputedMinor,
            currencyDecimalPlaces: orders.currencyDecimalPlaces,
            deletedAt: orders.deletedAt,
            failedRefundOwedMinor: failedRefundOwedSql(qualifiedColumn(orders.id)),
            setAsideHeldMinor: setAsideHeldSql(qualifiedColumn(orders.id)),
        }).from(orders)
            .where(eq(orders.id, orderId))
            .get();
        if (!order || order.deletedAt) throw new NotFoundError("Order not found");
        // A refund that failed is owed only while the store still holds that money.
        const failedMinor = Math.min(order.failedRefundOwedMinor, Math.max(0, order.paidAmountMinor - order.disputedMinor + order.setAsideHeldMinor));
        const owedMinor = Math.max(order.returnedMinor, failedMinor);
        if (owedMinor <= 0) {
            // The other half of a double click kept it.
            const kept = lostTo && await db.select({ id: orderEvents.id }).from(orderEvents).where(eq(orderEvents.id, lostTo)).get();
            if (kept) return { keptMinor: 0, replayed: true };
            throw new ValidationError("This order has no refund owed.");
        }
        const asRead = and(eq(orders.id, orderId), eq(orders.version, order.version));
        const id = await orderEventIdForRequest(orderId, "refund_kept", `refund-kept:${order.version}`);
        try {
            await safeBatch(db, [
                buildBatchGuard(db, sql`EXISTS (SELECT 1 FROM ${orders} WHERE ${asRead})`, REFUND_KEPT_CONFLICT),
                db.update(orders).set({ version: order.version + 1, updatedAt: sql`unixepoch()` }).where(asRead),
                db.insert(orderEvents).values({
                    id,
                    orderId,
                    kind: "refund_kept",
                    data: orderEventData({ amount: fromMinor(owedMinor, order.currencyDecimalPlaces), amountMinor: owedMinor, returnedMinor: order.returnedMinor }),
                    actorId: knownStaffId(actorId),
                    createdAt: sql`unixepoch()`,
                }),
                ...markMoneyOwedBack(db, orderId),
            ] as never);
            return { keptMinor: owedMinor, replayed: false };
        } catch (error) {
            if (!isBatchGuardError(error, REFUND_KEPT_CONFLICT)) throw error;
            lostTo = id;
        }
    }
    throw new ConflictError("The order's money changed while this was being saved. Reload and review it.");
}
