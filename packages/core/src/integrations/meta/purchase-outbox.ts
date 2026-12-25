import type { Database } from "@scalius/database/client";
import {
    metaCapiPurchaseOutbox,
    orderItems,
    orderTrackingSignals,
    orders,
    OrderStatus,
} from "@scalius/database/schema";
import { and, asc, eq, or, sql } from "drizzle-orm";
import type { BatchItem } from "drizzle-orm/batch";
import { fromMinor } from "@scalius/shared/money";
import { phoneOrNull } from "@scalius/shared/customer-auth-policy";

import { sendCapiEvent, type SendCapiEventResult } from "./conversions-api";
import { orderConsent, type OrderTrackingSignalsRow } from "../tracking/signals";
import { AD_PURCHASE_MAX_AGE_SECONDS, heldForSettings, heldPurchaseError } from "../tracking/held-purchases";
import { leasedQueue } from "../../utils/leased-queue";

/** The skip reason of a purchase the buyer's consent does not allow (tracking_health counts it). */
export const CONSENT_DENIED_REASON = "consent_denied: the buyer did not grant marketing consent.";

type PurchaseOutboxRow = typeof metaCapiPurchaseOutbox.$inferSelect;
type PurchaseOutboxInsert = typeof metaCapiPurchaseOutbox.$inferInsert;
type SQLiteBatchItem = BatchItem<"sqlite">;
type PurchaseOrder = Pick<
    typeof orders.$inferSelect,
    | "id"
    | "customerId"
    | "customerName"
    | "customerPhone"
    | "customerEmail"
    | "city"
    | "cityName"
    | "shippingCountryCode"
    | "billingCountryCode"
    | "shippingLocality"
    | "shippingPostalCode"
    | "currencyCode"
    | "currencyDecimalPlaces"
    | "totalAmountMinor"
    | "status"
    | "deletedAt"
>;
type PurchaseOrderItem = Pick<
    typeof orderItems.$inferSelect,
    "productId" | "quantity" | "unitPriceMinor"
>;

export type MetaCapiPurchaseOutboxStatus =
    | "pending"
    | "processing"
    | "sent"
    | "failed"
    | "skipped";

interface MetaPurchaseRuntimeOptions {
    storefrontUrl?: string | null;
    encryptionKey?: string;
    source: string;
}

interface BuildMetaPurchaseEventOptions {
    order: PurchaseOrder;
    items: PurchaseOrderItem[];
    storefrontUrl: string;
    /** The order's commit time (epoch seconds); defaults to now. */
    eventTime?: number;
    /** The browser match signals the checkout committed (order_tracking_signals). */
    signals?: Pick<OrderTrackingSignalsRow, "fbp" | "fbc" | "clientIp" | "userAgent"> | null;
    /** The buyer refused the sale or sharing of data: Meta Limited Data Use. */
    limitedDataUse?: boolean;
}

interface ProcessMetaPurchaseOptions {
    storefrontUrl?: string | null;
    encryptionKey?: string;
}

export interface MetaPurchaseOutboxClaimInput {
    orderId: string;
    source: string;
    nowSeconds?: number;
}

const MAX_FLUSH_LIMIT = 25;

/**
 * Meta's Purchase outbox on the queue kernel (utils/leased-queue.ts). It
 * gives up by age (`event_too_old`, Meta's 7 days), not by a count: the cap
 * is past a week of hourly retries and only bounds a runner that keeps dying.
 */
export const META_PURCHASE_QUEUE = leasedQueue(metaCapiPurchaseOutbox, {
    name: "Meta purchase",
    states: { waiting: "pending", running: "processing", retrying: "failed", done: "sent", givenUp: "skipped" },
    base: "mcap",
    leaseSeconds: 5 * 60,
    maxAttempts: 180,
    backoff: [60, 120, 240, 480, 960, 1_920, 3_600],
    doneAt: "sentAt",
    givenUpAt: "skippedAt",
    errorLength: 500,
    capReason: "attempt_limit",
    clearErrorOnClaim: true,
    // A purchase waits while Meta refuses the store's settings.
    holds: true,
    requeues: true,
});

/** Makes the purchases that wait for Meta's settings (or the one `only` names) due, oldest first; the settings save runs it in its batch. */
export function releaseHeldMetaPurchases(db: Database, only?: string): SQLiteBatchItem {
    const held = heldForSettings(metaCapiPurchaseOutbox);
    return META_PURCHASE_QUEUE.requeue(db, only ? and(eq(metaCapiPurchaseOutbox.id, only), held) : held, {
        nextAttemptAt: sql`${metaCapiPurchaseOutbox.createdAt}`,
    }) as SQLiteBatchItem;
}

export function createMetaPurchaseEventId(orderId: string): string {
    return `Purchase:${orderId}`;
}

/**
 * Whether an order is a purchase to ad platforms: placed and still standing,
 * paid or not. Cash on delivery and an invoice are bought before they are
 * paid; a hosted payment is `incomplete` until its money lands. The browser's
 * purchase (order-success) counts the same orders.
 */
export function isOrderEligibleForMetaPurchase(order: Pick<PurchaseOrder, "status" | "deletedAt">): boolean {
    return !order.deletedAt && !NOT_A_PURCHASE.has(order.status);
}

const NOT_A_PURCHASE: ReadonlySet<string> = new Set([
    OrderStatus.INCOMPLETE, OrderStatus.CANCELLED, OrderStatus.REFUNDED, OrderStatus.RETURNED,
]);

export function buildMetaPurchaseEvent(options: BuildMetaPurchaseEventOptions) {
    const { order, items } = options;
    const toAmount = (minor: number) => fromMinor(minor, order.currencyDecimalPlaces);
    // Product ids: the catalog feed's `item_group_id`, as the browser's events name them (storefront analytics.ts).
    const contentIds = [...new Set(items.map((item) => item.productId))];
    // An order placed without a phone sends none.
    const phone = phoneOrNull(order.customerPhone);
    const country = order.shippingCountryCode ?? order.billingCountryCode;
    const userData: Record<string, unknown> = {
        ...(phone ? { ph: phone } : {}),
        ...(country ? { country: country.toLowerCase() } : {}),
    };

    if (order.customerEmail) userData.em = order.customerEmail;
    if (order.customerId) userData.external_id = [order.customerId];

    const [firstName, lastName] = splitCustomerName(order.customerName);
    if (firstName) userData.fn = firstName;
    if (lastName) userData.ln = lastName;

    const city = order.cityName || order.shippingLocality || order.city;
    if (city) userData.ct = city;
    if (order.shippingPostalCode) userData.zp = order.shippingPostalCode;
    // The browser's ids, IP and user agent from checkout (Meta's EMQ best practice).
    const signals = options.signals;
    if (signals?.fbp) userData.fbp = signals.fbp;
    if (signals?.fbc) userData.fbc = signals.fbc;
    if (signals?.clientIp) userData.client_ip_address = signals.clientIp;
    if (signals?.userAgent) userData.client_user_agent = signals.userAgent;

    return {
        event_name: "Purchase",
        event_time: options.eventTime ?? Math.floor(Date.now() / 1000),
        event_source_url: createOrderSuccessEventSourceUrl(options.storefrontUrl, order.id),
        event_id: createMetaPurchaseEventId(order.id),
        action_source: "website" as const,
        user_data: userData,
        custom_data: {
            value: toAmount(order.totalAmountMinor),
            currency: order.currencyCode,
            content_ids: contentIds,
            contents: items.map((item) => ({
                id: item.productId,
                quantity: item.quantity,
                item_price: toAmount(item.unitPriceMinor),
                delivery_category: "home_delivery" as const,
            })),
            content_type: "product_group" as const,
            order_id: order.id,
            num_items: items.reduce((sum, item) => sum + item.quantity, 0),
        },
        // Limited Data Use, geolocated by Meta (country 0, state 0).
        ...(options.limitedDataUse
            ? { data_processing_options: ["LDU"], data_processing_options_country: 0, data_processing_options_state: 0 }
            : {}),
    };
}

export function createMetaPurchaseOutboxClaimInsertValues(
    input: MetaPurchaseOutboxClaimInput,
): PurchaseOutboxInsert {
    const now = input.nowSeconds ?? Math.floor(Date.now() / 1000);
    return {
        id: createOutboxId(),
        orderId: input.orderId,
        eventId: createMetaPurchaseEventId(input.orderId),
        source: input.source,
        status: "pending",
        attempts: 0,
        nextAttemptAt: Math.max(0, now - 1),
        createdAt: now,
        updatedAt: now,
    };
}

export function buildMetaPurchaseOutboxClaimInsert(
    db: Database,
    input: MetaPurchaseOutboxClaimInput,
): SQLiteBatchItem {
    const values = createMetaPurchaseOutboxClaimInsertValues(input);
    return db
        .insert(metaCapiPurchaseOutbox)
        .values(values)
        .onConflictDoNothing() as SQLiteBatchItem;
}

/**
 * The purchase of an order whose online payment landed, written with the
 * payment. Only for a sale of the storefront (its checkout left the buyer's
 * consent and page signals) in a store that sends to Meta: an order staff
 * took is no website sale, and nobody asked its buyer about ads.
 */
export function buildPaidOrderMetaPurchaseInsert(db: Database, input: { orderId: string; source: string }): SQLiteBatchItem {
    // Columns in the table's order (an INSERT ... SELECT names none).
    return db.insert(metaCapiPurchaseOutbox).select(sql`
        SELECT ${createOutboxId()}, visit.order_id, ${createMetaPurchaseEventId(input.orderId)}, ${input.source}, 'pending', 0,
            unixepoch() - 1, NULL, NULL, NULL, NULL, NULL, unixepoch(), unixepoch()
        FROM order_tracking_signals AS visit
        WHERE visit.order_id = ${input.orderId}
            AND EXISTS (
                SELECT 1 FROM settings AS meta
                WHERE meta.key = 'document' AND meta.category = 'meta_conversions' AND json_type(meta.value, '$.isEnabled') = 'true'
            )
    `).onConflictDoNothing() as unknown as SQLiteBatchItem;
}

export async function processExistingMetaPurchaseOutboxForOrder(options: {
    db: Database;
    orderId: string;
} & MetaPurchaseRuntimeOptions): Promise<
    | {
        outboxId: string;
        missing: false;
        processed: boolean;
        status: MetaCapiPurchaseOutboxStatus;
    }
    | {
        outboxId: null;
        missing: true;
        processed: false;
        status: "missing";
    }
> {
    const row = await selectOutboxByOrderId(options.db, options.orderId);
    if (!row) {
        return {
            outboxId: null,
            missing: true,
            processed: false,
            status: "missing",
        };
    }

    if (row.status === META_PURCHASE_QUEUE.states.done || row.status === META_PURCHASE_QUEUE.states.givenUp) {
        return {
            outboxId: row.id,
            missing: false,
            processed: false,
            status: row.status as MetaCapiPurchaseOutboxStatus,
        };
    }

    const result = await processMetaPurchaseOutboxById(options.db, row.id, {
        storefrontUrl: options.storefrontUrl,
        encryptionKey: options.encryptionKey,
    });

    return {
        outboxId: row.id,
        missing: false,
        processed: result.processed,
        status: result.status,
    };
}

export async function flushPendingMetaPurchaseOutbox(options: {
    db: Database;
    storefrontUrl?: string | null;
    encryptionKey?: string;
    limit?: number;
    /**
     * Statements read in the same round trip as the due rows (the cron's
     * GA4/TikTok sweep), so an idle tick pays one D1 call for both.
     */
    batchWith?: SQLiteBatchItem[];
}): Promise<{ scanned: number; sent: number; failed: number; skipped: number; held: number; busy: number; batchedResults: unknown[] }> {
    const limit = Math.max(1, Math.min(options.limit ?? 10, MAX_FLUSH_LIMIT));
    const dueQuery = options.db
        .select({ id: metaCapiPurchaseOutbox.id })
        .from(metaCapiPurchaseOutbox)
        .where(or(...META_PURCHASE_QUEUE.dueBranches()))
        .orderBy(asc(metaCapiPurchaseOutbox.nextAttemptAt), asc(metaCapiPurchaseOutbox.createdAt))
        .limit(limit);
    let dueRows: Array<{ id: string }>;
    let batchedResults: unknown[] = [];
    if (options.batchWith?.length) {
        const results = await options.db.batch([dueQuery as SQLiteBatchItem, ...options.batchWith] as [SQLiteBatchItem, ...SQLiteBatchItem[]]);
        dueRows = results[0] as Array<{ id: string }>;
        batchedResults = results.slice(1);
    } else {
        dueRows = await dueQuery.all();
    }

    let sent = 0;
    let failed = 0;
    let skipped = 0;
    let held = 0;
    let busy = 0;

    for (const row of dueRows) {
        const result = await processMetaPurchaseOutboxById(options.db, row.id, {
            storefrontUrl: options.storefrontUrl,
            encryptionKey: options.encryptionKey,
        });
        if (result.status === "sent") sent += 1;
        else if (result.status === "failed") failed += 1;
        else if (result.status === "skipped") skipped += 1;
        else if (result.status === "pending") held += 1;
        else busy += 1;
    }

    // Meta took a retried purchase: those that waited for its settings go next.
    if (sent > 0) await options.db.batch([releaseHeldMetaPurchases(options.db)]);

    return { scanned: dueRows.length, sent, failed, skipped, held, busy, batchedResults };
}

async function processMetaPurchaseOutboxById(
    db: Database,
    outboxId: string,
    options: ProcessMetaPurchaseOptions,
): Promise<{ processed: boolean; status: MetaCapiPurchaseOutboxStatus }> {
    const claim = await claimMetaPurchaseOutbox(db, outboxId);
    if (!claim.claimed) {
        return {
            processed: false,
            status: claim.reason === "already_sent" ? "sent" : claim.reason === "skipped" ? "skipped" : "processing",
        };
    }

    try {
        const payload = await buildMetaPurchasePayloadForOutbox(db, claim.row, options.storefrontUrl);
        if (!payload.sendable) {
            await markMetaPurchaseOutboxSkipped(db, claim.row.id, claim.claimId, payload.reason);
            return { processed: true, status: "skipped" };
        }

        const result = await sendCapiEvent(db, payload.event, {
            encryptionKey: options.encryptionKey,
            // A purchase per order: every success is logged.
            successLog: "every",
        });
        return { processed: true, status: await markMetaPurchaseOutboxAfterSend(db, claim.row.id, claim.claimId, claim.row.attempts, result, payload.event.event_time) };
    } catch (error) {
        return { processed: true, status: await markMetaPurchaseOutboxFailed(db, claim.row.id, claim.claimId, claim.row.attempts, error) };
    }
}

async function buildMetaPurchasePayloadForOutbox(
    db: Database,
    outbox: Pick<PurchaseOutboxRow, "orderId">,
    storefrontUrl?: string | null,
): Promise<
    | { sendable: true; event: ReturnType<typeof buildMetaPurchaseEvent> }
    | { sendable: false; reason: string }
> {
    const baseUrl = normalizeStorefrontUrl(storefrontUrl);
    if (!baseUrl) {
        return { sendable: false, reason: "STOREFRONT_URL is not configured." };
    }

    // One round trip: the order, its lines and its tracking snapshot.
    const [orderRows, items, signalRows] = await db.batch([
        db.select().from(orders).where(eq(orders.id, outbox.orderId)).limit(1),
        db.select().from(orderItems).where(eq(orderItems.orderId, outbox.orderId)),
        db.select().from(orderTrackingSignals).where(eq(orderTrackingSignals.orderId, outbox.orderId)).limit(1),
    ]);
    const order = orderRows[0];
    const signals = signalRows[0];
    if (!order) {
        return { sendable: false, reason: "Order no longer exists." };
    }
    if (!isOrderEligibleForMetaPurchase(order)) {
        return { sendable: false, reason: `Order is not eligible for Purchase CAPI in status ${order.status}.` };
    }
    if (items.length === 0) {
        return { sendable: false, reason: "Order has no items." };
    }

    // An order without a snapshot is no sale of the storefront: nobody asked its buyer.
    if (!signals) {
        return { sendable: false, reason: "not_a_store_visit: the order was not placed on the storefront." };
    }
    const consent = orderConsent(signals);
    if (!consent.marketing) {
        return { sendable: false, reason: CONSENT_DENIED_REASON };
    }

    // event_time is the commit time, not the send time.
    const eventTime = signals.createdAt;
    if (Math.floor(Date.now() / 1000) - eventTime > AD_PURCHASE_MAX_AGE_SECONDS.meta) {
        return { sendable: false, reason: "event_too_old: Meta accepts purchases up to 7 days old." };
    }

    return {
        sendable: true,
        event: buildMetaPurchaseEvent({
            order,
            items,
            storefrontUrl: baseUrl,
            eventTime,
            signals,
            limitedDataUse: !consent.saleOfData,
        }),
    };
}

async function claimMetaPurchaseOutbox(
    db: Database,
    outboxId: string,
): Promise<
    | { claimed: true; claimId: string; row: Pick<PurchaseOutboxRow, "id" | "orderId" | "attempts"> }
    | { claimed: false; reason: "already_sent" | "skipped" | "busy" | "missing" }
> {
    // One purchase at a time: its runner dies only with it.
    const rows = await META_PURCHASE_QUEUE.claim(db, eq(metaCapiPurchaseOutbox.id, outboxId), { alone: true })
        .returning({
            id: metaCapiPurchaseOutbox.id,
            orderId: metaCapiPurchaseOutbox.orderId,
            attempts: metaCapiPurchaseOutbox.attempts,
            status: metaCapiPurchaseOutbox.status,
            claimId: metaCapiPurchaseOutbox.claimId,
        });

    const row = rows[0];
    if (row?.status === META_PURCHASE_QUEUE.states.running) return { claimed: true, claimId: row.claimId!, row };
    // Its runner died alone at every attempt: the claim gave it up.
    if (row) return { claimed: false, reason: "skipped" };

    const existing = await selectOutboxById(db, outboxId);
    if (!existing) return { claimed: false, reason: "missing" };
    if (existing.status === "sent") return { claimed: false, reason: "already_sent" };
    if (existing.status === "skipped") return { claimed: false, reason: "skipped" };
    return { claimed: false, reason: "busy" };
}

/** Records a send's outcome and returns the state it left the row in. */
async function markMetaPurchaseOutboxAfterSend(
    db: Database,
    outboxId: string,
    claimId: string,
    attempts: number,
    result: SendCapiEventResult,
    eventTime: number,
): Promise<"sent" | "failed" | "skipped" | "pending"> {
    const row = eq(metaCapiPurchaseOutbox.id, outboxId);
    const claimed = META_PURCHASE_QUEUE.heldBy(claimId);
    if (result.success) {
        await META_PURCHASE_QUEUE.finish(db, row, claimed);
        return "sent";
    }

    if (result.setup && !result.skipped) {
        // Due again once Meta would no longer take it, which gives it up.
        const delaySeconds = eventTime + AD_PURCHASE_MAX_AGE_SECONDS.meta + 1 - Math.floor(Date.now() / 1000);
        await META_PURCHASE_QUEUE.release(db, row, claimed, heldPurchaseError(result.error ?? "Meta refused the saved settings."), { delaySeconds, waiting: true });
        return "pending";
    }

    if (result.retryable === false) {
        await markMetaPurchaseOutboxSkipped(db, outboxId, claimId, result.error ?? "Meta CAPI event skipped.");
        return "skipped";
    }

    return await markMetaPurchaseOutboxFailed(db, outboxId, claimId, attempts, result.error ?? "Meta CAPI send failed.");
}

async function markMetaPurchaseOutboxSkipped(db: Database, outboxId: string, claimId: string, reason: string): Promise<void> {
    await META_PURCHASE_QUEUE.giveUp(db, eq(metaCapiPurchaseOutbox.id, outboxId), META_PURCHASE_QUEUE.heldBy(claimId), reason);
}

/** Retried after its backoff, or skipped on its last attempt. */
async function markMetaPurchaseOutboxFailed(db: Database, outboxId: string, claimId: string, attempts: number, error: unknown): Promise<"failed" | "skipped"> {
    const failed = META_PURCHASE_QUEUE.fail(db, eq(metaCapiPurchaseOutbox.id, outboxId), META_PURCHASE_QUEUE.heldBy(claimId), attempts, error);
    await failed.statement;
    return failed.gaveUp ? "skipped" : "failed";
}

async function selectOutboxById(db: Database, outboxId: string): Promise<PurchaseOutboxRow | undefined> {
    return await db
        .select()
        .from(metaCapiPurchaseOutbox)
        .where(eq(metaCapiPurchaseOutbox.id, outboxId))
        .get();
}

async function selectOutboxByOrderId(db: Database, orderId: string): Promise<PurchaseOutboxRow | undefined> {
    return await db
        .select()
        .from(metaCapiPurchaseOutbox)
        .where(eq(metaCapiPurchaseOutbox.orderId, orderId))
        .get();
}

function createOrderSuccessEventSourceUrl(storefrontUrl: string, orderId: string): string {
    const url = new URL("/order-success", storefrontUrl);
    url.searchParams.set("orderId", orderId);
    return url.toString();
}

function normalizeStorefrontUrl(value: string | null | undefined): string | null {
    if (!value || !value.trim()) return null;
    try {
        return new URL(value).origin;
    } catch {
        return null;
    }
}

function splitCustomerName(name: string): [string | null, string | null] {
    const parts = name.trim().split(/\s+/).filter(Boolean);
    if (parts.length === 0) return [null, null];
    if (parts.length === 1) return [parts[0] ?? null, null];
    return [parts[0] ?? null, parts.slice(1).join(" ") || null];
}

function createOutboxId(): string {
    return `mcap_${createRandomId()}`;
}

function createRandomId(): string {
    if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
        return crypto.randomUUID().replace(/-/g, "");
    }
    return `${Date.now().toString(36)}${Math.random().toString(36).slice(2)}`;
}
