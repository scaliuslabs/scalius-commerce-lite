// Test-only: refunds as a provider answers them, at once or later: made, taken
// and not finished, refused, and a finished one turned back; and what is to be
// given back after any of it, worked out by hand.
import { eq } from "drizzle-orm";
import type { Database } from "@scalius/database/client";
import { orderPayments, orders, refundAttempts } from "@scalius/database/schema";
import { cashIncrementMinor } from "@scalius/shared/currency-policy";
import { ProviderError } from "@scalius/shared/plugins/providers/kinds";
import { processPaymentConfirmed, processRefund, refundLatePayment } from "../../payments";
import { createFakeGateway, FAKE_GATEWAY_ID } from "../../payments/gateways/testing";
import { isSetAside } from "../../payments/late-mark";
import { applyProviderRefundChanges, reconcileRefundAttemptForOrder } from "../../payments/refund-reconciliation";

/** What the provider says when it is asked for a refund. */
export type RefundAnswer = "made" | "processing" | "refused";

export function createRefundDesk(db: Database) {
    const fake = createFakeGateway();
    const services = { encryptionKey: undefined, providers: fake.providers };
    const attempts = (orderId: string) => db.select().from(refundAttempts).where(eq(refundAttempts.orderId, orderId)).orderBy(refundAttempts.createdAt, refundAttempts.refundGroupId, refundAttempts.allocationIndex);
    /** Of each part of a refund, what the buyer was to get although the order had cost it: a gift, or units he is to get no more. */
    const letOff = new Map<string, number>();
    const unsent = (status: string) => status === "failed" || status === "cancelled";

    /** Beyond the total: what the store holds, less what the order costs after all that was let off and went back. */
    async function beyond(orderId: string): Promise<number> {
        const [order] = await db.select().from(orders).where(eq(orders.id, orderId));
        const off = (await attempts(orderId)).reduce((sum, part) => sum + (part.status === "refunded" ? letOff.get(part.id) ?? 0 : 0), 0);
        return Math.max(0, Math.min(order!.paidAmountMinor, order!.paidAmountMinor + off - order!.totalAmountMinor));
    }

    /** What did not go back until now was decided anew: a later refund, an edit of the money. */
    async function decidedAnew(orderId: string): Promise<void> {
        for (const part of await attempts(orderId)) if (unsent(part.status)) letOff.set(part.id, 0);
    }

    /** Runs one refund and notes what of each part was let off: `forUnitsMinor` names units, the rest first returns what is beyond the total. */
    async function noted(orderId: string, forUnitsMinor: number, run: () => Promise<unknown>): Promise<unknown> {
        const known = new Set((await attempts(orderId)).map((part) => part.id));
        const before = await beyond(orderId);
        const failedBefore = (await attempts(orderId)).filter((part) => unsent(part.status)).map((part) => part.id);
        const outcome = await run().then((value) => ({ value }), (error: unknown) => ({ error }));
        const added = (await attempts(orderId)).filter((part) => !known.has(part.id));
        if (added.length > 0) for (const id of failedBefore) letOff.set(id, 0);
        const aside = new Set((await db.select().from(orderPayments).where(eq(orderPayments.orderId, orderId))).filter((payment) => isSetAside(payment.metadata)).map((payment) => payment.id));
        const own = added.filter((part) => !aside.has(part.sourcePaymentId));
        let beyondLeft = Math.min(before, Math.max(0, own.reduce((sum, part) => sum + part.amountMinor, 0) - forUnitsMinor));
        for (const part of own) {
            const share = Math.min(part.amountMinor, beyondLeft);
            beyondLeft -= share;
            letOff.set(part.id, part.amountMinor - share);
        }
        if ("error" in outcome && added.length === 0) throw outcome.error;
        return "value" in outcome ? outcome.value : null;
    }

    // One answer a part, in turn; made once they run out.
    let queue: RefundAnswer[] = [];
    const send = fake.gateway.refund!.bind(fake.gateway);
    fake.gateway.refund = async (...call) => {
        const answer = queue.shift() ?? "made";
        fake.state.refundOutcome = answer === "processing" ? "processing" : "accepted";
        fake.state.refundError = answer === "refused" ? new ProviderError("declined", "Refund refused") : null;
        return await send(...call);
    };

    return {
        provider: FAKE_GATEWAY_ID, attempts, beyond, decidedAnew,
        /** A payment of the order by the provider's card. */
        card: (orderId: string, amountMinor: number, ref: string) =>
            processPaymentConfirmed(db, { orderId, provider: FAKE_GATEWAY_ID, amountMinor, currency: "BDT", providerRef: `pi_${ref}`, secondaryRef: `ch_${ref}` }),
        /** A refund; `answer`: the provider's, to each part of it in turn. */
        refund: (orderId: string, request: Omit<Parameters<typeof processRefund>[1], "orderId" | "reason" | "requestKey"> & { amountMinor: number }, ...answer: RefundAnswer[]) => {
            queue = answer;
            return noted(orderId, request.lines?.length ? request.amountMinor : 0, () => processRefund(db, { orderId, reason: "requested_by_customer", requestKey: crypto.randomUUID(), manualSettlementConfirmed: true, ...request }, undefined, fake.providers));
        },
        /** The store sends a late payment back by itself. */
        late: (orderId: string, paymentId: string, answer: RefundAnswer) => {
            queue = [answer];
            return noted(orderId, 0, () => refundLatePayment(db, { orderId, paymentId }, services));
        },
        /** The provider ends a refund it had taken. */
        async settle(orderId: string, attemptId: string, answer: "made" | "refused") {
            fake.state.refundStatus = answer === "made" ? { outcome: "accepted", providerStatus: "succeeded" } : { outcome: "rejected", providerStatus: "failed" };
            await reconcileRefundAttemptForOrder(db, orderId, attemptId, services);
        },
        /** The provider turns back a refund it had made. */
        async turnBack(orderId: string, attemptId: string) {
            const part = (await attempts(orderId)).find((one) => one.id === attemptId)!;
            fake.state.refundStatus = { outcome: "rejected", providerStatus: "failed" };
            fake.state.providerRefunds = [{ id: part.providerRefundId!, amountMinor: part.amountMinor, currency: part.currency, succeeded: false, status: "failed", sourceRef: part.sourceTransactionId } as (typeof fake.state.providerRefunds)[number]];
            await applyProviderRefundChanges(db, { provider: FAKE_GATEWAY_ID, secondaryRef: part.sourceTransactionId! }, services);
        },
        /**
         * What is to be given back, by hand: all a cancelled order holds; else
         * what is beyond the total (less than a step of cash is settled once
         * money went back by hand), what was to go back as a gift or for units
         * and did not, and money set aside. A refund with a part still on its
         * way is not over: what became of its other parts is asked when it is.
         */
        async byHand(orderId: string): Promise<number> {
            const [order] = await db.select().from(orders).where(eq(orders.id, orderId));
            const payments = await db.select().from(orderPayments).where(eq(orderPayments.orderId, orderId));
            const parts = await attempts(orderId);
            const aside = payments.filter((payment) => payment.paymentType !== "refund" && isSetAside(payment.metadata))
                .reduce((sum, payment) => sum + payment.amountMinor - parts.reduce((all, part) => all + (part.sourcePaymentId === payment.id && part.status === "refunded" ? part.amountMinor : 0), 0), 0);
            const handed = payments.some((payment) => payment.paymentType === "refund" && payment.status === "refunded" && payment.paymentMethod !== FAKE_GATEWAY_ID);
            const settled = (minor: number) => minor > (handed ? cashIncrementMinor(order!.currencyCode) - 1 : 0) ? minor : 0;
            if (order!.status === "cancelled") return settled(order!.paidAmountMinor) + aside;
            const over = settled(await beyond(orderId));
            const going = new Set(parts.filter((part) => !unsent(part.status) && part.status !== "refunded").map((part) => part.refundGroupId));
            const tried = parts.reduce((sum, part) => sum + (unsent(part.status) && !going.has(part.refundGroupId) ? letOff.get(part.id) ?? 0 : 0), 0);
            return Math.min(over + tried, Math.max(over, order!.paidAmountMinor + aside)) + aside;
        },
    };
}
export type RefundDesk = ReturnType<typeof createRefundDesk>;
