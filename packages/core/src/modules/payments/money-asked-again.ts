// The money of an order that was over and is not: the buyer has its parcel
// after all. What was given back when it closed stays given back, and the
// order asks for the price of what the buyer has, less every goodwill. The
// question staff answer names the same sum the press writes: both read it here.
import type { Database } from "@scalius/database/client";
import { orderItems, orderPayments, orderRefundLines, orderRefunds, orders, PaymentRecordStatus, paymentDisputes, refundAttempts } from "@scalius/database/schema";
import { refundLineValueMinor, type RefundLineMoney } from "@scalius/shared/refund-line-value";
import { eq, sql } from "drizzle-orm";
import type { BatchItem } from "drizzle-orm/batch";
import { chargesPartOf, keptMinorSql, receivedUnitsSql, refundsChargesMinorSql } from "../order-kernel";
import { qualifiedColumn } from "../../utils/qualified-column";
import { latePaymentOf, refundSourcePaymentId, withLateMark } from "./late-mark";
import { deriveOrderPaymentState, paymentLedgerTotals, type OrderPaymentState } from "./payment-state";

export interface MoneyAskedAgain {
    /** What the buyer had back before the order lived again, minor units. */
    returnedMinor: number;
    /** A goodwill that went back over a payment the order's sums leave out: its price is that much lower now. */
    goodwillMinor: number;
    /** The order's money for its price less that, with what came back off it. */
    state: OrderPaymentState;
    /** Marks each payment that went back whole as no longer the order's (`late-mark.ts`): every sum over the order's money leaves it and its refund out, every list and report of payments goes on showing both. */
    statements: BatchItem<"sqlite">[];
}

interface AskedOrder { id: string; totalAmountMinor: number; paymentTermsDays: number | null; pricesIncludeTax: boolean }

/**
 * Reads and plans it; the caller writes `state` on the order, guarded by the
 * version it read. `refundIds`: of an order still open the refunds that let
 * the buyer off for goods he has; null, every refund of one that was over. A
 * payment that went back whole then leaves the order's sums with its refund
 * (an order all of whose money went back owes nothing, `deriveOrderPaymentState`);
 * of any other its refunds only let him off nothing any more. `lines`: the
 * order's lines as the same write leaves them, where it changes them.
 */
export async function prepareMoneyAskedAgain(
    db: Database, order: AskedOrder, refundIds: readonly string[] | null = null, lines: ReadonlyMap<string, RefundLineMoney> = new Map(),
): Promise<MoneyAskedAgain> {
    const [payments, disputes, refunded, named, items, kept] = await Promise.all([
        db.select({
            id: orderPayments.id, paymentType: orderPayments.paymentType, status: orderPayments.status, amountMinor: orderPayments.amountMinor,
            notForgivenMinor: orderPayments.notForgivenMinor, metadata: orderPayments.metadata,
        }).from(orderPayments).where(eq(orderPayments.orderId, order.id)).all(),
        db.select({ paymentId: paymentDisputes.paymentId, funds: paymentDisputes.funds, countedMinor: paymentDisputes.countedMinor })
            .from(paymentDisputes).where(eq(paymentDisputes.orderId, order.id)).all(),
        db.select({ id: refundAttempts.refundPaymentId, refund: orderRefunds.id, goodwill: orderRefunds.goodwill, wholeMinor: orderRefunds.amountMinor, chargesMinor: refundsChargesMinorSql() }).from(refundAttempts)
            .innerJoin(orderRefunds, eq(orderRefunds.id, refundAttempts.refundGroupId)).where(eq(refundAttempts.orderId, order.id)).orderBy(orderRefunds.createdAt, orderRefunds.id, refundAttempts.id).all(),
        db.select({ refund: orderRefundLines.refundId, item: orderRefundLines.orderItemId, units: orderRefundLines.quantity, back: orderRefundLines.backQuantity })
            .from(orderRefundLines).where(eq(orderRefundLines.orderId, order.id)).all(),
        db.select({ id: orderItems.id, received: receivedUnitsSql(qualifiedColumn(orderItems.id)).mapWith(Number), quantity: orderItems.quantity, lineSubtotalMinor: orderItems.lineSubtotalMinor, discountAmountMinor: orderItems.discountAmountMinor, taxAmountMinor: orderItems.taxAmountMinor })
            .from(orderItems).where(eq(orderItems.orderId, order.id)).all(),
        db.select({ minor: sql<number>`${keptMinorSql()}`.mapWith(Number) }).from(orders).where(eq(orders.id, order.id)).get(),
    ]);
    const byId = new Map(payments.map((row) => [row.id, row]));
    const refunds = refunded.flatMap((one) => { const row = byId.get(one.id); return row?.status === PaymentRecordStatus.REFUNDED ? [{ ...one, row }] : []; });
    const wentBack = (paymentId: string) => payments.filter((row) => row.paymentType === "refund" && row.status === PaymentRecordStatus.REFUNDED && refundSourcePaymentId(row.metadata) === paymentId)
        .reduce((sum, row) => sum + row.amountMinor, 0);

    let returnedMinor = 0;
    const aside = new Map<string, string>();
    for (const row of payments) {
        const late = latePaymentOf(row.metadata);
        if (row.paymentType === "refund" || late?.counts === "no") continue;
        // A gift card's own row says it: what it paid is on the card again.
        const whole = row.status === PaymentRecordStatus.REFUNDED || (row.status === PaymentRecordStatus.SUCCEEDED && wentBack(row.id) >= row.amountMinor);
        if (whole && !refundIds) {
            returnedMinor += row.amountMinor;
            aside.set(row.id, withLateMark(row.metadata, { reason: "Given back before the buyer had the parcel", counts: "no" }));
        } else if (!whole && late?.refund) {
            // Money that is to go back (cash above the price) pays for nothing: it would be owed and used at once.
            aside.set(row.id, withLateMark(row.metadata, { ...late, counts: "no" }));
        }
    }
    const left = refunds.filter(({ row }) => !aside.has(refundSourcePaymentId(row.metadata) ?? ""));
    // A goodwill stays given, whatever became of the payment it went back over.
    const goodwillMinor = Math.min(order.totalAmountMinor, refunds.reduce((sum, one) => sum + (one.goodwill && !left.includes(one) ? one.row.amountMinor : 0), 0));
    const totalAmountMinor = order.totalAmountMinor - goodwillMinor;

    const worth = (item: string, units: number) => refundLineValueMinor(lines.get(item) ?? items.find((each) => each.id === item)!, units, order.pricesIncludeTax);
    /** Of each refund row that lets the buyer off nothing any more, how much: all but what it gave for units that are back. */
    const again = new Map<string, number>();
    const forBack = new Map<string, number>();
    for (const line of named) forBack.set(line.refund, (forBack.get(line.refund) ?? 0) + worth(line.item, line.back));
    for (const { row, refund, goodwill } of left) {
        // A goodwill is for no goods: never asked back.
        if (goodwill || (refundIds && !refundIds.includes(refund))) continue;
        const stays = Math.min(row.amountMinor, forBack.get(refund) ?? 0);
        forBack.set(refund, (forBack.get(refund) ?? 0) - stays);
        again.set(row.id, Math.max(row.notForgivenMinor, row.amountMinor - stays));
    }
    const rows = payments.map((row) => ({ ...row, metadata: aside.get(row.id) ?? row.metadata, notForgivenMinor: again.get(row.id) ?? row.notForgivenMinor }));
    const before = paymentLedgerTotals(rows, disputes, 0);
    const unsettledMinor = unsettledGoods();
    return {
        returnedMinor: returnedMinor + left.reduce((sum, { row }) => sum + (again.has(row.id) ? row.amountMinor : 0), 0), goodwillMinor,
        state: deriveOrderPaymentState({ totalAmountMinor, deferred: order.paymentTermsDays !== null, ledger: { ...before, unsettledGoodsMinor: unsettledMinor } }),
        statements: [
            ...[...aside].map(([id, metadata]) => db.update(orderPayments).set({ metadata }).where(eq(orderPayments.id, id)) as BatchItem<"sqlite">),
            ...[...again].map(([id, minor]) => db.update(orderPayments).set({ notForgivenMinor: minor }).where(eq(orderPayments.id, id)) as BatchItem<"sqlite">),
        ],
    };

    /** What came back and no refund still pays for, as the ledger's own SQL reads it once this is written (`unsettledGoodsMinorSql`; the walks compare the two). */
    function unsettledGoods(): number {
        const unpaidFor = new Map(items.map((item) => [item.id, item.received]));
        let goods = items.reduce((sum, item) => sum + worth(item.id, item.received), 0);
        if (goods === 0) return 0;
        let byAmount = 0;
        for (const refund of new Set(left.filter((one) => !one.goodwill).map((one) => one.refund))) {
            const given = left.filter((one) => one.refund === refund).reduce((sum, { row }) => sum + row.amountMinor - (again.get(row.id) ?? row.notForgivenMinor), 0);
            const its = named.filter((line) => line.refund === refund);
            if (its.length === 0) { goods -= given; byAmount += given; continue; }
            // The charges a refund still gives back are no goods' money; those asked again are none any more.
            const ofIt = refunds.filter((one) => one.refund === refund);
            const charges = again.has(ofIt[0]!.row.id) ? 0 : chargesPartOf({ chargesMinor: ofIt[0]!.chargesMinor, amountMinor: ofIt[0]!.wholeMinor, sentMinor: ofIt.reduce((sum, { row }) => sum + row.amountMinor, 0) });
            let paysFor = 0;
            for (const line of its) {
                const units = Math.min(line.units, unpaidFor.get(line.item) ?? 0);
                unpaidFor.set(line.item, (unpaidFor.get(line.item) ?? 0) - units);
                paysFor += worth(line.item, units);
            }
            goods -= Math.min(given - charges, paysFor);
        }
        goods = Math.max(0, goods - (kept?.minor ?? 0));
        const unpaid = totalAmountMinor - (before.receivedMinor - before.notForgivenMinor);
        return goods + Math.max(0, Math.min(unpaid - goods, byAmount));
    }
}
