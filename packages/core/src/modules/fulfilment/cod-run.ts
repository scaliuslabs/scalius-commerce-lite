// A courier pays for many delivered parcels at once: each order's whole amount
// due is recorded by the single order's own command (`processCodAction`), one
// after another, so nothing about collected cash is decided here a second time.
import { and, eq, sql } from "drizzle-orm";
import type { Database } from "@scalius/database/client";
import { codTracking, orderSupportRequests, orders } from "@scalius/database/schema";
import { cashRunRefusal, type CashRunRefusal } from "@scalius/shared/bulk-order-refusals";
import { cashForDueMinor } from "@scalius/shared/currency-policy";
import { orderDueMinor } from "@scalius/shared/order-due";
import { AppError, ValidationError } from "@scalius/core/errors";
import { noOpenOrderHoldCondition, openRequestCondition, orderActionFactsSelection, orderActionsFromFacts, unsettledParcelCondition } from "../orders";
import { qualifiedColumn } from "../../utils/qualified-column";
import { processCodAction } from "./delivery-outcomes";

/** One order of the run: what the screen showed as due, and what the courier paid for it. */
export interface CashRunEntry {
    orderId: string;
    currency: string;
    dueMinor: number;
    amountMinor: number;
}

export interface CashRunResult {
    orderId: string;
    orderNumber: number | null;
    outcome: "recorded" | "already_recorded" | "not_recorded";
    code?: CashRunRefusal;
    /** In English, for agents and logs: the dashboard words `code`. */
    error?: string;
    /** The cash on the order's record, recorded now or before. */
    amountMinor?: number;
    collectedBy?: string;
    /** What is due now, when the amount is why it was refused. */
    dueMinor?: number;
    /** Messages the write queued, for the caller's sender. */
    outboxIds: string[];
    /** Recorded now, and the order holds lines that are handed over once paid. */
    handOver: boolean;
}

const SENTENCES: Record<CashRunRefusal, string> = {
    not_delivered: "The order isn't delivered yet.",
    order_closed: "The order is cancelled, returned or refunded.",
    not_cash_on_delivery: "This isn't a cash on delivery order.",
    deposit_not_paid: "The online deposit must be paid first.",
    nothing_due: "Nothing is due on this order. If the courier still brought cash, record it on the order.",
    cash_closed: "The order's cash record is closed. Open the order.",
    on_hold: "An app is holding the order for review.",
    open_request: "The customer's request on the order waits for an answer.",
    parcel_unsettled: "A parcel of the order is coming back, was kept in part or waits for your word. Record the cash on the order.",
    refund_in_progress: "A refund of the order is in progress.",
    courier_check: "The order's courier booking needs checking.",
    payment_in_progress: "A payment of the order is still starting.",
    order_gone: "This order no longer exists.",
    order_changed: "The order changed meanwhile. Look at it, then try again.",
    amount_changed: "The amount due changed. Look at it again.",
    short: "Less than the amount due. The whole balance must be recorded: if the customer sent something back, record its return on the order first.",
    over: "More than the amount due. Record it on the order, which lists the rest as money to return.",
    failed: "It didn't go through.",
};

async function readOrder(db: Database, orderId: string) {
    const outer = qualifiedColumn(orders.id);
    const row = await db.select({
        ...orderActionFactsSelection(),
        orderNumber: orders.orderNumber,
        currencyCode: orders.currencyCode,
        version: orders.version,
        deletedAt: sql<number | null>`CAST(${orders.deletedAt} AS INTEGER)`.as("run_deleted_at"),
        recordedMinor: sql<number | null>`(SELECT ${codTracking.collectedAmountMinor} FROM ${codTracking} WHERE ${codTracking.orderId} = ${outer})`.as("run_recorded_minor"),
        recordedBy: sql<string | null>`(SELECT ${codTracking.collectedBy} FROM ${codTracking} WHERE ${codTracking.orderId} = ${outer})`.as("run_recorded_by"),
    }).from(orders).where(eq(orders.id, orderId)).get();
    return row && row.deletedAt === null ? row : null;
}

type RunOrder = NonNullable<Awaited<ReturnType<typeof readOrder>>>;

const result = (entry: CashRunEntry, order: RunOrder | null, rest: Partial<CashRunResult> & Pick<CashRunResult, "outcome">): CashRunResult =>
    ({ orderId: entry.orderId, orderNumber: order?.orderNumber ?? null, outboxIds: [], handOver: false, ...rest });

const refused = (entry: CashRunEntry, order: RunOrder | null, code: CashRunRefusal, rest: Partial<CashRunResult> = {}): CashRunResult =>
    result(entry, order, { outcome: "not_recorded", code, error: SENTENCES[code], ...rest });

const alreadyRecorded = (entry: CashRunEntry, order: RunOrder): CashRunResult => result(entry, order, {
    outcome: "already_recorded",
    ...(order.recordedMinor !== null ? { amountMinor: order.recordedMinor } : {}),
    ...(order.recordedBy !== null ? { collectedBy: order.recordedBy } : {}),
});

/** Why the order is left as it is, or null when its cash can be recorded as the entry says. Writes nothing. */
function judge(entry: CashRunEntry, order: RunOrder | null): CashRunResult | null {
    if (!order) return refused(entry, order, "order_gone");
    // Recorded before, by this request sent twice or by somebody else: nothing more to do.
    if (order.codStatus === "collected") return alreadyRecorded(entry, order);
    const refusal = cashRunRefusal(order.status, orderActionsFromFacts(order).cod.collectInBulk);
    if (refusal) return refused(entry, order, refusal);
    const due = cashForDueMinor(orderDueMinor(order), order.currencyCode);
    if (entry.currency !== order.currencyCode || entry.dueMinor !== due) return refused(entry, order, "amount_changed", { dueMinor: due });
    // A short amount is never read as the whole one, and money above it is staff's to record on the order.
    if (entry.amountMinor !== due) return refused(entry, order, entry.amountMinor < due ? "short" : "over", { dueMinor: due });
    return null;
}

/**
 * What `judge` read that the order's revision does not pin, asked again by the
 * write itself: a courier's report, a buyer's request or an app's hold that
 * lands in between stops the cash. The single order's command takes such an
 * order on purpose; a run of many never does.
 */
const nothingOpen = (orderId: string) => and(
    sql`NOT ${unsettledParcelCondition(orderId)}`,
    sql`NOT EXISTS (SELECT 1 FROM ${orderSupportRequests} WHERE ${openRequestCondition(orderId)})`,
    noOpenOrderHoldCondition(orderId),
)!;

/**
 * Refuses a run of which some order would be left as it is, or that one request
 * (`perRequest` orders) would not record whole, so the count and total somebody
 * approves are what gets recorded. Writes nothing.
 */
export async function prepareCashForOrders(db: Database, entries: readonly CashRunEntry[], perRequest: number): Promise<void> {
    if (entries.length > perRequest) {
        throw new ValidationError(`One approval records at most ${perRequest} ${perRequest === 1 ? "order" : "orders"} here. Ask for ${perRequest} at a time.`, { maxOrders: perRequest });
    }
    const problems: Array<{ orderId: string; orderNumber: number | null; code: CashRunRefusal }> = [];
    for (const entry of entries) {
        const order = await readOrder(db, entry.orderId);
        const verdict = judge(entry, order);
        if (verdict?.code) problems.push({ orderId: entry.orderId, orderNumber: verdict.orderNumber, code: verdict.code });
    }
    if (problems.length === 0) return;
    const named = problems.slice(0, 10).map((problem) => `${problem.orderNumber ? `#${problem.orderNumber}` : problem.orderId}: ${SENTENCES[problem.code]}`);
    throw new ValidationError(`Leave these orders out, then ask again. ${named.join(" ")}`, { orders: problems });
}

async function recordOne(db: Database, entry: CashRunEntry, context: { collectedBy: string; actorId: string | null }): Promise<CashRunResult> {
    const order = await readOrder(db, entry.orderId);
    const verdict = judge(entry, order);
    if (verdict || !order) return verdict ?? refused(entry, null, "order_gone");
    try {
        const written = await processCodAction(db, entry.orderId, {
            action: "collected",
            collectedBy: context.collectedBy,
            collectedAmountMinor: entry.amountMinor,
        }, { actorId: context.actorId, expectedVersion: order.version, onlyWhile: nothingOpen(entry.orderId) });
        return result(entry, order, {
            outcome: "recorded",
            amountMinor: entry.amountMinor,
            outboxIds: written.outboxIds,
            handOver: Boolean(order.autoLines),
        });
    } catch (error) {
        // Somebody else may have recorded it a moment ago: the record says.
        const now = await readOrder(db, entry.orderId);
        if (now?.codStatus === "collected") return alreadyRecorded(entry, now);
        if (error instanceof AppError && error.status === 409) return refused(entry, order, "order_changed");
        if (error instanceof AppError && error.status < 500) return refused(entry, order, "failed", { error: error.message });
        console.error(`[cash-run] order ${entry.orderId} was not recorded`, error);
        return refused(entry, order, "failed");
    }
}

/**
 * Records the cash of each order, one at a time: one order's refusal or failure
 * never stops another, and a repeat records nothing twice.
 */
export async function recordCashForOrders(
    db: Database,
    entries: readonly CashRunEntry[],
    context: { collectedBy: string; actorId: string | null },
): Promise<CashRunResult[]> {
    const results: CashRunResult[] = [];
    for (const entry of entries) {
        try {
            results.push(await recordOne(db, entry, context));
        } catch (error) {
            console.error(`[cash-run] order ${entry.orderId} could not be read`, error);
            results.push(refused(entry, null, "failed"));
        }
    }
    return results;
}
