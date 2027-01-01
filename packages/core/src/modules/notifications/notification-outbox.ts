// Generic notification outbox (Wave A §10). One row per notification, keyed by
// subject (an order, a conversation) and audience, written in the same batch
// as the fact it announces or right after it. The API sends a committed row
// right after the write (`NotificationSender`, by id) and its scheduled drain
// sends every due row; recipients and message text are resolved at send time,
// so no contact, message body or code ever sits in an outbox row.
//
//   pending ──claim──▶ processing ──▶ sent
//      ▲                    │
//      └── failed ◀─────────┤ (backoff in next_attempt_at)
//                           └──▶ dead_lettered (8 attempts, or nothing it can send)
//
// A row whose channel is blocked goes back to `pending` with no next attempt
// and waits there (held-notifications.ts).
//
// The messages of one order go in the order they happened: a row is not
// claimed while an earlier one of its order is still to be sent
// (`nothingEarlierOpen`); the sender takes that one first.

import { safeBatch, type Database } from "@scalius/database/client";
import { notificationOutbox, type NotificationOutboxStatus } from "@scalius/database/schema";
import { and, asc, eq, or, sql, type SQL } from "drizzle-orm";
import { inJsonArray } from "../../utils/in-json-array";
import { insertSelectColumns } from "../../utils/json-row-set";
import { leasedQueue, NEVER_DUE } from "../../utils/leased-queue";
import { qualifiedColumn } from "../../utils/qualified-column";
import { containsText } from "../../utils/text-match";
import { resetRetryableNotificationDeliveryReceipts } from "./order-notification-delivery-receipts";
import type {
    NotificationAudience,
    NotificationSubjectType,
    OutboxNotificationType,
} from "./notification-types";
import { timeId } from "../../utils/time-id";

export type { NotificationOutboxStatus };

/**
 * Sends committed outbox rows by id, off the response path (the API's
 * background drain). It never throws into the caller: a row it could not send
 * stays due for the scheduled drain.
 */
export type NotificationSender = (outboxIds: readonly string[]) => Promise<void>;

/** Small, id-shaped facts a sender needs; never contacts, bodies, codes or tokens. */
export type NotificationData = Record<string, string | number | boolean | null>;

export interface NotificationInput {
    subjectType: NotificationSubjectType;
    subjectId: string;
    audience: NotificationAudience;
    notificationType: OutboxNotificationType;
    dedupeKey: string;
    source: string;
    data?: Record<string, unknown>;
    /**
     * Epoch seconds before which the row is not sent (a review request days
     * after delivery). It becomes the row's `next_attempt_at`, so no drain
     * picks the row before it is due.
     */
    notBefore?: number;
}

/** What the outbox row stores as its payload. */
export interface NotificationPayload {
    notificationType: OutboxNotificationType;
    data?: NotificationData;
    /** The blocked channels the row waited for (its `last_error` says them only while it waits). */
    held?: string[];
}

type NotificationSendSkipReason =
    | "no_sender"
    | "already_sent"
    | "already_retryable"
    | "not_sent"
    | "busy"
    | "missing";

export interface RecordNotificationResult {
    outboxId: string;
    dedupeKey: string;
    created: boolean;
    /** Handed to the sender now; otherwise the scheduled drain sends it when due. */
    enqueued: boolean;
    skippedReason?: NotificationSendSkipReason;
    /** Not sent yet: the row is due at this epoch second and the scheduled drain sends it. */
    scheduledFor?: number;
}

export interface ClaimedNotificationOutbox {
    claimed: true;
    outboxId: string;
    claimId: string;
    attempts: number;
    dedupeKey: string;
    // Stored subjects may outlive a sender; dispatch dead-letters unsupported ones.
    subjectType: typeof notificationOutbox.$inferSelect.subjectType;
    subjectId: string;
    audience: NotificationAudience;
    notificationType: OutboxNotificationType;
    data: NotificationData;
    /** What wrote the row. */
    source: string;
    /** Epoch second the row was written. */
    createdAt: number;
    /** Set when the row waited for a blocked channel: since when, and which channels. */
    held: { since: number; channels: string[] } | null;
}

export type NotificationOutboxRow = typeof notificationOutbox.$inferSelect;
export type NotificationOutboxInsert = typeof notificationOutbox.$inferInsert;

/** The notification outbox on the queue kernel (utils/leased-queue.ts). */
export const NOTIFICATION_QUEUE = leasedQueue(notificationOutbox, {
    name: "notification",
    states: { waiting: "pending", running: "processing", retrying: "failed", done: "sent", givenUp: "dead_lettered" },
    base: "ono",
    /**
     * Every provider call has a deadline (integrations/provider-fetch.ts, at
     * most 20 s), so one row's sends end well inside two minutes, or its
     * invocation was cut off and the retry should not wait longer than this.
     */
    leaseSeconds: 2 * 60,
    maxAttempts: 8,
    /** A minute doubling, at most an hour. */
    backoff: [60, 120, 240, 480, 960, 1_920, 3_600],
    doneAt: "sentAt",
    errorLength: 500,
    capReason: "notification_attempt_limit_reached",
    // The claim reads which channels a held row waited for.
    requeues: true,
    holds: true,
    staffRetry: true,
});

/** Due rows one drain may list. */
const MAX_FLUSH_LIMIT = 200;

/**
 * Keys that could carry a contact, a message body or a secret. They are
 * dropped from every payload (C6): the sender reads the live row instead.
 */
const FORBIDDEN_DATA_KEY = /(email|phone|name|body|message|text|note|reason|address|code|token|secret|password|identifier|recipient|contact)/i;
const DATA_KEY_SHAPE = /^[A-Za-z][A-Za-z0-9_]{0,40}$/;
const MAX_DATA_KEYS = 12;
const MAX_DATA_STRING_LENGTH = 200;

/** Keeps only short primitive facts under safe keys. */
export function sanitizeNotificationData(data: Record<string, unknown> | undefined): NotificationData | undefined {
    if (!data || typeof data !== "object") return undefined;
    const result: NotificationData = {};
    let kept = 0;
    for (const [key, value] of Object.entries(data)) {
        if (kept >= MAX_DATA_KEYS) break;
        if (!DATA_KEY_SHAPE.test(key) || FORBIDDEN_DATA_KEY.test(key)) continue;
        if (value === null || typeof value === "boolean") {
            result[key] = value;
        } else if (typeof value === "number") {
            if (!Number.isFinite(value)) continue;
            result[key] = value;
        } else if (typeof value === "string") {
            if (value.length > MAX_DATA_STRING_LENGTH) continue;
            result[key] = value;
        } else {
            continue;
        }
        kept += 1;
    }
    return kept > 0 ? result : undefined;
}

export function serializeNotificationPayload(input: Pick<NotificationInput, "notificationType" | "data">, held?: string[]): string {
    const data = sanitizeNotificationData(input.data);
    const payload: NotificationPayload = { notificationType: input.notificationType, ...(data ? { data } : {}), ...(held?.length ? { held } : {}) };
    return JSON.stringify(payload);
}

export function parseNotificationPayload(payload: string, fallbackType: string): NotificationPayload {
    let parsed: unknown;
    try {
        parsed = JSON.parse(payload);
    } catch {
        parsed = {};
    }
    const record = parsed && typeof parsed === "object" ? parsed as Record<string, unknown> : {};
    const notificationType = (typeof record.notificationType === "string" ? record.notificationType : fallbackType) as OutboxNotificationType;
    const data = sanitizeNotificationData(record.data as Record<string, unknown> | undefined);
    const held = Array.isArray(record.held) ? record.held.filter((channel): channel is string => typeof channel === "string") : [];
    return { notificationType, ...(data ? { data } : {}), ...(held.length > 0 ? { held } : {}) };
}

/** The row's first due time: now, or the scheduled `notBefore` when later. */
function firstAttemptAt(input: Pick<NotificationInput, "notBefore">, now: number): number {
    const dueNow = Math.max(0, now - 1);
    const notBefore = input.notBefore;
    return typeof notBefore === "number" && Number.isSafeInteger(notBefore) && notBefore > dueNow ? notBefore : dueNow;
}

/** The future epoch second the row is scheduled for, or null when it is due now. */
function scheduledLaterAt(input: Pick<NotificationInput, "notBefore">): number | null {
    const now = Math.floor(Date.now() / 1000);
    const due = firstAttemptAt(input, now);
    return due > now ? due : null;
}

/** Insert values for an outbox row; safe inside a caller's batch. */
export function createNotificationOutboxInsertValues(input: NotificationInput): NotificationOutboxInsert {
    const now = Math.floor(Date.now() / 1000);
    return {
        id: createNotificationOutboxId(),
        dedupeKey: input.dedupeKey,
        subjectType: input.subjectType,
        subjectId: input.subjectId,
        orderId: input.subjectType === "order" ? input.subjectId : null,
        conversationId: input.subjectType === "conversation" ? input.subjectId : null,
        audience: input.audience,
        notificationType: input.notificationType,
        source: input.source,
        payload: serializeNotificationPayload(input),
        status: "pending",
        attempts: 0,
        nextAttemptAt: firstAttemptAt(input, now),
        createdAt: now,
        updatedAt: now,
    };
}

/** An outbox insert that keeps an existing row with the same dedupe key. */
export function buildNotificationOutboxInsert(db: Database, input: NotificationInput) {
    const values = createNotificationOutboxInsertValues(input);
    return {
        outboxId: String(values.id),
        statement: db.insert(notificationOutbox).values(values).onConflictDoNothing({ target: notificationOutbox.dedupeKey }),
    };
}

/**
 * The same insert, written only when `landed` holds once the batch's earlier
 * statements ran (the fact it announces took effect): a command that may or
 * may not change its row puts the message in the same batch as the change.
 * An existing row with the same dedupe key is kept.
 */
export function buildNotificationOutboxInsertWhen(db: Database, input: NotificationInput, landed: SQL) {
    const values = createNotificationOutboxInsertValues(input);
    const given = Object.fromEntries(Object.entries(values).map(([key, value]) => [key, sql`${value}`]));
    return {
        outboxId: String(values.id),
        statement: db.insert(notificationOutbox)
            .select(sql`SELECT ${insertSelectColumns(notificationOutbox, given)} WHERE ${landed}`)
            .onConflictDoNothing({ target: notificationOutbox.dedupeKey }),
    };
}

/** Records the row (idempotent by dedupe key), then hands it to the sender when it is due now. */
export async function recordAndSendNotification(options: {
    db: Database;
    send: NotificationSender | undefined;
    notification: NotificationInput;
}): Promise<RecordNotificationResult> {
    const recorded = await recordNotificationOutbox(options.db, options.notification);
    const base = { outboxId: recorded.row.id, dedupeKey: recorded.row.dedupeKey, created: recorded.created };

    // A scheduled row waits for the drain that finds it due.
    const scheduledFor = scheduledLaterAt(options.notification);
    if (scheduledFor !== null) return { ...base, enqueued: false, scheduledFor };
    if (recorded.row.status === "sent") return { ...base, enqueued: false, skippedReason: "already_sent" };
    if (recorded.row.status !== "pending" && recorded.row.status !== "failed") return { ...base, enqueued: false, skippedReason: "busy" };
    if (!options.send) return { ...base, enqueued: false, skippedReason: "no_sender" };
    await options.send([recorded.row.id]);
    return { ...base, enqueued: true };
}

/** Due rows (pending/failed past their time, expired leases), oldest first: the ids a drain sends next. */
export async function listDueNotificationOutbox(db: Database, limit: number): Promise<string[]> {
    const rows = await db
        .select({ id: notificationOutbox.id })
        .from(notificationOutbox)
        .where(or(...NOTIFICATION_QUEUE.dueBranches()))
        .orderBy(asc(notificationOutbox.nextAttemptAt), asc(notificationOutbox.createdAt))
        .limit(Math.max(1, Math.min(limit, MAX_FLUSH_LIMIT)))
        .all();
    return rows.map((row) => row.id);
}

/**
 * Whether a row is due, or waits for a blocked channel (the drain asks
 * whether it may go): one bounded index probe each (the scheduled drain runs
 * only when one finds a row).
 */
export function notificationOutboxDueProbes(db: Database) {
    return [...NOTIFICATION_QUEUE.dueBranches(), heldNotifications()].map((where) =>
        db.select({ id: notificationOutbox.id }).from(notificationOutbox).where(where).limit(1));
}

/**
 * `earlier` is a message to the buyer of the same order as `row`, written
 * before it and still to be sent. One never tried and not due yet (a review
 * request days ahead) is not: it is news of its own time. Rows of one second
 * are told apart by their ids, which sort by time.
 */
const earlierOpen = (row: Record<"orderId" | "createdAt" | "id", SQL>): SQL => sql`earlier.order_id = ${row.orderId} AND earlier.audience = 'customer'
    AND earlier.status IN ('pending', 'processing', 'failed')
    AND (earlier.created_at < ${row.createdAt} OR (earlier.created_at = ${row.createdAt} AND earlier.id < ${row.id}))
    AND NOT (earlier.status = 'pending' AND earlier.next_attempt_at > unixepoch() AND earlier.queued_at IS NULL)`;

/** No earlier message of the row's order is still to be sent, but those of `tried`. */
function nothingEarlierOpen(tried: readonly string[]): SQL {
    const row = { orderId: qualifiedColumn(notificationOutbox.orderId), createdAt: qualifiedColumn(notificationOutbox.createdAt), id: qualifiedColumn(notificationOutbox.id) };
    return sql`(${qualifiedColumn(notificationOutbox.audience)} <> 'customer' OR NOT EXISTS (
        SELECT 1 FROM ${notificationOutbox} AS earlier WHERE ${earlierOpen(row)}${tried.length > 0 ? sql` AND NOT (${inJsonArray(sql`earlier.id`, tried)})` : sql``}))`;
}

/** The messages that go before this one, oldest first; `running`: another worker is sending it now. */
export async function listEarlierNotifications(db: Database, outboxId: string): Promise<Array<{ id: string; due: boolean; running: boolean }>> {
    const rows = await db.all<{ id: string; due: number; running: number }>(sql`
        SELECT earlier.id AS id,
            CASE WHEN earlier.status <> 'processing' AND earlier.next_attempt_at <= unixepoch() THEN 1 ELSE 0 END AS due,
            CASE WHEN earlier.status = 'processing' AND earlier.claim_expires_at > unixepoch() THEN 1 ELSE 0 END AS running
        FROM ${notificationOutbox} AS mine INNER JOIN ${notificationOutbox} AS earlier
            ON ${earlierOpen({ orderId: sql`mine.order_id`, createdAt: sql`mine.created_at`, id: sql`mine.id` })}
        WHERE mine.id = ${outboxId}
        ORDER BY earlier.created_at, earlier.id`);
    return rows.map((row) => ({ id: row.id, due: Number(row.due) === 1, running: Number(row.running) === 1 }));
}

/**
 * Makes a waiting message due now, whatever it waited for: a later one of its
 * order is about to go, so this one goes first or is found out of date.
 */
export async function tryNotificationNow(db: Database, outboxId: string): Promise<void> {
    await safeBatch(db, [
        NOTIFICATION_QUEUE.requeue(db, eq(notificationOutbox.id, outboxId), { nextAttemptAt: sql`unixepoch()` }),
        resetRetryableNotificationDeliveryReceipts(db, outboxId),
    ]);
}

/**
 * A drain's lease on one row; returns what the sender needs to resolve
 * recipients. A lapsed lease with every attempt used is dead-lettered
 * instead (utils/queue-claim.ts). Refused `earlier_first` while an earlier
 * message of its order is still to be sent, unless the sender `tried` it.
 */
export async function claimNotificationOutboxForProcessing(
    db: Database,
    outboxId: string,
    tried: readonly string[] = [],
): Promise<ClaimedNotificationOutbox | { claimed: false; reason: "already_sent" | "busy" | "missing" | "dead_lettered" | "earlier_first" }> {
    // One row at a time, always: its runner dies only with it.
    const rows = await NOTIFICATION_QUEUE.claim(db, and(eq(notificationOutbox.id, outboxId), nothingEarlierOpen(tried))!, { alone: true })
        .returning({
            id: notificationOutbox.id,
            dedupeKey: notificationOutbox.dedupeKey,
            claimId: notificationOutbox.claimId,
            status: notificationOutbox.status,
            attempts: notificationOutbox.attempts,
            subjectType: notificationOutbox.subjectType,
            subjectId: notificationOutbox.subjectId,
            audience: notificationOutbox.audience,
            notificationType: notificationOutbox.notificationType,
            payload: notificationOutbox.payload,
            source: notificationOutbox.source,
            createdAt: notificationOutbox.createdAt,
            heldAt: notificationOutbox.heldAt,
        });

    const row = rows[0];
    if (row?.status === "dead_lettered") return { claimed: false, reason: "dead_lettered" };
    if (row) {
        const payload = parseNotificationPayload(row.payload, row.notificationType);
        return {
            claimed: true,
            outboxId: row.id,
            dedupeKey: row.dedupeKey,
            claimId: row.claimId!,
            attempts: row.attempts,
            subjectType: row.subjectType,
            subjectId: row.subjectId,
            audience: row.audience,
            notificationType: row.notificationType as OutboxNotificationType,
            data: payload.data ?? {},
            source: row.source,
            createdAt: Number(row.createdAt),
            held: row.heldAt === null ? null : { since: Number(row.heldAt), channels: payload.held ?? [] },
        };
    }

    const existing = await selectNotificationOutboxById(db, outboxId);
    if (!existing) return { claimed: false, reason: "missing" };
    if (existing.status === "sent") return { claimed: false, reason: "already_sent" };
    if (existing.status === "dead_lettered") return { claimed: false, reason: "dead_lettered" };
    const now = Math.floor(Date.now() / 1000);
    const due = existing.status === "processing" ? (existing.claimExpiresAt ?? 0) <= now : existing.nextAttemptAt <= now;
    return { claimed: false, reason: due && existing.orderId !== null ? "earlier_first" : "busy" };
}

export async function markNotificationOutboxSent(
    db: Database,
    outboxId: string,
    claimId: string,
): Promise<void> {
    // A send the next claim gave up while it was still running did go out: its success stands.
    await NOTIFICATION_QUEUE.finish(db, eq(notificationOutbox.id, outboxId), NOTIFICATION_QUEUE.heldBy(claimId));
}

/** Records a failed send: retried after the backoff (answers its seconds), or dead-lettered on its last attempt (null). */
export async function markNotificationOutboxProcessingFailed(
    db: Database,
    outboxId: string,
    claimId: string,
    attempts: number,
    error: unknown,
): Promise<number | null> {
    const { statement, retryInSeconds } = NOTIFICATION_QUEUE.fail(db, eq(notificationOutbox.id, outboxId), NOTIFICATION_QUEUE.heldBy(claimId), attempts, error);
    await statement;
    return retryInSeconds;
}

/**
 * A claimed row cannot go on these channels yet: it waits, its attempt given
 * back. A blocked one waits until `releaseHeldNotifications`; one that waits
 * for something else (an earlier message on the channel, its order's payment),
 * until `after`, when that is looked at again.
 */
export async function holdNotificationOutbox(
    db: Database,
    claim: Pick<ClaimedNotificationOutbox, "outboxId" | "claimId" | "notificationType" | "data">,
    channels: readonly string[],
    after: number | null = null,
): Promise<void> {
    const held = [...new Set(channels)];
    await NOTIFICATION_QUEUE.release(db, eq(notificationOutbox.id, claim.outboxId), NOTIFICATION_QUEUE.heldBy(claim.claimId), `${after === null ? "held" : "waits its turn"}: ${held.join(" ")}`, {
        delaySeconds: after === null ? null : after - Math.floor(Date.now() / 1000),
        waiting: true,
        set: { heldAt: sql`COALESCE(${notificationOutbox.heldAt}, unixepoch())`, payload: serializeNotificationPayload(claim, held) },
    });
}

/** The rows that wait for a blocked channel: one range of the due index, empty on a store with no block. */
export const heldNotifications = () => and(eq(notificationOutbox.status, "pending"), eq(notificationOutbox.nextAttemptAt, NEVER_DUE))!;

export const heldFor = (channel: string) => and(heldNotifications(), containsText(notificationOutbox.lastError, channel))!;

/** Makes held rows due now. */
export const releaseHeldNotifications = (db: Database, which: SQL) => NOTIFICATION_QUEUE.requeue(db, which, { nextAttemptAt: sql`unixepoch()` });

/** Gives up on a claimed row (nothing it can send): only while `claimId` still holds it. */
export async function markNotificationOutboxDeadLettered(options: {
    db: Database;
    outboxId: string;
    claimId: string;
    error: unknown;
}): Promise<{ marked: boolean }> {
    const rows = await NOTIFICATION_QUEUE.giveUp(options.db, eq(notificationOutbox.id, options.outboxId), NOTIFICATION_QUEUE.heldBy(options.claimId), options.error)
        .returning({ id: notificationOutbox.id });
    return { marked: rows.length > 0 };
}

export async function selectNotificationOutboxById(
    db: Database,
    outboxId: string,
): Promise<NotificationOutboxRow | undefined> {
    return await db
        .select()
        .from(notificationOutbox)
        .where(eq(notificationOutbox.id, outboxId))
        .get();
}

async function selectNotificationOutboxByDedupeKey(
    db: Database,
    dedupeKey: string,
): Promise<NotificationOutboxRow | undefined> {
    return await db
        .select()
        .from(notificationOutbox)
        .where(eq(notificationOutbox.dedupeKey, dedupeKey))
        .get();
}

async function recordNotificationOutbox(
    db: Database,
    input: NotificationInput,
): Promise<{ row: NotificationOutboxRow; created: boolean }> {
    const values = createNotificationOutboxInsertValues(input);

    try {
        await db.insert(notificationOutbox).values(values);
        return { row: valuesToRow(values), created: true };
    } catch (error) {
        const existing = await selectNotificationOutboxByDedupeKey(db, input.dedupeKey);
        if (!existing) throw error;

        if (NOTIFICATION_QUEUE.machine.can(existing.status, "requeue")) {
            await NOTIFICATION_QUEUE.requeue(db, eq(notificationOutbox.dedupeKey, input.dedupeKey), {
                notificationType: input.notificationType,
                source: input.source,
                payload: serializeNotificationPayload(input, parseNotificationPayload(existing.payload, existing.notificationType).held),
                nextAttemptAt: scheduledLaterAt(input) ?? sql`unixepoch()`,
            });
            const refreshed = await selectNotificationOutboxByDedupeKey(db, input.dedupeKey);
            return { row: refreshed ?? existing, created: false };
        }

        return { row: existing, created: false };
    }
}

function valuesToRow(values: NotificationOutboxInsert): NotificationOutboxRow {
    return {
        id: String(values.id),
        dedupeKey: String(values.dedupeKey),
        subjectType: values.subjectType,
        subjectId: String(values.subjectId),
        orderId: values.orderId ?? null,
        conversationId: values.conversationId ?? null,
        audience: values.audience,
        notificationType: String(values.notificationType),
        source: String(values.source),
        payload: String(values.payload),
        status: values.status ?? "pending",
        attempts: Number(values.attempts ?? 0),
        nextAttemptAt: 0,
        claimId: null,
        claimExpiresAt: null,
        lastError: null,
        heldAt: null,
        sentAt: null,
        outcomes: null,
        createdAt: 0,
        updatedAt: 0,
    };
}

/** Ids sort by the time they were made. One fixed by its order's placing (`ono_created_`) sorts before them all, one fixed by a payment or refund after. */
function createNotificationOutboxId(): string {
    return timeId("ono", crypto.randomUUID().replace(/-/g, ""));
}
