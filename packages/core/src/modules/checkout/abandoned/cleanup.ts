import { and, asc, isNull, lte, sql, type SQL } from "drizzle-orm";
import { safeBatch, type Database } from "@scalius/database/client";
import { abandonedCheckouts, agentStorefrontContexts, checkoutAttempts } from "@scalius/database/schema";
import { isOnlinePaymentMethod } from "../../payments";
import { inJsonArray } from "../../../utils/in-json-array";
import { checkoutAttemptRequestKey } from "../attempts";

export const DEFAULT_ABANDONED_CHECKOUT_RETENTION_DAYS = 30;
export const DEFAULT_EMPTY_ABANDONED_CHECKOUT_MAX_AGE_MINUTES = 60;
export const ABANDONED_CHECKOUT_IDLE_MINUTES = 60;
export const DEFAULT_ABANDONED_CHECKOUT_CLEANUP_LIMIT = 100;
export const MAX_ABANDONED_CHECKOUT_CLEANUP_LIMIT = 500;

export interface AbandonedCheckoutCleanupOptions {
    retentionDays?: number;
    emptyMaxAgeMinutes?: number;
    limit?: number;
    /** Also trims the carts nobody ordered to this many bytes (`trimUnorderedCarts`). */
    keepBytes?: number;
}

export interface AbandonedCheckoutCleanupResult {
    scannedExpired: number;
    deletedExpired: number;
    scannedEmpty: number;
    deletedEmpty: number;
    limit: number;
    hasMore: boolean;
}

interface AbandonedCheckoutEmptyCandidate {
    id: string;
    checkoutData: string;
    customerPhone: string | null;
}

function normalizeInteger(value: number | undefined, fallback: number, max: number): number {
    if (value === undefined || !Number.isFinite(value)) return fallback;
    return Math.max(1, Math.min(max, Math.floor(value)));
}

function normalizePositiveNumber(value: number | undefined, fallback: number): number {
    if (value === undefined || !Number.isFinite(value)) return fallback;
    return Math.max(1, value);
}

export function isAbandonedCheckoutEmpty(checkout: {
    checkoutData: string;
    customerPhone: string | null;
}): boolean {
    if (checkout.customerPhone) return false;

    try {
        const data = JSON.parse(checkout.checkoutData);
        const items = data?.cart?.items;
        const customerInfo = data?.customerInfo && typeof data.customerInfo === "object"
            ? data.customerInfo
            : {};

        const hasItems = Array.isArray(items) && items.length > 0;
        const hasCustomerInfo = [
            ...Object.values(customerInfo),
            data?.customerName,
            data?.customerPhone,
            data?.customerEmail,
            data?.shippingAddress,
            data?.notes,
        ].some((value) => typeof value === "string" && value.trim().length > 0);

        const isHostedPaymentArchive =
            typeof data?.id === "string"
            && isOnlinePaymentMethod(data?.paymentMethod)
            && ["unpaid", "failed"].includes(data?.paymentStatus);

        return !hasItems && !hasCustomerInfo && !isHostedPaymentArchive;
    } catch {
        return true;
    }
}

/** What a kept cart weighs beside its text: its other columns and index entries. */
const CART_ROW_BYTES = 512;

/**
 * Bounds what carts nobody ordered take in the store's database: past
 * `keepBytes` the largest go, so made-up full carts go before any ordinary
 * one. The details typed at checkout and the browsers' carts each keep that
 * much. A browser whose cart went puts it back with its next save.
 */
function trimUnorderedCarts(db: Database, keepBytes: number) {
    // The ids of the largest rows `kept` names, until what stays fits.
    const tooMuch = (table: SQL, text: SQL, kept: SQL) => sql`(
        SELECT id FROM (
            SELECT id, bytes,
                SUM(bytes) OVER (ORDER BY bytes DESC, id ROWS UNBOUNDED PRECEDING) AS gone,
                SUM(bytes) OVER () AS stored
            FROM (SELECT id, octet_length(${text}) + ${CART_ROW_BYTES} AS bytes FROM ${table} WHERE ${kept}) AS carts
        ) AS weighed
        WHERE gone - bytes < stored - ${keepBytes}
    )`;
    return [
        db.delete(abandonedCheckouts).where(sql`${abandonedCheckouts.id} IN ${tooMuch(sql`abandoned_checkouts`, sql`checkout_data`, sql`1 = 1`)}`),
        db.delete(agentStorefrontContexts).where(sql`${agentStorefrontContexts.id} IN ${tooMuch(sql`agent_storefront_contexts`, sql`cart_json`, sql`grant_id IS NULL`)}`),
    ];
}

export async function cleanupStaleAbandonedCheckouts(
    db: Database,
    nowSeconds: number,
    options: AbandonedCheckoutCleanupOptions = {},
): Promise<AbandonedCheckoutCleanupResult> {
    const limit = normalizeInteger(
        options.limit,
        DEFAULT_ABANDONED_CHECKOUT_CLEANUP_LIMIT,
        MAX_ABANDONED_CHECKOUT_CLEANUP_LIMIT,
    );
    const retentionDays = normalizePositiveNumber(
        options.retentionDays,
        DEFAULT_ABANDONED_CHECKOUT_RETENTION_DAYS,
    );
    const emptyMaxAgeMinutes = normalizePositiveNumber(
        options.emptyMaxAgeMinutes,
        DEFAULT_EMPTY_ABANDONED_CHECKOUT_MAX_AGE_MINUTES,
    );

    const result: AbandonedCheckoutCleanupResult = {
        scannedExpired: 0,
        deletedExpired: 0,
        scannedEmpty: 0,
        deletedEmpty: 0,
        limit,
        hasMore: false,
    };

    const expiredCutoff = Math.floor(nowSeconds - retentionDays * 24 * 60 * 60);
    const emptyCutoff = Math.floor(nowSeconds - emptyMaxAgeMinutes * 60);

    // Each delete re-asserts its selection predicate, so a snapshot renewed after selection survives.
    const expired = lte(abandonedCheckouts.createdAt, new Date(expiredCutoff * 1000));
    const expiredRows = await db
        .select({ id: abandonedCheckouts.id })
        .from(abandonedCheckouts)
        .where(expired)
        .orderBy(asc(abandonedCheckouts.createdAt), asc(abandonedCheckouts.id))
        .limit(limit + 1);
    const expiredIds = expiredRows.slice(0, limit).map((row) => row.id);

    result.scannedExpired = expiredIds.length;
    result.hasMore = expiredRows.length > limit;

    if (expiredIds.length > 0) {
        const deleted = await db.delete(abandonedCheckouts)
            .where(and(expired, inJsonArray(abandonedCheckouts.id, expiredIds)))
            .returning({ id: abandonedCheckouts.id });
        result.deletedExpired = deleted.length;
    }

    // A full page of expired rows leaves no empty ones to look at, and still marks who left below.
    const remainingLimit = Math.max(0, limit - expiredIds.length);
    const staleWithoutPhone = and(
        isNull(abandonedCheckouts.customerPhone),
        lte(abandonedCheckouts.updatedAt, new Date(emptyCutoff * 1000)),
    );
    const oldCandidates = remainingLimit === 0 ? [] : await db
        .select({
            id: abandonedCheckouts.id,
            checkoutData: abandonedCheckouts.checkoutData,
            customerPhone: abandonedCheckouts.customerPhone,
        })
        .from(abandonedCheckouts)
        .where(staleWithoutPhone)
        .orderBy(asc(abandonedCheckouts.updatedAt), asc(abandonedCheckouts.id))
        .limit(remainingLimit + 1) as AbandonedCheckoutEmptyCandidate[];
    const boundedCandidates = oldCandidates.slice(0, remainingLimit);
    const emptyIds = boundedCandidates
        .filter((checkout) => isAbandonedCheckoutEmpty(checkout))
        .map((checkout) => checkout.id);

    result.scannedEmpty = boundedCandidates.length;
    result.hasMore = result.hasMore || oldCandidates.length > remainingLimit;

    if (emptyIds.length > 0) {
        // Every save bumps updated_at, so a row that gained data since selection fails the cutoff.
        const deleted = await db.delete(abandonedCheckouts)
            .where(and(staleWithoutPhone, inJsonArray(abandonedCheckouts.id, emptyIds)))
            .returning({ id: abandonedCheckouts.id });
        result.deletedEmpty = deleted.length;
    }

    await markAbandoned(db, nowSeconds, limit, options.keepBytes === undefined ? [] : trimUnorderedCarts(db, options.keepBytes));
    return result;
}

/**
 * Marks who left: the NULL-to-timestamp edge emits checkout.abandoned once,
 * even after a buyer resumes. A session that placed its order left nothing: a
 * save on its way while the order was placed can leave its row, which goes here,
 * before anybody is told of it.
 */
async function markAbandoned(db: Database, nowSeconds: number, limit: number, trim: ReturnType<typeof trimUnorderedCarts> | []): Promise<void> {
    const idle = and(
        isNull(abandonedCheckouts.abandonedAt),
        lte(abandonedCheckouts.updatedAt, new Date(Math.floor(nowSeconds - ABANDONED_CHECKOUT_IDLE_MINUTES * 60) * 1000)),
    );
    const waiting = db.select({ id: abandonedCheckouts.id, checkoutId: abandonedCheckouts.checkoutId }).from(abandonedCheckouts)
        .where(idle).orderBy(asc(abandonedCheckouts.updatedAt), asc(abandonedCheckouts.id)).limit(limit);
    // One trip to the database, with the trim or without.
    const due = trim.length === 0 ? await waiting : (await safeBatch(db, [...trim, waiting])).at(-1) as Awaited<typeof waiting>;
    if (due.length === 0) return;
    const keys = new Map(await Promise.all(due.map(async (row) => [await checkoutAttemptRequestKey(row.checkoutId), row.id] as const)));
    const ordered = (await db.select({ requestKey: checkoutAttempts.requestKey }).from(checkoutAttempts)
        .where(inJsonArray(checkoutAttempts.requestKey, [...keys.keys()]))).map((attempt) => keys.get(attempt.requestKey)!);
    if (ordered.length > 0) await db.delete(abandonedCheckouts).where(inJsonArray(abandonedCheckouts.id, ordered));
    await db.update(abandonedCheckouts).set({ abandonedAt: new Date(Math.floor(nowSeconds) * 1000) })
        .where(and(idle, inJsonArray(abandonedCheckouts.id, due.map((row) => row.id))));
}
