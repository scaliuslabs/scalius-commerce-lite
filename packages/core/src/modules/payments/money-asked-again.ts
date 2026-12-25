// The money of an order that was over and is not: the buyer has its parcel
// after all. What was given back when it closed stays given back, and the
// order asks for its price again (`totalAmountMinor`: the caller's, for what the
// buyer has).
import type { Database } from "@scalius/database/client";
import { orderPayments, orders, PaymentRecordStatus, paymentDisputes, refundAttempts } from "@scalius/database/schema";
import { eq, sql } from "drizzle-orm";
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

/** Reads and plans it; the caller writes `state` on the order, guarded by the version it read. */
export async function prepareMoneyAskedAgain(db: Database, order: { id: string; totalAmountMinor: number; paymentTermsDays: number | null }, refundIds: readonly string[] | null = null): Promise<MoneyAskedAgain> {
    const [payments, disputes, named] = await Promise.all([
        db.select({
            id: orderPayments.id, paymentType: orderPayments.paymentType, status: orderPayments.status, amountMinor: orderPayments.amountMinor,
            notForgivenMinor: orderPayments.notForgivenMinor, metadata: orderPayments.metadata,
        }).from(orderPayments).where(eq(orderPayments.orderId, order.id)).all(),
        db.select({ paymentId: paymentDisputes.paymentId, funds: paymentDisputes.funds, countedMinor: paymentDisputes.countedMinor })
            .from(paymentDisputes).where(eq(paymentDisputes.orderId, order.id)).all(),
        refundIds && refundIds.length > 0 ? db.select({ id: refundAttempts.refundPaymentId }).from(refundAttempts).where(inJsonArray(refundAttempts.refundGroupId, refundIds)).all() : [],
    ]);
    if (refundIds) return owedAgain(db, order, payments, disputes, new Set(named.map((row) => row.id)));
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
    const left = payments.map((row) => ({ ...row, metadata: marked.get(row.id) ?? row.metadata }));
    return {
        returnedMinor,
        state: deriveOrderPaymentState({ totalAmountMinor: order.totalAmountMinor, deferred: order.paymentTermsDays !== null, ledger: paymentLedgerTotals(left, disputes, 0) }),
        statements: [...marked].map(([id, metadata]) => db.update(orderPayments).set({ metadata }).where(eq(orderPayments.id, id)) as BatchItem<"sqlite">),
    };
}

/** Of an order still open: these refunds let the buyer off nothing any more, for he has their goods. */
function owedAgain(
    db: Database, order: { totalAmountMinor: number; paymentTermsDays: number | null },
    payments: ReadonlyArray<Parameters<typeof paymentLedgerTotals>[0][number] & { id: string }>, disputes: Parameters<typeof paymentLedgerTotals>[1], refunds: ReadonlySet<string>,
): MoneyAskedAgain {
    const again = payments.filter((row) => refunds.has(row.id) && row.status === PaymentRecordStatus.REFUNDED);
    const left = payments.map((row) => again.includes(row) ? { ...row, notForgivenMinor: row.amountMinor } : row);
    return {
        returnedMinor: again.reduce((sum, row) => sum + row.amountMinor, 0),
        state: deriveOrderPaymentState({ totalAmountMinor: order.totalAmountMinor, deferred: order.paymentTermsDays !== null, ledger: paymentLedgerTotals(left, disputes, 0) }),
        statements: again.length === 0 ? [] : [db.update(orderPayments).set({ notForgivenMinor: sql`${orderPayments.amountMinor}` }).where(inJsonArray(orderPayments.id, again.map((row) => row.id))) as BatchItem<"sqlite">],
    };
}
