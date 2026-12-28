import { z } from "@hono/zod-openapi";
import { createRoute } from "../../openapi/route";
import { adminRouter } from "./admin-router";
import type { Context } from "hono";
import {
    assertShipmentDeletable,
    bulkShipOrders,
    cancelCourierParcel,
    livedAgain,
    lookupUnknownOrderShipment,
    markOrderDelivered,
    PARCEL_COUNTED_FOR,
    processCodAction,
    reconcileOrderShipment,
    readClosedOrderQuestion,
    resolveCourierReport,
    sendParcelAgain,
    takeParcelBack,
    resolveUnknownOrderShipment,
} from "@scalius/core/modules/fulfilment";
import {
    GENERIC_ADMIN_ORDER_STATUS_TARGETS,
    heldCourierReport,
    keepOwedRefund,
    recordOrderEvent,
    settlePaymentIssue,
    updateOrderStatus,
    shipmentCreationOptionsSchema,
    unknownShipmentResolutionSchema,
} from "@scalius/core/modules/orders";
import {
    getShipments,
    getDeliveryProvider,
    getShipment,
    deleteShipmentRecord,
    getLatestShipment,
    openShipmentDocument,
    PARCEL_WAITS_FOR,
    whatWaits,
} from "@scalius/core/modules/delivery";
import { writeOrderRow } from "@scalius/core/modules/order-kernel";
import { deliveryShipments, codTracking, notificationOutbox, orders } from "@scalius/database/schema";
import { PERMISSIONS } from "@scalius/core/auth/rbac/permissions";
import { and, eq } from "drizzle-orm";
import { COURIER_SHIPMENT_STATUSES } from "@scalius/shared/shipment-state";
import { MAX_MINOR_AMOUNT } from "@scalius/shared/money";
import { NotFoundError, ForbiddenError, ValidationError } from "../../utils/api-error";
import { ok, created } from "../../utils/api-response";
import { getCredentialEncryptionKey } from "../../utils/encryption-key";
import {
  jsonBody,
  jsonResponse,
  successEnvelope,
} from "../../schemas/responses";
import { optionalOrderRevisionSchema, orderResourceSchema, readOrderResource } from "./order-resource";
import { deliveryShipmentSchema } from "../../schemas/entities";
import { nullableTimestampSchema, timestampSchema } from "../../schemas/timestamps";

import { afterCashCollected } from "./cash-collected";
import { getOrderNotificationTypeForStatus, sendOrderNotificationsForStatus } from "../../utils/order-notifications";
import { checkAndSyncShipmentStatus } from "./shipment-status-sync";
import { requestCourierProviders } from "../../plugins/providers/courier";
import { notificationSender } from "../../background/notification-sender";
import { requestStaffId, requireRecordPayment, requireStaffId } from "./request-actor";
import { principalBodyKey } from "./idempotency-key";
import { minorMoney } from "@scalius/shared/money-field";
import { contentDispositionAttachment } from "@scalius/shared/digital";

const app = adminRouter();

// ─── Inline response schemas ────────────────────────────────────────────────

const codTrackingSchema = z.object({
    id: z.string(),
    orderId: z.string(),
    deliveryAttempts: z.number(),
    lastAttemptAt: z.union([z.string(), z.number()]).nullable(),
    codStatus: z.string(),
    failureReason: z.string().nullable(),
    failureNote: z.string().nullable(),
    collectedBy: z.string().nullable(),
    collectedAmountMinor: minorMoney(z.number().int(), "named").nullable(),
    /** The order's currency, which `collectedAmountMinor` is in. */
    currency: z.string(),
    collectedAt: z.union([z.string(), z.number()]).nullable(),
    receiptUrl: z.string().nullable(),
    createdAt: z.union([z.string(), z.number()]),
    updatedAt: z.union([z.string(), z.number()]),
}).nullable();

const codActionResponseSchema = successEnvelope(z.object({
    message: z.string(),
}));

const enhancedShipmentSchema = deliveryShipmentSchema.extend({
    providerName: z.string().nullable(),
    lastChecked: nullableTimestampSchema,
}).passthrough();

const refreshedShipmentSchema = deliveryShipmentSchema.extend({
    providerName: z.string().nullable(),
    providerType: z.string().nullable(),
    lastChecked: z.string(),
    statusChanged: z.boolean(),
    orderStatusUpdate: z.boolean(),
}).passthrough();

const reconcileShipmentResponseSchema = successEnvelope(z.object({
    status: z.literal("repaired"),
    orderId: z.string(),
    shipmentId: z.string(),
    orderStatus: z.string(),
    shipmentStatus: z.string(),
    orderStatusChanged: z.boolean(),
    inventoryReconciled: z.boolean(),
    claimCleared: z.boolean(),
    trackingId: z.string().nullable(),
    message: z.string(),
}));

const unknownShipmentResolutionResponseSchema = successEnvelope(z.discriminatedUnion("status", [
    z.object({
        status: z.literal("repaired"),
        resolution: z.enum(["provider_confirmed_existing", "merchant_confirmed_existing"]),
        orderId: z.string(),
        shipmentId: z.string(),
        orderStatus: z.string(),
        shipmentStatus: z.string(),
        orderStatusChanged: z.boolean(),
        inventoryReconciled: z.boolean(),
        claimCleared: z.boolean(),
        trackingId: z.string().nullable(),
        message: z.string(),
    }),
    z.object({
        status: z.literal("released"),
        resolution: z.enum(["merchant_confirmed_not_created", "merchant_confirmed_cancelled"]),
        orderId: z.string(),
        shipmentId: z.string(),
        claimCleared: z.literal(true),
        orderVersion: z.number().int().min(1),
        message: z.string(),
    }),
]));

/** Not cancelled: a repair cancels only an order whose money all went back, and the refund told the buyer. */
const RECONCILE_NOTIFICATION_STATUSES = new Set(["shipped", "delivered", "returned"]);

/**
 * The buyer hears what a repair changed. One that finds the order there already
 * sends only what an earlier run left unsaid (it died before its message);
 * of an order that lives again nothing was, for staff speak to the buyer.
 */
async function notifyRepairedOrder(
    c: Context<{ Bindings: Env }>,
    orderId: string,
    shipmentId: string,
    result: { orderStatus: string; orderStatusChanged: boolean; trackingId?: string | null },
    source: string,
) {
    const notificationType = RECONCILE_NOTIFICATION_STATUSES.has(result.orderStatus) ? getOrderNotificationTypeForStatus(result.orderStatus) : null;
    if (!notificationType) return;
    const db = c.get("db");
    if (!result.orderStatusChanged) {
        const told = await db.select({ id: notificationOutbox.id }).from(notificationOutbox)
            .where(and(eq(notificationOutbox.orderId, orderId), eq(notificationOutbox.notificationType, notificationType)))
            .limit(1).get();
        if (told || await livedAgain(db, orderId)) return;
    }
    await sendOrderNotificationsForStatus({
        db,
        send: notificationSender(c),
        orderIds: [orderId],
        newStatus: result.orderStatus,
        parcelByOrderId: { [orderId]: { shipmentId, trackingId: result.trackingId } },
        source,
    });
}

// ─── PUT /:id/status ─────────────────────────────────────────────────────────

/**
 * Where each status the editor does not set is recorded, with the goods or
 * money that move with it: in plain words for a person, and the operations
 * for agents and dashboard callers and the app API's names for apps (in
 * `details` only: each surface words them for its caller).
 */
export const STATUS_SET_ELSEWHERE: Readonly<Record<"shipped" | "delivered" | "returned" | "refunded", { words: string; operations: readonly string[]; appOperations: readonly string[] }>> = {
    shipped: {
        words: "An order is marked shipped when it is sent: by your own rider or a courier booking.",
        operations: ["dashboard.orders.fulfillment_create", "dashboard.orders.create_shipment"],
        appOperations: ["fulfillments.create", "shipments.create"],
    },
    delivered: {
        words: "An order is marked delivered when its cash is collected or it is marked delivered after everything is sent.",
        operations: ["dashboard.orders.cod_update", "dashboard.orders.mark_delivered"],
        appOperations: ["orders.mark_delivered"],
    },
    returned: {
        words: "An order is marked returned when its parcel comes back or its return is received.",
        operations: ["dashboard.orders.cod_update", "dashboard.orders.return_create"],
        appOperations: ["returns.create"],
    },
    refunded: {
        words: "An order is marked refunded when its money is refunded.",
        operations: ["dashboard.orders.refund"],
        appOperations: ["refunds.create"],
    },
};

/**
 * The status editor's refusal of a status another operation records, in the
 * schema itself so every validator built from it (the route, an agent's
 * check before approval) answers it the same way.
 */
const statusSetHere = z.preprocess((value, ctx) => {
    if (typeof value === "string" && Object.hasOwn(STATUS_SET_ELSEWHERE, value)) {
        const elsewhere = STATUS_SET_ELSEWHERE[value as keyof typeof STATUS_SET_ELSEWHERE];
        ctx.addIssue({
            code: "custom",
            message: `${elsewhere.words} It is not set here.`,
            input: value,
            params: { reason: "status_set_elsewhere", field: "status", status: value, operations: elsewhere.operations, appOperations: elsewhere.appOperations },
        });
    }
    return value;
}, z.enum(GENERIC_ADMIN_ORDER_STATUS_TARGETS));

const updateStatusRoute = createRoute({
    operationId: "dashboard.orders.update_status",
    permission: PERMISSIONS.ORDERS_CHANGE_STATUS,
    agent: { revision: "optional", openWorld: true, batch: "forbidden" },
    when: "Use when confirming, cancelling (puts reserved stock back) or completing a delivered order. Shipping, returns and refunds have their own operations.",
    method: "put",
    path: "/{id}/status",
    tags: ["Admin - Orders"],
    summary: "Update order status",
    request: {
        params: z.object({ id: z.string() }),
        body: jsonBody(z.object({
            status: statusSetHere.openapi({
                description: "The statuses this editor sets. Shipped, delivered, returned and refunded are recorded by the operations that move the goods and money; asking for one here is refused with those operations in `details.operations` (agents) and `details.appOperations` (apps).",
            }),
            /** Why an order is cancelled; recorded on the timeline. */
            reason: z.enum(["customer_changed_mind", "unreachable", "fake_order", "out_of_stock", "other"]).optional(),
            notifyCustomer: z.boolean().optional().openapi({
                description: "False sends the customer no message about this change (a test or duplicate order). Default true.",
            }),
            expectedRevision: optionalOrderRevisionSchema,
        })),
    },
    responses: { 200: jsonResponse("The order after the change", successEnvelope(orderResourceSchema)) },
    onlyErrors: [400, 401, 403, 404, 409],
});

/** Hands the message rows a command committed with its change to the sender (the drain sends any it misses). */
async function sendCommittedNotifications(c: Parameters<typeof notificationSender>[0], outboxIds: readonly string[] | undefined) {
    if (outboxIds && outboxIds.length > 0) await notificationSender(c)(outboxIds);
}

app.openapi(updateStatusRoute, async (c) => {
    const db = c.get("db");
    const orderId = c.req.valid("param").id;
    const data = c.req.valid("json");
    // The change, its timeline line and its customer message commit together.
    const result = await updateOrderStatus(db, orderId, data.status, { expectedVersion: data.expectedRevision }, {
        event: {
            actorId: requestStaffId(c),
            ...(data.status === "cancelled" && data.reason ? { data: { reason: data.reason } } : {}),
        },
        ...(data.notifyCustomer !== false ? { notify: { source: "orders-status-update" } } : {}),
    });
    await sendCommittedNotifications(c, result.outboxIds);

    return ok(c, { order: await readOrderResource(db, orderId) });
});

// ─── POST /:id/refund-kept ───────────────────────────────────────────────────

const keepOwedRefundRoute = createRoute({
    operationId: "dashboard.orders.refund_owed_keep",
    permission: PERMISSIONS.ORDERS_REFUND,
    agent: { impact: "money", batch: "forbidden" },
    when: "Use when the merchant keeps the rest of a partly refunded return (a restocking fee) so no refund stays owed.",
    method: "post",
    path: "/{id}/refund-kept",
    tags: ["Admin - Orders"],
    summary: "Keep the refund owed on an order (a restocking fee)",
    description: "A return refunded only in part: the rest of the received items' value is kept, recorded on the timeline (`refund_kept`), and the order stops showing a refund owed. Refused when nothing is owed.",
    request: { params: z.object({ id: z.string() }), body: jsonBody(z.object({}).strict()) },
    responses: { 200: jsonResponse("What was kept", successEnvelope(z.object({ keptMinor: z.number().int().min(0), replayed: z.boolean() }))) },
    onlyErrors: [400, 401, 403, 404, 409],
});

app.openapi(keepOwedRefundRoute, async (c) => {
    const result = await keepOwedRefund(c.get("db"), c.req.valid("param").id, requestStaffId(c));
    return ok(c, result);
});

// ─── POST /:id/payment-issues/:issueId/settle ───────────────────────────────

const settlePaymentIssueRoute = createRoute({
    operationId: "dashboard.orders.payment_issue_settle",
    permission: PERMISSIONS.ORDERS_REFUND,
    agent: { impact: "money", batch: "forbidden" },
    when: "Use when staff checked a payment update the store could not apply (listed as payment issues by dashboard.orders.payments) with the provider, and the order needs no more work for it.",
    method: "post",
    path: "/{id}/payment-issues/{issueId}/settle",
    tags: ["Admin - Orders"],
    summary: "Settle a payment update the store could not apply",
    description: "Ends one payment update that failed or waits for staff, with the reason, which stays on the timeline (`payment_issue_settled`). No money moves: refund the buyer or record the payment first. Refused for an update the store still works on by itself.",
    request: {
        params: z.object({ id: z.string(), issueId: z.string().max(400) }),
        body: jsonBody(z.object({ reason: z.string().trim().min(1).max(500) }).strict()),
    },
    responses: { 200: jsonResponse("Whether it was settled before", successEnvelope(z.object({ replayed: z.boolean() }))) },
    onlyErrors: [400, 401, 403, 404, 409],
});

app.openapi(settlePaymentIssueRoute, async (c) => {
    const { id: orderId, issueId } = c.req.valid("param");
    return ok(c, await settlePaymentIssue(c.get("db"), { orderId, issueId, reason: c.req.valid("json").reason, actorId: requestStaffId(c) }));
});

// ─── POST /:id/mark-delivered ────────────────────────────────────────────────

const markDeliveredRoute = createRoute({
    operationId: "dashboard.orders.mark_delivered",
    permission: PERMISSIONS.ORDERS_MANAGE_SHIPMENTS,
    agent: { revision: "optional", openWorld: true, batch: "forbidden" },
    when: "Use when an order your own rider delivered in full should be marked delivered (its cash on delivery is recorded later with dashboard.orders.cod_update).",
    method: "post",
    path: "/{id}/mark-delivered",
    tags: ["Admin - Orders"],
    summary: "Mark an order your own rider delivered in full as delivered",
    description: "Refused while anything is unsent. A paid order, an invoice, or a cash on delivery order whose cash is remitted later: the order stays unpaid until the cash is recorded (POST /{id}/cod, `collected`), which is also allowed on a delivered order.",
    request: {
        params: z.object({ id: z.string() }),
        body: jsonBody(z.object({
            expectedRevision: optionalOrderRevisionSchema,
            notifyCustomer: z.boolean().optional().openapi({ description: "False sends the customer no delivered message. Default true." }),
        }).strict()),
    },
    responses: { 200: jsonResponse("The delivered order", successEnvelope(orderResourceSchema)) },
    onlyErrors: [400, 401, 403, 404, 409],
});

app.openapi(markDeliveredRoute, async (c) => {
    const db = c.get("db");
    const orderId = c.req.valid("param").id;
    const { expectedRevision, notifyCustomer } = c.req.valid("json");
    const result = await markOrderDelivered(db, orderId, { expectedVersion: expectedRevision }, {
        event: { actorId: requestStaffId(c) },
        ...(notifyCustomer !== false ? { notify: { source: "orders-mark-delivered" } } : {}),
    });
    await sendCommittedNotifications(c, result.outboxIds);

    return ok(c, { order: await readOrderResource(db, orderId) });
});

// ─── GET /:id/cod ────────────────────────────────────────────────────────────

const getCodRoute = createRoute({
    operationId: "dashboard.orders.cod_get",
    permission: PERMISSIONS.ORDERS_VIEW,
    when: "Use when checking a cash-on-delivery order's collection status.",
    method: "get",
    path: "/{id}/cod",
    tags: ["Admin - Orders"],
    summary: "Get COD tracking for an order",
    request: { params: z.object({ id: z.string() }) },
    responses: { 200: jsonResponse("COD tracking info", successEnvelope(z.object({ tracking: codTrackingSchema }))) },
    onlyErrors: [],
});

app.openapi(getCodRoute, async (c) => {
    const orderId = c.req.valid("param").id;
    const row = await c.get("db").select({
        tracking: codTracking,
        currency: orders.currencyCode,
    }).from(codTracking)
        .innerJoin(orders, eq(orders.id, codTracking.orderId))
        .where(eq(codTracking.orderId, orderId))
        .get();
    if (!row) return ok(c, { tracking: null });
    return ok(c, { tracking: { ...row.tracking, currency: row.currency } });
});

// ─── POST /:id/cod ───────────────────────────────────────────────────────────

const codActionSchema = z.discriminatedUnion("action", [
    z.object({
        action: z.literal("start"),
    }),
    z.object({
        action: z.literal("collected"),
        collectedBy: z.string().trim().min(1, "Collector name is required"),
        collectedAmountMinor: minorMoney(z.number().int("Send the collected amount in whole minor units").positive("Collected amount must be greater than zero").max(MAX_MINOR_AMOUNT), "order").openapi({
            description: "All the cash the rider brought, in minor units of the order's currency: at least the balance due. What is above it, or all of it when the order was paid online meanwhile, is listed as money to return to the customer.",
        }),
        receiptUrl: z.string().trim().optional(),
    }),
    z.object({
        action: z.literal("failed"),
        reason: z.enum(["not_home", "refused", "no_cash", "wrong_address", "other"]),
        notes: z.string().trim().optional(),
    }),
]);

const postCodRoute = createRoute({
    operationId: "dashboard.orders.cod_update",
    // Collecting the cash also needs the right to record payments; the handler asks by action.
    permission: { anyOf: [PERMISSIONS.ORDERS_EDIT, PERMISSIONS.ORDERS_RECORD_PAYMENT] },
    agent: { risk: "financial", openWorld: true, batch: "forbidden" },
    when: "Use when an unpaid online order will be paid in cash instead (start), the rider or courier brought the cash of a cash on delivery order (collected), or a delivery failed; refunds need the cash first.",
    method: "post",
    path: "/{id}/cod",
    tags: ["Admin - Orders"],
    summary: "Turn an unpaid online order into cash on delivery, collect its cash, or record a failed delivery",
    request: { params: z.object({ id: z.string() }), body: jsonBody(codActionSchema) },
    responses: { 200: jsonResponse("COD action processed", codActionResponseSchema) },
    onlyErrors: [400, 401, 403, 404, 409],
});

app.openapi(postCodRoute, async (c) => {
    const db = c.get("db");
    const orderId = c.req.valid("param").id;
    const data = c.req.valid("json");
    // Collected cash is a recorded payment; a failed delivery is an order edit.
    if (data.action === "collected") requireRecordPayment(c);
    else if (!c.get("adminPermissions").has(PERMISSIONS.ORDERS_EDIT)) throw new ForbiddenError("You don't have permission to edit orders.");
    // Collected writes its timeline line and customer message in the same
    // batch as the cash it announces.
    const result = await processCodAction(db, orderId, data, { actorId: requestStaffId(c) });
    const { availabilityTransitionVariantIds: _availabilityTransitionVariantIds, outboxIds, ...responseData } = result;

    if (data.action === "failed") {
        await recordOrderEvent(db, { orderId, kind: "cod_failed", actorId: requestStaffId(c), body: data.notes || null, data: { reason: data.reason } });
    }
    if (data.action === "collected") await afterCashCollected(c, db, [orderId], outboxIds);
    else await sendCommittedNotifications(c, outboxIds);

    return ok(c, responseData);
});

// ─── GET /:id/shipments ──────────────────────────────────────────────────────

const getShipmentsRoute = createRoute({
    operationId: "dashboard.orders.shipments",
    permission: PERMISSIONS.ORDERS_VIEW,
    when: "Use when asked where an order's parcel is, or which tracking code or courier it has: its shipments and their tracking.",
    method: "get",
    path: "/{id}/shipments",
    tags: ["Admin - Orders"],
    summary: "Get order shipments",
    request: { params: z.object({ id: z.string() }) },
    responses: { 200: jsonResponse("Order shipments", successEnvelope(z.array(enhancedShipmentSchema.extend({
        waiting: z.object({ parcelStatus: z.enum(COURIER_SHIPMENT_STATUSES).nullable(), waitsFor: z.enum(PARCEL_WAITS_FOR) }).nullable()
            .openapi({ description: "Of a parcel that waits for staff (`reconcile_required`), both facts: where its courier says it is now, and what waits: staff's answer to a report (`courier_report`), the order that could not follow it (`order`) or its booking (`booking`). Null for any other." }),
        closedOrder: z.object({ orderStatus: z.string(), returnedAmount: z.number(), totalAmount: z.number(), neverLeft: z.array(z.object({ orderItemId: z.string(), quantity: z.number().int() })), takenIn: z.object({ at: nullableTimestampSchema, by: z.string().nullable() }).nullable() }).optional()
            .openapi({ description: "Only on a parcel its courier delivered although the order was over, or staff have its items: who has it is staff's to say (shipment_reconcile)." }),
    })))) },
    onlyErrors: [],
});

app.openapi(getShipmentsRoute, async (c) => {
    const orderId = c.req.valid("param").id;
    const db = c.get("db");
    const shipments = await getShipments(db, orderId);

    // Held for a decision is one parcel of an order at most: no other reads anything more.
    const held = shipments.find((shipment) => heldCourierReport(shipment));
    const closedOrder = held ? await readClosedOrderQuestion(db, orderId, held.id, heldCourierReport(held)!.reportedStatus) : null;
    const enhancedShipments = shipments.map((shipment) => ({
        ...shipment,
        providerName: shipment.providerName || shipment.providerType,
        lastChecked: shipment.lastChecked || shipment.updatedAt,
        waiting: whatWaits(shipment),
        ...(closedOrder && shipment.id === held!.id ? { closedOrder } : {}),
    }));

    return ok(c, enhancedShipments);
});

// ─── POST /:id/shipments ─────────────────────────────────────────────────────

export const createShipmentBodySchema = z.object({
    providerId: z.string().trim().min(1).max(180),
    options: shipmentCreationOptionsSchema.optional(),
}).strict();

const createShipmentRoute = createRoute({
    operationId: "dashboard.orders.create_shipment",
    permission: PERMISSIONS.ORDERS_MANAGE_SHIPMENTS,
    agent: { openWorld: true, batch: "forbidden" },
    when: "Use when booking a courier (Pathao, Steadfast, RedX...) for an order's parcel: creates the shipment and fulfils the order.",
    method: "post",
    path: "/{id}/shipments",
    tags: ["Admin - Orders"],
    summary: "Create a shipment for an order",
    request: { params: z.object({ id: z.string() }), body: jsonBody(createShipmentBodySchema) },
    responses: { 201: jsonResponse("Shipment created", successEnvelope(enhancedShipmentSchema)) },
    onlyErrors: [400, 401, 403, 404],
});

app.openapi(createShipmentRoute, async (c) => {
    const { shipment, providerName, lastChecked } = await bookOrderShipment(c, c.req.valid("param").id, c.req.valid("json"));
    return created(c, {
        ...shipment,
        providerName: providerName || shipment.providerType,
        lastChecked: lastChecked.toISOString(),
    });
});

/**
 * Books a courier for an order and records its effects (timeline, the
 * buyer's shipped notification). Shared by `dashboard.orders.create_shipment`
 * and `dashboard.resources.shipments.create`.
 */
export async function bookOrderShipment(
    c: Context<{ Bindings: Env }>,
    orderId: string,
    data: z.infer<typeof createShipmentBodySchema>,
) {
    const db = c.get("db");

    const encryptionKey = getCredentialEncryptionKey(c.env as Record<string, unknown>);
    const [shipmentResult] = await bulkShipOrders(
        db,
        [orderId],
        data.providerId,
        data.options ?? {},
        encryptionKey,
        requestCourierProviders(c),
        requestStaffId(c),
        true,
    );

    if (!shipmentResult?.success) {
        const errorMessage = typeof shipmentResult?.error === "string"
            ? shipmentResult.error
            : "Failed to create shipment";
        console.error(`Failed to create shipment for order ${orderId}: ${errorMessage}`);
        throw new ValidationError(errorMessage, shipmentResult?.code ? { reason: shipmentResult.code } : undefined);
    }

    const provider = await getDeliveryProvider(db, data.providerId);
    const createdShipmentRecord = await getLatestShipment(db, orderId);

    if (!createdShipmentRecord) {
        throw new NotFoundError("Failed to retrieve created shipment");
    }

    const now = new Date();
    await writeOrderRow(db, orderId, db.update(deliveryShipments).set({ lastChecked: now }).where(eq(deliveryShipments.id, createdShipmentRecord.id)));

    if (shipmentResult.outboxIds?.length) await notificationSender(c)(shipmentResult.outboxIds);

    return { shipment: createdShipmentRecord, providerName: provider?.name ?? null, lastChecked: now };
}

// ─── GET /:id/shipments/:shipmentId ──────────────────────────────────────────

const getShipmentRoute = createRoute({
    operationId: "dashboard.orders.shipment_get",
    permission: PERMISSIONS.ORDERS_VIEW,
    when: "Use when reading one courier shipment.",
    method: "get",
    path: "/{id}/shipments/{shipmentId}",
    tags: ["Admin - Orders"],
    summary: "Get a specific shipment",
    request: { params: z.object({ id: z.string(), shipmentId: z.string() }) },
    responses: { 200: jsonResponse("Shipment details", successEnvelope(deliveryShipmentSchema)) },
    onlyErrors: [404],
});

app.openapi(getShipmentRoute, async (c) => {
    const { id: orderId, shipmentId } = c.req.valid("param");
    const db = c.get("db");

    const shipment = await getShipment(db, shipmentId);
    if (!shipment) throw new NotFoundError("Shipment not found");
    if (shipment.orderId !== orderId) throw new NotFoundError("Shipment not found on this order");

    return ok(c, shipment);
});

// ─── GET /:id/shipments/:shipmentId/documents/:position ───────────────────────
// A courier app wrote this file and it names a buyer: staff save it, nothing opens or keeps it on the way.

app.openapi(createRoute({
    operationId: "dashboard.orders.shipment_document",
    permission: PERMISSIONS.ORDERS_VIEW,
    agent: { exposure: "excluded", sensitive: true, reason: "A courier's label shows the buyer's name, phone and address and is printed by staff; agents read the shipment and its tracking." },
    when: "Use when printing the label or another paper of a courier shipment.",
    method: "get",
    path: "/{id}/shipments/{shipmentId}/documents/{position}",
    tags: ["Admin - Orders"],
    summary: "Download a paper the store keeps for a shipment",
    request: { params: z.object({ id: z.string(), shipmentId: z.string(), position: z.coerce.number().int().min(0).max(4) }) },
    responses: {
        200: { description: "The PDF, as an attachment", content: { "application/pdf": { schema: z.string().openapi({ format: "binary" }) } } },
    },
    onlyErrors: [401, 403, 404],
}), (async (c: Context<{ Bindings: Env }>) => {
    requireStaffId(c, "Sign in to download this paper.");
    const { id: orderId, shipmentId, position } = c.req.param() as { id: string; shipmentId: string; position: string };
    const paper = await openShipmentDocument(c.get("db"), c.env.BUCKET, { orderId, shipmentId, position: Number(position) });
    return new Response(paper.body, {
        headers: {
            "Content-Type": "application/pdf",
            "Content-Length": String(paper.size),
            "Content-Disposition": contentDispositionAttachment(paper.filename),
            "X-Content-Type-Options": "nosniff",
            "Cache-Control": "private, no-store",
            "Content-Security-Policy": "default-src 'none'; sandbox",
            "Referrer-Policy": "no-referrer",
            "Cross-Origin-Resource-Policy": "same-site",
        },
    });
}) as never);

// ─── DELETE /:id/shipments/:shipmentId ───────────────────────────────────────

const deleteShipmentRoute = createRoute({
    operationId: "dashboard.orders.shipment_delete",
    permission: PERMISSIONS.ORDERS_MANAGE_SHIPMENTS,
    agent: { risk: "destructive", openWorld: true, batch: "forbidden" },
    when: "Use when deleting a mistaken courier shipment.",
    method: "delete",
    path: "/{id}/shipments/{shipmentId}",
    tags: ["Admin - Orders"],
    summary: "Delete a shipment",
    request: { params: z.object({ id: z.string(), shipmentId: z.string() }) },
    responses: { 200: jsonResponse("Shipment deleted", successEnvelope(z.object({}))) },
    onlyErrors: [400, 401, 403, 404, 409],
});

app.openapi(deleteShipmentRoute, async (c) => {
    const { id: orderId, shipmentId } = c.req.valid("param");
    const db = c.get("db");

    const shipment = await getShipment(db, shipmentId);
    if (!shipment) throw new NotFoundError("Shipment not found");
    if (shipment.orderId !== orderId) throw new NotFoundError("Shipment not found on this order");

    await assertShipmentDeletable(db, shipmentId);
    await deleteShipmentRecord(db, shipmentId, c.env.BUCKET);
    return ok(c, {});
});

// ─── POST /:id/shipments/{shipmentId}/refresh ─────────────────────────────────

const refreshShipmentRoute = createRoute({
    operationId: "dashboard.orders.shipment_refresh",
    permission: PERMISSIONS.ORDERS_MANAGE_SHIPMENTS,
    agent: { openWorld: true, batch: "forbidden" },
    when: "Use when checking a parcel's courier status and tracking now.",
    method: "post",
    path: "/{id}/shipments/{shipmentId}/refresh",
    tags: ["Admin - Orders"],
    summary: "Refresh shipment status and update order",
    request: { params: z.object({ id: z.string(), shipmentId: z.string() }) },
    responses: { 200: jsonResponse("Shipment refreshed", successEnvelope(refreshedShipmentSchema)) },
    onlyErrors: [400, 401, 403, 404, 409, 503],
});

app.openapi(refreshShipmentRoute, async (c) => {
    const { id: orderId, shipmentId } = c.req.valid("param");
    const db = c.get("db");

    const shipment = await getShipment(db, shipmentId);
    if (!shipment) throw new NotFoundError("Shipment not found");
    if (shipment.orderId !== orderId) throw new ValidationError("Shipment does not belong to this order");

    const encryptionKey = getCredentialEncryptionKey(c.env as Record<string, unknown>);
    const result = await checkAndSyncShipmentStatus({
        db,
        shipment,
        encryptionKey,
        couriers: requestCourierProviders(c),
        c,
        source: "orders-shipment-refresh",
    });

    return ok(c, result.payload);
});

// ─── POST /:id/shipments/{shipmentId}/cancel ──────────────────────────────────

const cancelShipmentRoute = createRoute({
    operationId: "dashboard.orders.shipment_cancel",
    permission: PERMISSIONS.ORDERS_MANAGE_SHIPMENTS,
    agent: { openWorld: true, batch: "forbidden" },
    when: "Use when a booked parcel nobody has picked up must not go: asks its courier to cancel the booking.",
    method: "post",
    path: "/{id}/shipments/{shipmentId}/cancel",
    tags: ["Admin - Orders"],
    summary: "Ask the courier to cancel a booked parcel",
    description: "Waits up to 10 seconds for the courier. Only its `cancelled` changes anything: the units are back in the store and the order can be booked or cancelled. With any other outcome the parcel may still be on its way.",
    request: { params: z.object({ id: z.string(), shipmentId: z.string() }) },
    responses: {
        200: jsonResponse("What the courier answered", successEnvelope(z.object({
            outcome: z.enum(["cancelled", "refused", "requested", "no_answer", "moved"]).openapi({
                description: "`cancelled`: done. `refused`: the courier goes on with the parcel and collects its cash. `requested`: it decides later. `no_answer`: nobody knows whether it heard. `moved`: it reported another state while it was asked (`shipmentStatus`).",
            }),
            courierName: z.string(),
            message: z.string().nullable().openapi({ description: "The courier's own words, when it gave any." }),
            shipmentStatus: z.string(),
        }))),
    },
    onlyErrors: [400, 401, 403, 404, 409, 503],
});

app.openapi(cancelShipmentRoute, async (c) => {
    const { id: orderId, shipmentId } = c.req.valid("param");
    const { outcome, courierName, message, shipmentStatus } = await cancelCourierParcel(c.get("db"), {
        orderId,
        shipmentId,
        actorId: requestStaffId(c),
        encryptionKey: getCredentialEncryptionKey(c.env as Record<string, unknown>),
        couriers: requestCourierProviders(c),
    });
    return ok(c, { outcome, courierName, message, shipmentStatus });
});

// ─── POST /:id/shipments/{shipmentId}/back ────────────────────────────────────

const shipmentBackRoute = createRoute({
    operationId: "dashboard.orders.shipment_back",
    permission: PERMISSIONS.ORDERS_MANAGE_SHIPMENTS,
    // Units go on sale and an order's money changes: approved like a return's receipt.
    agent: { impact: "money", openWorld: true, batch: "forbidden" },
    when: "Use when a parcel is in the shop again, or never left: puts its items back in stock. Only for a parcel somebody has seen.",
    method: "post",
    path: "/{id}/shipments/{shipmentId}/back",
    tags: ["Admin - Orders"],
    summary: "Take a parcel back into the shop",
    description: "Makes one received return of what the parcel carried and puts the units back where they left, whatever its courier said last. The order becomes returned once nothing of it is left with the buyer, on its way or unsent; a cancelled order stays cancelled. A second call answers `already` and changes nothing.",
    request: {
        params: z.object({ id: z.string(), shipmentId: z.string() }),
        body: jsonBody(z.object({
            lines: z.array(z.object({
                orderItemId: z.string().min(1).max(180),
                quantity: z.number().int().min(0).max(100_000).openapi({ description: "Units that came back." }),
                good: z.number().int().min(0).max(100_000).openapi({ description: "Of them, those that can be sold again. The others count as damaged or missing." }),
            }).strict()).min(1).max(500).optional().openapi({
                description: "Only when something is not as expected. Left out, every unit is back and good. A partly delivered parcel needs it: its courier does not say how many units the buyer kept.",
            }),
            countedFor: z.enum(PARCEL_COUNTED_FOR).optional().openapi({
                description: "Beside `lines`, and only there: the parcel they were counted for. `kept_in_part` when the parcel is `partial_delivered` (the numbers say what came back), else `coming_back` (every unit is back, the numbers say what is good). If the courier has moved it on since, the answer is 409 `parcel_moved` with `now`, and nothing is written.",
            }),
            notes: z.string().trim().max(500).optional(),
            sendAgain: z.boolean().optional().openapi({
                description: "The units stay this order's, to be sent to the same customer again: the order goes back to confirmed, nothing is returned or put on sale, and the customer is told nothing. Not with `lines`, and not for a delivered, cancelled or refunded order.",
            }),
        }).strict().refine((body) => !(body.sendAgain && body.lines), { message: "Send the parcel again whole, or say what came back; not both." })
            .refine((body) => Boolean(body.lines) === Boolean(body.countedFor), { path: ["countedFor"], message: "Say with `lines`, and only with them, which parcel they were counted for." })),
    },
    responses: {
        200: jsonResponse("The parcel is back", successEnvelope(z.object({
            outcome: z.enum(["taken", "already"]),
            returnId: z.string().nullable(),
            orderStatus: z.string(),
            restockedQuantity: z.number().int(),
            ended: z.object({ as: z.enum(["returned", "sent_again"]), at: timestampSchema, by: z.string().nullable() }).nullable()
                .openapi({ description: "With `already`: the end that won, when, and who pressed. Null when no press ended the parcel." }),
        }))),
    },
    onlyErrors: [400, 401, 403, 404, 409],
});

app.openapi(shipmentBackRoute, async (c) => {
    const { id: orderId, shipmentId } = c.req.valid("param");
    const { lines, countedFor, notes, sendAgain } = c.req.valid("json");
    const actorId = requestStaffId(c);
    const { outcome, ended, returnId, orderStatus, restockedQuantity, outboxIds } = sendAgain
        ? await sendParcelAgain(c.get("db"), { orderId, shipmentId, actorId })
        : await takeParcelBack(c.get("db"), { orderId, shipmentId, actorId, lines, countedFor, notes: notes || null });
    await sendCommittedNotifications(c, outboxIds);
    return ok(c, { outcome, ended, returnId, orderStatus, restockedQuantity });
});

// ─── POST /:id/shipments/{shipmentId}/reconcile ─────────────────────────────

const reconcileShipmentRoute = createRoute({
    operationId: "dashboard.orders.shipment_reconcile",
    permission: PERMISSIONS.ORDERS_MANAGE_SHIPMENTS,
    // An order that was over can live again and ask for its price: approved like money.
    agent: { impact: "money", openWorld: true, batch: "forbidden" },
    when: "Use when a shipment's sync lock is stuck, or its courier's report waits for a decision.",
    method: "post",
    path: "/{id}/shipments/{shipmentId}/reconcile",
    tags: ["Admin - Orders"],
    summary: "Repair a shipment reconciliation lock",
    request: {
        params: z.object({ id: z.string(), shipmentId: z.string() }),
        body: {
            required: true,
            content: {
                "application/json": {
                    // A courier's report needs staff's choice (apply it, or keep the shipment as it was), for the report they saw.
                    schema: z.object({
                        courierReport: z.enum(["apply", "keep", "back"]).optional().openapi({
                            description: "`apply`: what the courier says is true. A delivered parcel of a cancelled or refunded order makes the order delivered again, with the price of the units that left and the delivery due (units that never left are off it); nobody is told, and it needs the right to change an order's status. `keep`: the parcel stays as it was. `back`: as `keep`, and what the parcel carries is taken back into the shop.",
                        }),
                        report: z.object({ status: z.string().min(1).max(64), rawStatus: z.string().max(200) }).strict().optional(),
                    }).strict().refine((body) => !body.courierReport || body.report, { message: "Name the courier's report you decide on.", path: ["report"] }),
                },
            },
        },
    },
    responses: { 200: jsonResponse("Shipment reconciliation repaired", reconcileShipmentResponseSchema) },
    onlyErrors: [400, 401, 403, 404, 409, 503],
});

app.openapi(reconcileShipmentRoute, async (c) => {
    const { id: orderId, shipmentId } = c.req.valid("param");
    const body = c.req.valid("json");
    const db = c.get("db");
    const permissions = c.get("adminPermissions") as ReadonlySet<string> | undefined;

    const result = body.courierReport && body.report
        ? await resolveCourierReport(db, orderId, shipmentId, body.courierReport, body.report, { actorId: requestStaffId(c), changesOrders: Boolean(permissions?.has(PERMISSIONS.ORDERS_CHANGE_STATUS)) })
        : { ...await reconcileOrderShipment(db, orderId, shipmentId), livesAgain: undefined, outboxIds: undefined };
    const { availabilityTransitionVariantIds: _availabilityTransitionVariantIds, livesAgain, outboxIds, ...responseData } = result;
    if (outboxIds) await sendCommittedNotifications(c, outboxIds);
    // The buyer hears nothing of an order that lives again: staff speak to him first.
    if (livesAgain || outboxIds) return ok(c, responseData);

    await notifyRepairedOrder(c, orderId, shipmentId, result, "orders-shipment-reconcile");

    return ok(c, responseData);
});

const unknownShipmentLookupRoute = createRoute({
    operationId: "dashboard.orders.shipment_unknown_lookup",
    permission: PERMISSIONS.ORDERS_MANAGE_SHIPMENTS,
    agent: { openWorld: true, idempotency: "required", revision: "required", batch: "forbidden" },
    when: "Use when a shipment's status is unknown: ask the courier.",
    method: "post",
    path: "/{id}/shipments/{shipmentId}/resolve-unknown/lookup",
    tags: ["Admin - Orders"],
    summary: "Resolve an unknown shipment through a positive provider lookup",
    request: {
        params: z.object({ id: z.string(), shipmentId: z.string() }),
        body: jsonBody(z.object({
            expectedOrderVersion: z.number().int().min(1),
            operationKey: z.string().uuid(),
        }).strict()),
    },
    responses: { 200: jsonResponse("Unknown shipment resolved from provider confirmation", unknownShipmentResolutionResponseSchema) },
    onlyErrors: [400, 401, 403, 404, 409, 503],
});

app.openapi(unknownShipmentLookupRoute, async (c) => {
    const { id: orderId, shipmentId } = c.req.valid("param");
    const data = c.req.valid("json");
    const actingStaffId = requestStaffId(c);
    const db = c.get("db");
    const result = await lookupUnknownOrderShipment(db, {
        ...data,
        operationKey: await principalBodyKey(c, "dashboard.orders.shipment_unknown_lookup", data.operationKey),
        orderId,
        shipmentId,
        actorId: actingStaffId,
        encryptionKey: getCredentialEncryptionKey(c.env as Record<string, unknown>),
        couriers: requestCourierProviders(c),
    });
    const { availabilityTransitionVariantIds: _availabilityTransitionVariantIds, ...responseData } = result;

    await notifyRepairedOrder(c, orderId, shipmentId, result, "orders-shipment-unknown-lookup");
    return ok(c, responseData);
});

const resolveUnknownShipmentRoute = createRoute({
    operationId: "dashboard.orders.shipment_unknown_resolve",
    permission: PERMISSIONS.ORDERS_MANAGE_SHIPMENTS,
    agent: { openWorld: true, idempotency: "required", revision: "required", batch: "forbidden" },
    when: "Use when the courier confirmed what happened to an unknown shipment.",
    method: "post",
    path: "/{id}/shipments/{shipmentId}/resolve-unknown",
    tags: ["Admin - Orders"],
    summary: "Resolve an unknown shipment from accountable courier confirmation",
    request: { params: z.object({ id: z.string(), shipmentId: z.string() }), body: jsonBody(unknownShipmentResolutionSchema) },
    responses: { 200: jsonResponse("Unknown shipment resolution recorded", unknownShipmentResolutionResponseSchema) },
    onlyErrors: [400, 401, 403, 404, 409, 503],
});

app.openapi(resolveUnknownShipmentRoute, async (c) => {
    const { id: orderId, shipmentId } = c.req.valid("param");
    const data = c.req.valid("json");
    const actingStaffId = requestStaffId(c);
    const db = c.get("db");
    const result = await resolveUnknownOrderShipment(db, {
        ...data,
        orderId,
        shipmentId,
        actorId: actingStaffId,
        encryptionKey: getCredentialEncryptionKey(c.env as Record<string, unknown>),
        couriers: requestCourierProviders(c),
    });
    if (result.status === "released") return ok(c, result);

    const { availabilityTransitionVariantIds: _availabilityTransitionVariantIds, ...responseData } = result;

    await notifyRepairedOrder(c, orderId, shipmentId, result, "orders-shipment-unknown-resolution");
    return ok(c, responseData);
});

export { app as adminOrdersStatusRoutes };
