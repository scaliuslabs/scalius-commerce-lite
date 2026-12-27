// Bulk archive, ship, confirm and fulfil.
import { z } from "@hono/zod-openapi";
import { createRoute } from "../../../openapi/route";
import { adminRouter } from "../admin-router";
import {
    archiveOrders,
    listMatchingOrders,
    type MatchingOrderAction,
    bulkConfirmOrders,
    recordOrderEvent,
    archiveOrdersSchema,
    bulkShipOrderSchema,
} from "@scalius/core/modules/orders";
import { bulkFulfillOrders, bulkShipOrders, recordCashForOrders } from "@scalius/core/modules/fulfilment";
import { ok } from "../../../utils/api-response";
import { AppError } from "../../../utils/api-error";
import { matchingResultSchema, requireOneSelection, type MatchingResult } from "../../../schemas/bulk-matching";
import { readMatchingCursor } from "@scalius/core/utils/bulk-matching";
import { CASH_RUN_REFUSALS, ORDER_RUN_REFUSALS } from "@scalius/shared/bulk-order-refusals";
import { MAX_MINOR_AMOUNT } from "@scalius/shared/money";
import { minorMoney } from "@scalius/shared/money-field";
import { storeLimits } from "@scalius/shared/capacity";
import type { Database } from "@scalius/database/client";
import { orderMatchingFilter, orderMatchingSchema, type OrderMatching } from "./list";
import { jsonBody, jsonResponse, successEnvelope } from "../../../schemas/responses";
import { getCredentialEncryptionKey } from "../../../utils/encryption-key";
import { requestCourierProviders } from "../../../plugins/providers/courier";

import { sendOrderNotificationsForStatus } from "../../../utils/order-notifications";
import {
  type AdminRouteContext,
  type AdminRouteHandler,
  bulkRequestKeySchema,
} from "./shared";
import { notificationSender } from "../../../background/notification-sender";
import { requestStaffId, requireRecordPayment } from "../request-actor";
import { afterCashCollected } from "../cash-collected";
import { principalBodyKey } from "../idempotency-key";
import { PERMISSIONS } from "@scalius/core/auth/rbac/permissions";

const app = adminRouter();

// ─── Inline response schemas (route-specific, not reusable enough for entities) ──

const orderNumberSchema = z.number().int().nullable().optional().openapi({
    description: "With `matching`, the number of an order that was refused, to name it by.",
});

const orderRunRefusalSchema = z.enum(ORDER_RUN_REFUSALS).openapi({ description: "Why the order was refused; `error` says it in English." });

const bulkShipResultItemSchema = z.object({
    orderId: z.string(),
    orderNumber: orderNumberSchema,
    success: z.boolean(),
    shipment: z.object({ id: z.string(), status: z.string() }).passthrough().optional(),
    code: orderRunRefusalSchema.optional(),
    error: z.string().optional(),
}).passthrough();

/**
 * Orders of the request this one did not handle: each per-row bulk action
 * takes the store's number of orders per request (fewer at small capacity) and returns
 * the rest, in the order sent, for the next request.
 */
const remainingOrderIdsSchema = z.array(z.string()).openapi({
    description: "Orders not handled by this request (over the store's per-request size), in the order sent. Send them again in a next request.",
});

/** The orders this request handles, and the rest for the next one. */
function sliceForRequest<T>(orders: readonly T[], perRequest: number) {
    return { handled: orders.slice(0, perRequest), remaining: orders.slice(perRequest) };
}

const bulkShipResponseSchema = successEnvelope(z.object({
    totalProcessed: z.number(),
    successCount: z.number(),
    failureCount: z.number(),
    results: z.array(bulkShipResultItemSchema),
    remaining: remainingOrderIdsSchema,
    matching: matchingResultSchema.optional(),
}));

/**
 * The orders a per-row bulk request handles: its ids' share, or one slice of the
 * orders the list's filter matches that are at this stage (`listMatchingOrders`).
 */
async function ordersForRequest(
    c: { env: Env },
    db: Database,
    action: MatchingOrderAction,
    data: { orderIds?: string[]; matching?: OrderMatching },
    perRequest: number,
) {
    requireOneSelection(data.orderIds, data.matching);
    if (!data.matching) return { ...sliceForRequest(data.orderIds!, perRequest), slice: null };
    const slice = await listMatchingOrders(db, await orderMatchingFilter(db, c.env, data.matching.filter), action, readMatchingCursor(data.matching.cursor), perRequest);
    return { handled: slice.orders.map((order) => order.id), remaining: [], slice };
}

/** The answer to a matching slice: what it changed, the refused orders by number, and where the next slice starts. */
function matchingAnswer<R extends { orderId: string; success: boolean }>(
    slice: Awaited<ReturnType<typeof listMatchingOrders>> | null,
    results: R[],
): { results: Array<R & { orderNumber?: number | null }>; matching?: MatchingResult } {
    if (!slice) return { results };
    const numbers = new Map(slice.orders.map((order) => [order.id, order.orderNumber]));
    const processed = results.filter((result) => result.success).length;
    return {
        results: results.map((result) => result.success ? result : { ...result, orderNumber: numbers.get(result.orderId) }),
        matching: { processed, skipped: results.length - processed, next: slice.next },
    };
}

// ─── POST /archive ───────────────────────────────────────────────────────────

const archiveOrdersRoute = createRoute({
    operationId: "dashboard.orders.archive",
    permission: PERMISSIONS.ORDERS_DELETE,
    agent: { risk: "destructive", revision: "required" },
    when: "Use when archiving finished orders out of the active list (commerce state unchanged).",
    method: "post",
    path: "/archive",
    tags: ["Admin - Orders"],
    summary: "Archive completed orders without changing commerce state",
    description: "Archives the listed orders, or one slice of the finished orders the list's filter matches (`matching`): an order that cannot be archived now is skipped and counted.",
    request: {
        body: jsonBody(archiveOrdersSchema.extend({
            orders: archiveOrdersSchema.shape.orders.optional(),
            matching: orderMatchingSchema.optional(),
        }))
    },
    responses: {
        200: jsonResponse("Orders archived; with `matching`, where the next slice starts", successEnvelope(z.object({ matching: matchingResultSchema.optional() }))),
    },
    onlyErrors: [400, 401, 403, 409],
});

app.openapi(archiveOrdersRoute, async (c) => {
    const db = c.get("db");
    const data = c.req.valid("json");
    const actingStaffId = requestStaffId(c);
    requireOneSelection(data.orders, data.matching);
    const archive = async (claims: Array<{ id: string; expectedVersion: number }>) => {
        await archiveOrders(db, claims);
        for (const order of claims) {
            await recordOrderEvent(db, { orderId: order.id, kind: "archived", actorId: actingStaffId });
        }
    };
    if (!data.matching) {
        await archive(data.orders!);
        return ok(c, {});
    }
    // Each order checks its own returns and claims: a small slice on small capacity.
    const slice = await listMatchingOrders(
        db,
        await orderMatchingFilter(db, c.env, data.matching.filter),
        "archive",
        readMatchingCursor(data.matching.cursor),
        storeLimits().lists.bulkPerRowSlice,
    );
    const claims = slice.orders.map((order) => ({ id: order.id, expectedVersion: order.version }));
    let processed = 0;
    try {
        if (claims.length > 0) await archive(claims);
        processed = claims.length;
    } catch (error) {
        if (!(error instanceof AppError)) throw error;
        // One order in the slice cannot be archived now (a return in progress,
        // a payment still open): archive the others one by one and skip it.
        for (const claim of claims) {
            try {
                await archive([claim]);
                processed += 1;
            } catch (single) {
                if (!(single instanceof AppError)) throw single;
            }
        }
    }
    return ok(c, {
        matching: { processed, skipped: claims.length - processed, next: slice.next } satisfies MatchingResult,
    });
});

// ─── POST /bulk-ship ─────────────────────────────────────────────────────────

const bulkShipRoute = createRoute({
    operationId: "dashboard.orders.bulk_ship",
    permission: PERMISSIONS.ORDERS_MANAGE_SHIPMENTS,
    agent: { openWorld: true, batch: "forbidden" },
    when: "Use when booking a courier for several orders or parcels at once.",
    method: "post",
    path: "/bulk-ship",
    tags: ["Admin - Orders"],
    summary: "Bulk ship orders",
    description: "Books a courier for each listed order. One request handles the store's number of orders (fewer at small capacity); the rest come back in `remaining`.",
    request: { body: jsonBody(bulkShipOrderSchema.extend({ orderIds: bulkShipOrderSchema.shape.orderIds.optional(), matching: orderMatchingSchema.optional() })) },
    responses: { 200: jsonResponse("Bulk ship results", bulkShipResponseSchema) },
    onlyErrors: [400, 401, 403],
});

app.openapi(bulkShipRoute, (async (c: AdminRouteContext<typeof bulkShipRoute>) => {
    const db = c.get("db");
    const data = c.req.valid("json");
    const encryptionKey = getCredentialEncryptionKey(c.env as Record<string, unknown>);
    const { handled, remaining, slice } = await ordersForRequest(c, db, "ship", data, storeLimits().bulkOrders.ship);
    const results = handled.length === 0 ? [] : await bulkShipOrders(db, handled, data.providerId, data.options, encryptionKey, requestCourierProviders(c), requestStaffId(c));
    const successCount = results.filter((r) => r.success).length;
    // Each parcel's timeline line and message committed with it; the sender takes the messages after the response.
    const outboxIds = results.flatMap((result) => result.outboxIds ?? []);
    if (outboxIds.length > 0) await notificationSender(c)(outboxIds);
    const responseResults = results.map(({ availabilityTransitionVariantIds: _cacheSignal, outboxIds: _outboxIds, ...result }) => result);

    return ok(c, {
        totalProcessed: results.length,
        successCount,
        failureCount: results.length - successCount,
        remaining,
        ...matchingAnswer(slice, responseResults),
    });
}) as unknown as AdminRouteHandler<typeof bulkShipRoute>);

// ─── POST /bulk-confirm, /bulk-fulfill ────────────────────────────────────────

const bulkOrderIdsSchema = z.array(z.string().trim().min(1).max(180))
    .min(1, "Select at least one order")
    .max(90, "Select at most 90 orders at a time")
    .refine((ids) => new Set(ids).size === ids.length, "Each order can appear only once");

const bulkActionResponseSchema = successEnvelope(z.object({
    results: z.array(z.object({
        orderId: z.string(),
        orderNumber: orderNumberSchema,
        success: z.boolean(),
        code: orderRunRefusalSchema.optional(),
        error: z.string().optional(),
    })),
    remaining: remainingOrderIdsSchema,
    matching: matchingResultSchema.optional(),
}));

const bulkConfirmRoute = createRoute({
    operationId: "dashboard.orders.bulk_confirm",
    permission: PERMISSIONS.ORDERS_CHANGE_STATUS,
    agent: { openWorld: true, batch: "forbidden" },
    when: "Use when confirming several new, pending orders at once.",
    method: "post",
    path: "/bulk-confirm",
    tags: ["Admin - Orders"],
    summary: "Confirm several new orders",
    description: "Confirms each listed new order; each order's status, timeline line and customer message commit together, and a repeat with the same `requestKey` reports the orders it already confirmed as done. One request handles the store's number of orders; the rest come back in `remaining`.",
    request: { body: jsonBody(z.object({ orderIds: bulkOrderIdsSchema.optional(), matching: orderMatchingSchema.optional(), requestKey: bulkRequestKeySchema })) },
    responses: { 200: jsonResponse("Per-order results", bulkActionResponseSchema) },
    onlyErrors: [400, 401, 403],
});

app.openapi(bulkConfirmRoute, async (c) => {
    const db = c.get("db");
    const { requestKey: bodyKey, ...selection } = c.req.valid("json");
    const requestKey = bodyKey ? await principalBodyKey(c, "dashboard.orders.bulk_confirm", bodyKey) : undefined;
    const actingStaffId = requestStaffId(c);
    const limits = storeLimits().bulkOrders;
    const { handled, remaining, slice } = await ordersForRequest(c, db, "confirm", selection, limits.confirm);
    const all = await bulkConfirmOrders(db, handled, {
        requestKey,
        actorId: actingStaffId,
        maxStockRepairs: limits.confirmStockRepairs,
    });
    // Orders over the request's stock-repair share go back with the rest.
    let results = all.filter((result) => !result.deferred);
    const deferred = all.findIndex((result) => result.deferred);
    if (!slice) {
        remaining.unshift(...all.filter((result) => result.deferred).map((result) => result.orderId));
    } else if (deferred > 0) {
        // The next slice starts at the first of them, so an order refused after it is read, and answered, again there.
        slice.next = all[deferred - 1]!.orderId;
        results = results.filter((result) => result.success || all.indexOf(result) < deferred);
    }
    // The messages committed with their orders; one bounded sender takes them
    // after the response, and the scheduled drain sends whatever it leaves.
    const outboxIds = results.flatMap((result) => result.outboxId ? [result.outboxId] : []);
    if (outboxIds.length > 0) await notificationSender(c)(outboxIds);
    return ok(c, {
        remaining,
        ...matchingAnswer(slice, results.map(({ orderId, success, code, error }) => ({ orderId, success, ...(code ? { code, error } : {}) }))),
    });
});

const bulkFulfillRoute = createRoute({
    operationId: "dashboard.orders.bulk_fulfill",
    permission: PERMISSIONS.ORDERS_MANAGE_SHIPMENTS,
    // Handing goods over is approved for one order (orders.fulfillment_create), so it is for many.
    agent: { impact: "money", openWorld: true, batch: "forbidden" },
    when: "Use when marking several confirmed orders as sent with your own rider at once.",
    method: "post",
    path: "/bulk-fulfill",
    tags: ["Admin - Orders"],
    summary: "Mark several confirmed orders as sent with your own courier",
    description: "One request handles the store's number of orders (fewer at small capacity); the rest come back in `remaining`.",
    request: {
        body: jsonBody(z.object({
            orderIds: bulkOrderIdsSchema.optional(),
            matching: orderMatchingSchema.optional(),
            courierName: z.string().trim().max(120).optional(),
            note: z.string().trim().max(500).optional(),
            requestKey: bulkRequestKeySchema,
        })),
    },
    responses: { 200: jsonResponse("Per-order results", bulkActionResponseSchema) },
    onlyErrors: [400, 401, 403],
});

app.openapi(bulkFulfillRoute, async (c) => {
    const db = c.get("db");
    const { courierName, note, requestKey: bodyKey, ...selection } = c.req.valid("json");
    const requestKey = bodyKey ? await principalBodyKey(c, "dashboard.orders.bulk_fulfill", bodyKey) : undefined;
    const actingStaffId = requestStaffId(c);
    const { handled, remaining, slice } = await ordersForRequest(c, db, "send", selection, storeLimits().bulkOrders.send);
    const results = await bulkFulfillOrders(db, handled, { courierName, note, requestKey });

    for (const result of results) {
        if (!result.success || !result.shipment) continue;
        await recordOrderEvent(db, {
            orderId: result.orderId,
            kind: "shipment_created",
            actorId: actingStaffId,
            requestKey: result.shipment.shipmentId,
            data: {
                courierName: courierName || null,
                trackingId: null,
                final: true,
                quantity: result.shipment.lines.reduce((sum, line) => sum + line.quantity, 0),
                items: result.shipment.lines,
            },
        });
    }
    await sendOrderNotificationsForStatus({
        db,
        send: notificationSender(c),
        orderIds: results.filter((result) => result.shipment?.statusChange).map((result) => result.orderId),
        newStatus: "shipped",
        parcelByOrderId: Object.fromEntries(results.map((result) => [result.orderId, { shipmentId: result.shipment?.shipmentId }])),
        source: "orders-bulk-fulfill",
    });
    return ok(c, {
        remaining,
        ...matchingAnswer(slice, results.map(({ orderId, success, code, error }) => ({ orderId, success, ...(code ? { code, error } : {}) }))),
    });
});

// ─── POST /bulk-cod-collect ──────────────────────────────────────────────────

const cashRunResultSchema = z.object({
    orderId: z.string(),
    orderNumber: z.number().int().nullable(),
    outcome: z.enum(["recorded", "already_recorded", "not_recorded"]),
    code: z.enum(CASH_RUN_REFUSALS).optional().openapi({ description: "Why nothing was recorded; `error` says it in English." }),
    error: z.string().optional(),
    amountMinor: minorMoney(z.number().int(), "order").optional().openapi({ description: "The cash on the order's record, recorded now or before." }),
    collectedBy: z.string().optional(),
    dueMinor: minorMoney(z.number().int(), "order").optional().openapi({ description: "What is due now, when the amount is why it was refused." }),
});

const bulkCodCollectRoute = createRoute({
    operationId: "dashboard.orders.bulk_cod_collect",
    // Collected cash is a recorded payment, for one order or many.
    permission: PERMISSIONS.ORDERS_RECORD_PAYMENT,
    agent: { risk: "financial", openWorld: true, batch: "forbidden" },
    when: "Use when a courier or rider paid the cash of several delivered cash on delivery orders at once: each order's whole amount due is recorded.",
    method: "post",
    path: "/bulk-cod-collect",
    tags: ["Admin - Orders"],
    summary: "Record the cash of several delivered orders",
    description: "Records each listed order's cash by the same command as `POST /{id}/cod` `collected`, one after another: one order's refusal never stops another, and sending the same request again records nothing twice (`already_recorded`). Only a delivered order with nothing open on it is taken (`actions.cod.collectInBulk`), at exactly the whole amount due (the balance, on the currency's cash step): `dueMinor` is what you read as due, `amountMinor` what was paid. Collected cash is final. One request handles the store's number of orders; the rest come back in `remaining`.",
    request: {
        body: jsonBody(z.object({
            collectedBy: z.string().trim().min(1, "Collector name is required").max(120),
            orders: z.array(z.object({
                orderId: z.string().trim().min(1).max(180),
                currency: z.string().regex(/^[A-Z]{3}$/).openapi({ description: "The order's currency." }),
                dueMinor: minorMoney(z.number().int().positive().max(MAX_MINOR_AMOUNT), "named"),
                amountMinor: minorMoney(z.number().int().positive().max(MAX_MINOR_AMOUNT), "named"),
            }).strict())
                .min(1, "Select at least one order")
                .max(90, "Select at most 90 orders at a time")
                .refine((entries) => new Set(entries.map((entry) => entry.orderId)).size === entries.length, "Each order can appear only once"),
        }).strict()),
    },
    responses: { 200: jsonResponse("Per-order results", successEnvelope(z.object({ results: z.array(cashRunResultSchema), remaining: remainingOrderIdsSchema }))) },
    onlyErrors: [400, 401, 403],
});

app.openapi(bulkCodCollectRoute, async (c) => {
    const db = c.get("db");
    const { collectedBy, orders } = c.req.valid("json");
    requireRecordPayment(c);
    const { handled, remaining } = sliceForRequest(orders, storeLimits().bulkOrders.collect);
    const results = await recordCashForOrders(db, handled, { collectedBy, actorId: requestStaffId(c) });
    await afterCashCollected(c, db, results.filter((result) => result.handOver).map((result) => result.orderId), results.flatMap((result) => result.outboxIds));
    return ok(c, {
        results: results.map(({ outboxIds: _outboxIds, handOver: _handOver, ...result }) => result),
        remaining: remaining.map((entry) => entry.orderId),
    });
});

export { app as adminOrderBulkRoutes };
