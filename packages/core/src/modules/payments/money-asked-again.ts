// The money of an order that was over and is not: the buyer has its parcel
// after all. What was given back when it closed stays given back, and the
// order asks for its price again (`totalAmountMinor`: the caller's, for what the
// buyer has).
import type { Database } from "@scalius/database/client";
import { orderItems, orderPayments, orderRefundLines, orderRefunds, orders, PaymentRecordStatus, paymentDisputes, refundAttempts } from "@scalius/database/schema";
import { refundLineValueMinor } from "@scalius/shared/refund-line-value";
import { and, eq, gt, sql } from "drizzle-orm";
import type { BatchItem } from "drizzle-orm/batch";
import { inJsonArray } from "../../utils/in-json-array";
import { latePaymentOf, refundSourcePaymentId, withLateMark } from "./late-mark";
import { deriveOrderPaymentState, paymentLedgerTotals, type OrderPaymentState } from "./payment-state";

export interface MoneyAskedAgain {
    /** What the buyer had back before the order lived again, minor units. */
    returnedMinor: number;
    state: OrderPaymentState;
    /** Marks each payment that went back whole as no longer the order's (`late-mark.ts`): every sum over the order's money leaves it and its refund out, every list and report of payments goes on showing both. */
    statements: BatchItem<"sqlite">[];
}

interface AskedOrder { id: string; totalAmountMinor: number; paymentTermsDays: number | null; pricesIncludeTax: boolean }

/**
 * Reads and plans it; the caller writes `state` on the order, guarded by the
 * version it read. `refundIds`: of an order still open the refunds that let
 * the buyer off for goods he has; null, every refund of one that was over. A
 * payment that went back whole then leaves the order's sums with its refund;
 * of any other its refunds only let him off nothing any more.
 */
export async function prepareMoneyAskedAgain(db: Database, order: AskedOrder, refundIds: readonly string[] | null = null): Promise<MoneyAskedAgain> {
    const [payments, disputes, refunds, cameBack] = await Promise.all([
        db.select({
            id: orderPayments.id, paymentType: orderPayments.paymentType, status: orderPayments.status, amountMinor: orderPayments.amountMinor,
            notForgivenMinor: orderPayments.notForgivenMinor, metadata: orderPayments.metadata,
        }).from(orderPayments).where(eq(orderPayments.orderId, order.id)).all(),
        db.select({ paymentId: paymentDisputes.paymentId, funds: paymentDisputes.funds, countedMinor: paymentDisputes.countedMinor })
            .from(paymentDisputes).where(eq(paymentDisputes.orderId, order.id)).all(),
        // A goodwill is for no goods: never asked back.
        db.select({ id: refundAttempts.refundPaymentId, refund: orderRefunds.id }).from(refundAttempts).innerJoin(orderRefunds, eq(orderRefunds.id, refundAttempts.refundGroupId))
            .where(and(eq(refundAttempts.orderId, order.id), refundIds ? inJsonArray(orderRefunds.id, refundIds) : eq(orderRefunds.goodwill, false))).orderBy(refundAttempts.id).all(),
        // What a refund gave for units that are back stays given.
        db.select({ refund: orderRefundLines.refundId, back: orderRefundLines.backQuantity, quantity: orderItems.quantity, lineSubtotalMinor: orderItems.lineSubtotalMinor, discountAmountMinor: orderItems.discountAmountMinor, taxAmountMinor: orderItems.taxAmountMinor })
            .from(orderRefundLines).innerJoin(orderItems, eq(orderItems.id, orderRefundLines.orderItemId)).where(and(eq(orderRefundLines.orderId, order.id), gt(orderRefundLines.backQuantity, 0))).all(),
    ]);
    const forBack = new Map<string, number>();
    for (const line of cameBack) forBack.set(line.refund, (forBack.get(line.refund) ?? 0) + refundLineValueMinor(line, line.back, order.pricesIncludeTax));
    /** Of each refund row of these refunds, what it no longer lets the buyer off. */
    const again = new Map<string, number>();
    for (const { id, refund } of refunds) {
        const row = payments.find((payment) => payment.id === id);
        if (row?.status !== PaymentRecordStatus.REFUNDED) continue;
        const kept = Math.min(row.amountMinor, forBack.get(refund) ?? 0);
        forBack.set(refund, (forBack.get(refund) ?? 0) - kept);
        again.set(id, Math.max(row.notForgivenMinor ?? 0, row.amountMinor - kept));
    }
    if (refundIds) return owedAgain(db, order, payments, disputes, again);
    const wentBack = (paymentId: string) => payments.filter((row) => row.paymentType === "refund" && row.status === PaymentRecordStatus.REFUNDED && refundSourcePaymentId(row.metadata) === paymentId)
        .reduce((sum, row) => sum + row.amountMinor, 0);
    let returnedMinor = 0;
    const marked = new Map<string, string>();
    for (const row of payments) {
        if (row.paymentType === "refund" || latePaymentOf(row.metadata)?.counts === "no") continue;
        // A gift card's own row says it: what it paid is on the card again.
        if (row.status !== PaymentRecordStatus.REFUNDED && !(row.status === PaymentRecordStatus.SUCCEEDED && wentBack(row.id) >= row.amountMinor)) continue;
        returnedMinor += row.amountMinor;
        marked.set(row.id, withLateMark(row.metadata, { reason: "Given back before the buyer had the parcel", counts: "no" }));
    }
    // A refund of a payment that is marked goes with it.
    for (const row of payments) if (marked.has(refundSourcePaymentId(row.metadata) ?? "")) again.delete(row.id);
    const rest = owedAgain(db, order, payments.map((row) => ({ ...row, metadata: marked.get(row.id) ?? row.metadata })), disputes, again);
    return {
        ...rest, returnedMinor: returnedMinor + rest.returnedMinor,
        statements: [...[...marked].map(([id, metadata]) => db.update(orderPayments).set({ metadata }).where(eq(orderPayments.id, id)) as BatchItem<"sqlite">), ...rest.statements],
    };
}

/** These refunds let the buyer off nothing any more but for units that are back, for he has the rest of their goods. */
function owedAgain(
    db: Database, order: { totalAmountMinor: number; paymentTermsDays: number | null },
    payments: ReadonlyArray<Parameters<typeof paymentLedgerTotals>[0][number] & { id: string }>, disputes: Parameters<typeof paymentLedgerTotals>[1], again: ReadonlyMap<string, number>,
): MoneyAskedAgain {
    const left = payments.map((row) => again.has(row.id) ? { ...row, notForgivenMinor: again.get(row.id)! } : row);
    return {
        returnedMinor: payments.reduce((sum, row) => sum + (again.has(row.id) ? row.amountMinor : 0), 0),
        state: deriveOrderPaymentState({ totalAmountMinor: order.totalAmountMinor, deferred: order.paymentTermsDays !== null, ledger: paymentLedgerTotals(left, disputes, 0) }),
        statements: [...again].map(([id, minor]) => db.update(orderPayments).set({ notForgivenMinor: minor }).where(eq(orderPayments.id, id)) as BatchItem<"sqlite">),
    };
}
