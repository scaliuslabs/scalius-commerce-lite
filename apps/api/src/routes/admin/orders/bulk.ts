// Bulk archive, ship, confirm and fulfil.
import { z } from "@hono/zod-openapi";
import { createRoute } from "../../../openapi/route";
import { adminRouter } from "../admin-router";
import { assertContactSearchAllowed } from "../contact-access";
import {
    archiveOrders,
    listMatchingArchivableOrders,
    bulkConfirmOrders,
    recordOrderEvent,
    archiveOrdersSchema,
    bulkShipOrderSchema,
} from "@scalius/core/modules/orders";
import { bulkFulfillOrders, bulkShipOrders } from "@scalius/core/modules/fulfilment";
import { ok } from "../../../utils/api-response";
import { AppError } from "../../../utils/api-error";
import { matchingResultSchema, requireOneSelection, type MatchingResult } from "../../../schemas/bulk-matching";
import { readMatchingCursor } from "@scalius/core/utils/bulk-matching";
import { storeLimits } from "@scalius/shared/capacity";
import { orderMatchingFilter, orderMatchingSchema } from "./list";
import { conflictResponse, jsonBody, jsonResponse, successEnvelope } from "../../../schemas/responses";
import { getCredentialEncryptionKey } from "../../../utils/encryption-key";
import { requestCourierProviders } from "../../../plugins/providers/courier";

import { sendOrderNotificationsForStatus } from "../../../utils/order-notifications";
import {
    adminWriteErrorResponses,
    type AdminRouteContext,
    type AdminRouteHandler,
    bulkRequestKeySchema,
} from "./shared";
import { notificationSender } from "../../../background/notification-sender";
import { requestStaffId } from "../request-actor";
import { principalBodyKey } from "../idempotency-key";
import { PERMISSIONS } from "@scalius/core/auth/rbac/permissions";

const app = adminRouter();

function isSuccessfulOrderResult(result: unknown): result is { success: true; orderId: string } {
    return typeof result === "object"
        && result !== null
        && (result as Record<string, unknown>).success === true
        && typeof (result as Record<string, unknown>).orderId === "string";
}

function isNewShipmentResult(result: unknown): result is {
    success: true;
    orderId: string;
    shipment: { shipmentId?: string | null; data?: { trackingId?: string | null } };
} {
    return isSuccessfulOrderResult(result)
        && typeof (result as Record<string, unknown>).shipment === "object"
        && (result as Record<string, unknown>).shipment !== null;
}

// ─── Inline response schemas (route-specific, not reusable enough for entities) ──

const bulkShipResultItemSchema = z.object({
    orderId: z.string(),
    success: z.boolean(),
    shipment: z.object({ id: z.string(), status: z.string() }).passthrough().optional(),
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
function sliceForRequest(orderIds: readonly string[], perRequest: number) {
    return { handled: orderIds.slice(0, perRequest), remaining: orderIds.slice(perRequest) };
}

const bulkShipResponseSchema = successEnvelope(z.object({
    totalProcessed: z.number(),
    successCount: z.number(),
    failureCount: z.number(),
    results: z.array(bulkShipResultItemSchema),
    remaining: remainingOrderIdsSchema,
}));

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
        ...adminWriteErrorResponses,
        409: conflictResponse,
    }
});

app.openapi(archiveOrdersRoute, async (c) => {
    const db = c.get("db");
    const data = c.req.valid("json");
    const actingStaffId = requestStaffId(c);
    requireOneSelection(data.orders, data.matching);
    assertContactSearchAllowed(c, "matching.filter.search", data.matching?.filter.search);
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
    const slice = await listMatchingArchivableOrders(
        db,
        await orderMatchingFilter(db, c.env, data.matching.filter),
        readMatchingCursor(data.matching.cursor),
        storeLimits().lists.bulkPerRowSlice,
    );
    let processed = 0;
    try {
        if (slice.claims.length > 0) await archive(slice.claims);
        processed = slice.claims.length;
    } catch (error) {
        if (!(error instanceof AppError)) throw error;
        // One order in the slice cannot be archived now (a return in progress,
        // a payment still open): archive the others one by one and skip it.
        for (const claim of slice.claims) {
            try {
                await archive([claim]);
                processed += 1;
            } catch (single) {
                if (!(single instanceof AppError)) throw single;
            }
        }
    }
    return ok(c, {
        matching: { processed, skipped: slice.claims.length - processed, next: slice.next } satisfies MatchingResult,
    });
});

// ─── POST /bulk-ship ─────────────────────────────────────────────────────────

const bulkShipRoute = createRoute({
    operationId: "dashboard.orders.bulk_ship",
    permission: PERMISSIONS.ORDERS_MANAGE_SHIPMENTS,
    agent: { openWorld: true, batch: "forbidden" },
    when: "Use when booking couriers for several orders at once.",
    method: "post",
    path: "/bulk-ship",
    tags: ["Admin - Orders"],
    summary: "Bulk ship orders",
    description: "Books a courier for each listed order. One request handles the store's number of orders (fewer at small capacity); the rest come back in `remaining`.",
    request: { body: jsonBody(bulkShipOrderSchema) },
    responses: { 200: jsonResponse("Bulk ship results", bulkShipResponseSchema), ...adminWriteErrorResponses }
});

app.openapi(bulkShipRoute, (async (c: AdminRouteContext<typeof bulkShipRoute>) => {
    const db = c.get("db");
    const data = c.req.valid("json");
    const encryptionKey = getCredentialEncryptionKey(c.env as Record<string, unknown>);
    const { handled, remaining } = sliceForRequest(data.orderIds, storeLimits().bulkOrders.ship);
    const results = await bulkShipOrders(db, handled, data.providerId, data.options, encryptionKey, requestCourierProviders(c));
    const successCount = results.filter((r) => r.success).length;
    const newlyShippedResults = results.filter(isNewShipmentResult);
    const responseResults = results.map((result) => {
        const {
            availabilityTransitionVariantIds: _internalCacheSignal,
            ...responseResult
        } = result as typeof result & { availabilityTransitionVariantIds?: string[] };
        return responseResult;
    });

    const shipStaffId = requestStaffId(c);
    for (const result of newlyShippedResults) {
        await recordOrderEvent(db, {
            orderId: result.orderId,
            kind: "shipment_created",
            actorId: shipStaffId,
            data: { courierName: null, trackingId: result.shipment.data?.trackingId ?? null, final: true },
        });
    }

    await sendOrderNotificationsForStatus({
        db,
        send: notificationSender(c),
        orderIds: newlyShippedResults.map((result) => result.orderId),
        newStatus: "shipped",
        trackingByOrderId: Object.fromEntries(
            newlyShippedResults
                .map((result) => [result.orderId, result.shipment.data?.trackingId] as const)
                .filter((entry): entry is [string, string] => typeof entry[1] === "string" && entry[1].length > 0),
        ),
        dedupeKeyByOrderId: Object.fromEntries(
            newlyShippedResults.map((result) => [
                result.orderId,
                result.shipment.shipmentId
                    ? `shipment:${result.shipment.shipmentId}:order_shipped`
                    : `shipment:${result.orderId}:${result.shipment.data?.trackingId ?? "unknown"}:order_shipped`,
            ] as const),
        ),
        source: "bulk-ship",
    });

    return ok(c, {
        totalProcessed: results.length,
        successCount,
        failureCount: results.length - successCount,
        results: responseResults,
        remaining,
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
        success: z.boolean(),
        error: z.string().optional(),
    })),
    remaining: remainingOrderIdsSchema,
}));

const bulkConfirmRoute = createRoute({
    operationId: "dashboard.orders.bulk_confirm",
    permission: PERMISSIONS.ORDERS_CHANGE_STATUS,
    agent: { openWorld: true, batch: "forbidden" },
    when: "Use when confirming several new orders at once.",
    method: "post",
    path: "/bulk-confirm",
    tags: ["Admin - Orders"],
    summary: "Confirm several new orders",
    description: "Confirms each listed new order; each order's status, timeline line and customer message commit together, and a repeat with the same `requestKey` reports the orders it already confirmed as done. One request handles the store's number of orders; the rest come back in `remaining`.",
    request: { body: jsonBody(z.object({ orderIds: bulkOrderIdsSchema, requestKey: bulkRequestKeySchema })) },
    responses: { 200: jsonResponse("Per-order results", bulkActionResponseSchema), ...adminWriteErrorResponses },
});

app.openapi(bulkConfirmRoute, async (c) => {
    const db = c.get("db");
    const { orderIds, requestKey: bodyKey } = c.req.valid("json");
    const requestKey = bodyKey ? await principalBodyKey(c, "dashboard.orders.bulk_confirm", bodyKey) : undefined;
    const actingStaffId = requestStaffId(c);
    const limits = storeLimits().bulkOrders;
    const { handled, remaining } = sliceForRequest(orderIds, limits.confirm);
    const all = await bulkConfirmOrders(db, handled, {
        requestKey,
        actorId: actingStaffId,
        maxStockRepairs: limits.confirmStockRepairs,
    });
    // Orders over the request's stock-repair share go back with the rest.
    const results = all.filter((result) => !result.deferred);
    remaining.unshift(...all.filter((result) => result.deferred).map((result) => result.orderId));
    // The messages committed with their orders; one bounded sender takes them
    // after the response, and the scheduled drain sends whatever it leaves.
    const outboxIds = results.flatMap((result) => result.outboxId ? [result.outboxId] : []);
    if (outboxIds.length > 0) await notificationSender(c)(outboxIds);
    return ok(c, {
        results: results.map(({ orderId, success, error }) => ({ orderId, success, ...(error ? { error } : {}) })),
        remaining,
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
            orderIds: bulkOrderIdsSchema,
            courierName: z.string().trim().max(120).optional(),
            note: z.string().trim().max(500).optional(),
            requestKey: bulkRequestKeySchema,
        })),
    },
    responses: { 200: jsonResponse("Per-order results", bulkActionResponseSchema), ...adminWriteErrorResponses },
});

app.openapi(bulkFulfillRoute, async (c) => {
    const db = c.get("db");
    const { orderIds, courierName, note, requestKey: bodyKey } = c.req.valid("json");
    const requestKey = bodyKey ? await principalBodyKey(c, "dashboard.orders.bulk_fulfill", bodyKey) : undefined;
    const actingStaffId = requestStaffId(c);
    const { handled, remaining } = sliceForRequest(orderIds, storeLimits().bulkOrders.send);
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
        dedupeKeyByOrderId: Object.fromEntries(results
            .filter((result) => result.shipment?.statusChange)
            .map((result) => [result.orderId, `shipment:${result.shipment!.shipmentId}:order_shipped`])),
        source: "orders-bulk-fulfill",
    });
    return ok(c, {
        results: results.map(({ orderId, success, error }) => ({ orderId, success, ...(error ? { error } : {}) })),
        remaining,
    });
});

export { app as adminOrderBulkRoutes };
