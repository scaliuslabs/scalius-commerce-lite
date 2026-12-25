// Retention of the per-order history that only grows: checkout idempotency
// rows, order receipt proofs, sent notifications with their delivery
// receipts, courier updates and finished review requests. small capacity caps a D1 database at 500 MB, so each is deleted once
// every window that reads it has closed. Each statement walks an index range
// that starts at the oldest expired row and stops at its limit, so a run
// reads about the rows it deletes, never the store's history.
import { and, asc, eq, inArray, like, lt, notInArray, sql, type SQLWrapper } from "drizzle-orm";
import { courierReportLanding, SETTLED_SHIPMENT_STATUSES } from "@scalius/shared/shipment-state";
import { safeBatch, type Database } from "@scalius/database/client";
import {
    checkoutAttempts,
    deliveryShipments,
    notificationDeliveryReceipts,
    notificationOutbox,
    orderReceipts,
    orderReviewRequests,
    orders,
    webhookEvents,
} from "@scalius/database/schema";

const DAY = 86_400;

/**
 * How long each row outlives the windows that read it.
 *
 * - A checkout attempt is the request key's replay answer and the
 *   checkout-token receipt fallback (7 days, ORDER_RECEIPT_TOKEN_TTL_SECONDS);
 *   the storefront keeps a checkout for at most 7 days (hosted payment
 *   recovery). 30 days after its order is four times the longest of those, so
 *   a request key never replays into a second order.
 * - A receipt proof is dead at `expires_at` (every reader refuses it); one
 *   more day keeps a clock-skewed reader honest.
 * - A sent or dead-lettered notification's `dedupe_key` stops a second send of
 *   the same fact. Retries end within hours (8 attempts, at most an hour
 *   apart), payment webhooks and refund reconciliation within days; 180 days
 *   also keeps the order page's notification history for every order a
 *   merchant still handles.
 * - A sent message's delivery receipts say which channel took it and what its
 *   provider answered; retries end within hours. After 30 days the message
 *   keeps each customer channel's answer (`outcomes`) in their place.
 * - A courier update's row stops the same push from applying twice; couriers
 *   repeat one within days. The parcel keeps its status. The updates that say
 *   how a parcel ended stay with the order: a card dispute can come months
 *   later, and they are the proof of delivery.
 * - A queued or skipped review request is the one request its order gets (a
 *   later delivery of the same order adds none while it exists): kept a year.
 */
export const ORDER_HISTORY_RETENTION_DAYS = {
    checkoutAttempts: 30,
    receiptsAfterExpiry: 1,
    notifications: 180,
    notificationReceipts: 30,
    courierUpdates: 90,
    reviewRequests: 365,
} as const;

/**
 * Rows of each table one run deletes at most (standard capacity; small capacity scales it to 70).
 * The job runs about 65 times a day at small capacity, and while both kinds of pass have
 * work they take turns, so a table can lose about 2,200 rows a day: more than the
 * notifications (the busiest table) of the small capacity order ceiling. Small capacity also caps the rows deleted a day
 * (`storeLimits().maintenance.retentionRowsPerDay`, `orderHistoryDailyAllowance`),
 * so catching up on a long history takes a bounded share of the day's writes
 * (scripts/capacity-budget.test.mjs, apps/api/src/sweep-rows-read.test.ts).
 * Every delete is one statement of the job's one batch.
 */
export const ORDER_HISTORY_RETENTION_LIMIT = 350;

const FINISHED_NOTIFICATION_STATUSES = ["sent", "dead_lettered"] as const;
/** Courier updates kept as long as their order: how the parcel ended, and that it turned back (one that arrives again would turn a delivered parcel back). */
const KEPT_COURIER_UPDATES = [...SETTLED_SHIPMENT_STATUSES, "returning"].map((status) => `courier.${status}`);
/**
 * Parcels whose open updates may be forgotten: one that arrives again is only
 * recorded. An open parcel, or a cancelled booking (its rider may still pick
 * it up), would move by it, so theirs stay and answer it as a duplicate.
 */
const ENDED_SHIPMENT_STATUSES = SETTLED_SHIPMENT_STATUSES.filter((status) => courierReportLanding(status, "in_transit", true).outcome === "record");
const FINISHED_REVIEW_REQUEST_STATUSES = ["queued", "skipped"] as const;

export interface OrderHistoryRetentionResult {
    checkoutAttempts: number;
    receipts: number;
    notifications: number;
    reviewRequests: number;
    notificationReceipts: number;
    courierUpdates: number;
    /** Each walk's position (`<time>:<id>` of the last row passed): pass them back next run. */
    cursors: OrderHistoryCursors;
}

/** The tables whose expired rows are not all deleted, so each is walked once instead of read again every run. */
export type OrderHistoryCursors = Record<"checkoutAttempts" | "notificationReceipts" | "courierUpdates", string | null>;

/** The rows after a walk's position and before its window ends: the range on `at` drives the index, `id` splits a tie. */
function walkCondition(at: SQLWrapper, id: SQLWrapper, cursor: string | null | undefined, before: number) {
    const [afterAt, afterId = ""] = (cursor ?? "").split(/:(.*)/s);
    const parsed = Number(afterAt);
    const from = Number.isSafeInteger(parsed) && parsed > 0 ? parsed : 0;
    return and(sql`${at} >= ${from}`, sql`(${at} > ${from} OR ${id} > ${afterId})`, sql`${at} < ${before}`);
}

function walkedTo(page: unknown, cursor: string | null | undefined): string | null {
    const last = (page as Array<{ id: string; at: number }>).at(-1);
    return last ? `${Number(last.at)}:${last.id}` : cursor ?? null;
}

const NOTHING_DELETED = { checkoutAttempts: 0, receipts: 0, notifications: 0, reviewRequests: 0, notificationReceipts: 0, courierUpdates: 0 };

type PassOptions = { nowSeconds: number; limit: number; cursors?: Partial<Record<keyof OrderHistoryCursors, string | null>> };
type PassResult = OrderHistoryRetentionResult & {
    /** Whether a walk filled its page, so more may be waiting. */
    more: boolean;
};

/**
 * One bounded retention pass, one D1 round trip of five statements. Sent
 * messages' delivery receipts and courier updates (`walks`) have passes of
 * their own: a day's worth is a pass or two on most stores, so every other
 * pass asks nothing about them. The other tables go in the ordinary pass.
 */
export function pruneOrderHistory(db: Database, options: PassOptions & { walks?: boolean }): Promise<PassResult> {
    return options.walks ? pruneMessageAndCourierRows(db, options) : pruneCheckoutAndMessageRows(db, options);
}

/**
 * Checkout attempts carry no time index of their own: they commit in their
 * order's batch, so the pass walks orders by (`created_at`, `id`) from its
 * cursor and deletes the attempts of the orders it passes (by `order_id`);
 * orders sharing a second are never skipped.
 */
async function pruneCheckoutAndMessageRows(
    db: Database,
    options: PassOptions,
): Promise<PassResult> {
    const limit = Math.max(1, Math.floor(options.limit));
    const now = Math.floor(options.nowSeconds);
    const { cursors = {} } = options;
    const notificationCutoff = now - ORDER_HISTORY_RETENTION_DAYS.notifications * DAY;

    // Each walk's page twice in one batch (one transaction): read, then its rows deleted.
    const pageWhere = walkCondition(orders.createdAt, orders.id, cursors.checkoutAttempts, now - ORDER_HISTORY_RETENTION_DAYS.checkoutAttempts * DAY);

    const [page, attempts, receipts, notifications, reviewRequests] = await safeBatch(db, [
        db.select({ id: orders.id, at: sql<number>`${orders.createdAt}`.as("walked_at") })
            .from(orders).where(pageWhere).orderBy(asc(orders.createdAt), asc(orders.id)).limit(limit),
        db.delete(checkoutAttempts)
            .where(inArray(checkoutAttempts.orderId, db.select({ id: orders.id })
                .from(orders).where(pageWhere).orderBy(asc(orders.createdAt), asc(orders.id)).limit(limit)))
            .returning({ id: checkoutAttempts.id }),
        db.delete(orderReceipts)
            .where(inArray(orderReceipts.tokenHash, db.select({ tokenHash: orderReceipts.tokenHash }).from(orderReceipts)
                .where(and(
                    inArray(orderReceipts.status, ["active", "cancelled"]),
                    lt(orderReceipts.expiresAt, now - ORDER_HISTORY_RETENTION_DAYS.receiptsAfterExpiry * DAY),
                ))
                .limit(limit)))
            .returning({ tokenHash: orderReceipts.tokenHash }),
        db.delete(notificationOutbox)
            .where(inArray(notificationOutbox.id, db.select({ id: notificationOutbox.id }).from(notificationOutbox)
                .where(and(
                    inArray(notificationOutbox.status, [...FINISHED_NOTIFICATION_STATUSES]),
                    lt(notificationOutbox.nextAttemptAt, notificationCutoff),
                    lt(notificationOutbox.createdAt, notificationCutoff),
                ))
                .limit(limit)))
            .returning({ id: notificationOutbox.id }),
        db.delete(orderReviewRequests)
            .where(inArray(orderReviewRequests.orderId, db.select({ orderId: orderReviewRequests.orderId }).from(orderReviewRequests)
                .where(and(
                    inArray(orderReviewRequests.status, [...FINISHED_REVIEW_REQUEST_STATUSES]),
                    lt(orderReviewRequests.deliveredAt, now - ORDER_HISTORY_RETENTION_DAYS.reviewRequests * DAY),
                ))
                .limit(limit)))
            .returning({ orderId: orderReviewRequests.orderId }),
    ] as const);

    return {
        ...NOTHING_DELETED,
        checkoutAttempts: (attempts as unknown[]).length,
        receipts: (receipts as unknown[]).length,
        notifications: (notifications as unknown[]).length,
        reviewRequests: (reviewRequests as unknown[]).length,
        cursors: cursorsWith(cursors, { checkoutAttempts: walkedTo(page, cursors.checkoutAttempts) }),
        more: (page as unknown[]).length === limit,
    };
}

function cursorsWith(cursors: PassOptions["cursors"], moved: Partial<OrderHistoryCursors>): OrderHistoryCursors {
    const { checkoutAttempts = null, notificationReceipts = null, courierUpdates = null } = cursors ?? {};
    return { checkoutAttempts, notificationReceipts, courierUpdates, ...moved };
}

/** Sent messages from their cursor, keeping each one's outcomes in place of its receipts, and courier updates from theirs. */
async function pruneMessageAndCourierRows(db: Database, options: PassOptions): Promise<PassResult> {
    const limit = Math.max(1, Math.floor(options.limit));
    const now = Math.floor(options.nowSeconds);
    const { cursors = {} } = options;
    const messageWhere = and(
        eq(notificationOutbox.status, "sent"),
        walkCondition(notificationOutbox.nextAttemptAt, notificationOutbox.id, cursors.notificationReceipts, now - ORDER_HISTORY_RETENTION_DAYS.notificationReceipts * DAY),
    );
    const messages = () => db.select({ id: notificationOutbox.id }).from(notificationOutbox).where(messageWhere)
        .orderBy(asc(notificationOutbox.nextAttemptAt), asc(notificationOutbox.id)).limit(limit);
    const updateWhere = and(
        eq(webhookEvents.status, "processed"),
        walkCondition(webhookEvents.processedAt, webhookEvents.id, cursors.courierUpdates, now - ORDER_HISTORY_RETENTION_DAYS.courierUpdates * DAY),
    );
    // Each walk's page twice in one batch (one transaction): read, then its rows deleted.
    const [messagePage, , notificationReceipts, updatePage, courierUpdates] = await safeBatch(db, [
        db.select({ id: notificationOutbox.id, at: sql<number>`${notificationOutbox.nextAttemptAt}`.as("walked_at") })
            .from(notificationOutbox).where(messageWhere).orderBy(asc(notificationOutbox.nextAttemptAt), asc(notificationOutbox.id)).limit(limit),
        // The order page still says which channel took the message, or why none did.
        db.update(notificationOutbox).set({
            outcomes: sql`(SELECT json_group_array(json_object('channel', receipt.channel, 'status', receipt.status,
                'error', substr(COALESCE(receipt.last_error, receipt.provider_status), 1, 120)))
                FROM ${notificationDeliveryReceipts} AS receipt
                WHERE receipt.outbox_id = ${notificationOutbox.id} AND receipt.channel <> 'push')`,
        }).where(and(inArray(notificationOutbox.id, messages()), eq(notificationOutbox.subjectType, "order"))),
        db.delete(notificationDeliveryReceipts)
            .where(inArray(notificationDeliveryReceipts.outboxId, messages()))
            .returning({ id: notificationDeliveryReceipts.id }),
        db.select({ id: webhookEvents.id, at: sql<number>`${webhookEvents.processedAt}`.as("walked_at") })
            .from(webhookEvents).where(updateWhere).orderBy(asc(webhookEvents.processedAt), asc(webhookEvents.id)).limit(limit),
        db.delete(webhookEvents)
            .where(and(
                inArray(webhookEvents.id, db.select({ id: webhookEvents.id }).from(webhookEvents).where(updateWhere)
                    .orderBy(asc(webhookEvents.processedAt), asc(webhookEvents.id)).limit(limit)),
                like(webhookEvents.eventType, "courier.%"),
                notInArray(webhookEvents.eventType, KEPT_COURIER_UPDATES),
                sql`NOT EXISTS (SELECT 1 FROM ${deliveryShipments} AS parcel
                    WHERE parcel.order_id = ${webhookEvents.orderId} AND ${notInArray(sql`parcel.status`, ENDED_SHIPMENT_STATUSES)})`,
            ))
            .returning({ id: webhookEvents.id }),
    ] as const);

    return {
        ...NOTHING_DELETED,
        notificationReceipts: (notificationReceipts as unknown[]).length,
        courierUpdates: (courierUpdates as unknown[]).length,
        cursors: cursorsWith(cursors, {
            notificationReceipts: walkedTo(messagePage, cursors.notificationReceipts),
            courierUpdates: walkedTo(updatePage, cursors.courierUpdates),
        }),
        more: (messagePage as unknown[]).length === limit || (updatePage as unknown[]).length === limit,
    };
}

/** Rows one pass deletes. */
export function orderHistoryRowsDeleted(result: OrderHistoryRetentionResult): number {
    return result.checkoutAttempts + result.receipts + result.notifications + result.reviewRequests
        + result.notificationReceipts + result.courierUpdates;
}

/** The most rows a pass deletes per row of its limit: a notification may take four delivery receipts with it. */
const ROWS_PER_LIMIT = 8;

/**
 * A pass's per-table limit under a daily allowance of deleted rows (`rowsPerDay`,
 * from the capacity): what is left of today's allowance (the saved `day`
 * and `spent`), split so a full pass cannot overshoot it. Zero: today's share
 * is spent, the pass waits for tomorrow.
 */
export function orderHistoryDailyAllowance(input: {
    nowSeconds: number;
    rowsPerDay: number;
    limit: number;
    saved: { day?: string | null; spent?: string | null };
}): { limit: number; day: number; spent: number } {
    const day = Math.floor(input.nowSeconds / DAY);
    const spent = Number(input.saved.day) === day ? Math.max(0, Number(input.saved.spent) || 0) : 0;
    const left = input.rowsPerDay - spent;
    const limit = Number.isFinite(left)
        ? Math.max(0, Math.min(input.limit, Math.floor(left / ROWS_PER_LIMIT)))
        : input.limit;
    return { limit, day, spent };
}
