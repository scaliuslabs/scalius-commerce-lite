// Order fulfilment actions on the ledger (Wave A §2.2): send a parcel with
// your own rider, hand a pickup order over at the counter, mark a service
// done, void a fulfilment whose parcel came back, and mark a pickup order
// ready to collect. Courier bookings stay on POST /{id}/shipments.
import { z } from "@hono/zod-openapi";
import { createRoute } from "../../../openapi/route";
import { adminRouter } from "../admin-router";
import { isoTimestampSchema } from "../../../schemas/timestamps";
import { MAX_LINE_QUANTITY, MAX_ORDER_LINES } from "@scalius/shared/order-limits";
import type { Context } from "hono";
import { MANUAL_FULFILLMENT_TYPES } from "@scalius/shared/fulfilment";
import {
    markOrderReadyForPickup,
    recordOrderFulfilment,
    type RecordOrderFulfilmentInput,
    voidOrderFulfilment,
} from "@scalius/core/modules/fulfilment";
import { recordOrderEvent } from "@scalius/core/modules/orders";
import { ok, created } from "../../../utils/api-response";

import { autoFulfilAfterResponse } from "../../../background/auto-fulfil";
import {
    sendOrderNotification,
    sendOrderNotificationsForStatus,
    sendOrderStatusChangeNotification,
} from "../../../utils/order-notifications";
import {
  jsonBody,
  jsonResponse,
  namedSharedSchema,
  serviceUnavailableResponse,
  successEnvelope,
} from "../../../schemas/responses";
import {
    fulfillmentTypeSchema,
    orderFulfilmentLineSchema,
} from "../../../schemas/order-lines";
import { adminOrderResourceMutationErrorResponses } from "./shared";
import { optionalOrderRevisionSchema, orderResourceSchema, readOrderResource } from "../order-resource";
import { readFulfillmentRepresentation } from "../../../events/representations";
import { EVENT_REPRESENTATION_SCHEMAS } from "@scalius/shared/events";
import { NotFoundError } from "../../../utils/api-error";

const FulfillmentResource = namedSharedSchema(EVENT_REPRESENTATION_SCHEMAS.fulfillment, "FulfillmentResource");
import { notificationSender } from "../../../background/notification-sender";
import { requestStaffId, requireRecordPayment } from "../request-actor";
import { principalBodyKey } from "../idempotency-key";
import { minorMoney } from "@scalius/shared/money-field";
import { MAX_MINOR_AMOUNT } from "@scalius/shared/money";
import { PERMISSIONS } from "@scalius/core/auth/rbac/permissions";

const app = adminRouter();

function actorIdOf(c: Parameters<typeof requestStaffId>[0]): string | null {
    return requestStaffId(c);
}

const requestKeySchema = z.string().uuid().openapi({
    description: "Retry key: repeating the request returns the first result instead of acting twice.",
});

/** A repeat is safe (the first result comes back); the revision, when sent, must still be the order's. */
const orderRevisionBodySchema = z.object({
    expectedRevision: optionalOrderRevisionSchema,
}).strict();

const fulfilmentLinesInputSchema = z.array(z.object({
    orderItemId: z.string().min(1).max(180).openapi({ description: "The order line (`lines[].id` from dashboard.orders.get)." }),
    quantity: z.number().int().min(1).max(MAX_LINE_QUANTITY),
}), { error: "Name the lines and how many units of each you hand over (dashboard.orders.get lists them)." }).min(1).max(MAX_ORDER_LINES).openapi({
    description: "Which units to hand over; part of a line is fine. For the whole order, name every line with the units not handed over yet.",
});

const fulfilmentTrackingInputSchema = z.object({
    courierName: z.string().trim().max(120).optional(),
    trackingId: z.string().trim().max(180).optional(),
    trackingUrl: z.string().trim().url("Enter a full link, starting with https://").optional(),
    note: z.string().trim().max(500).optional(),
    shipmentAmountMinor: minorMoney(z.number().int().min(0, "The delivery cost can't be negative.").max(MAX_MINOR_AMOUNT), "order").optional().openapi({
        description: "What the rider collects for this parcel, in minor units of the order's currency.",
    }),
}).strict().openapi({ description: "Own-rider parcel details; only for `ship`." });

const createFulfilmentBodySchema = z.object({
    requestKey: requestKeySchema,
    kind: z.enum(MANUAL_FULFILLMENT_TYPES).openapi({
        description: "`ship`: mark as sent with your own rider. `pickup`: the buyer collected it. `service`: the service was performed.",
    }),
    lines: fulfilmentLinesInputSchema,
    tracking: fulfilmentTrackingInputSchema.optional(),
    cashReceivedMinor: minorMoney(z.number().int().min(0).max(MAX_MINOR_AMOUNT), "order").optional().openapi({
        description: "Cash on delivery taken at the counter or the service in the same action (`pickup`/`service`), in minor units of the order's currency. Must equal the balance due.",
    }),
}).strict();

const fulfilmentResultSchema = z.object({
    orderId: z.string(),
    fulfillmentId: z.string(),
    kind: fulfillmentTypeSchema,
    lines: z.array(orderFulfilmentLineSchema),
    /** The own-rider parcel created for a `ship` fulfilment. */
    shipmentId: z.string().nullable(),
    orderStatus: z.string(),
    fulfillmentStatus: z.string(),
    /** The same request key already recorded this fulfilment. */
    replayed: z.boolean(),
    /**
     * Everything is handed over but money is still due (for example a
     * pickup without cash taken): record the payment or the cash to deliver.
     */
    awaitingPayment: z.boolean(),
});

const createFulfilmentRoute = createRoute({
    operationId: "dashboard.orders.fulfillment_create",
    permission: PERMISSIONS.ORDERS_MANAGE_SHIPMENTS,
    agent: { impact: "money", idempotency: "required", batch: "forbidden" },
    when: "Use when sending an order yourself, with your own rider or delivery man, not a courier; or it is picked up at the counter, or the service is done.",
    method: "post",
    path: "/{id}/fulfillments",
    tags: ["Admin - Orders"],
    summary: "Hand over order lines: send with your own rider, picked up at the counter, or service done",
    description: "The only way units are marked handed over. When the last line that blocks delivery is handed over and the money is settled, the order becomes delivered (pickup and service); the last ship line makes it shipped.",
    request: { params: z.object({ id: z.string() }), body: jsonBody(createFulfilmentBodySchema) },
    responses: {
        201: jsonResponse("Fulfilment recorded", successEnvelope(fulfilmentResultSchema)),
        ...adminOrderResourceMutationErrorResponses,
        503: serviceUnavailableResponse,
    },
});

app.openapi(createFulfilmentRoute, async (c) => {
    const result = await handOverOrderLines(c, c.req.valid("param").id, await dashboardHandOver(c, c.req.valid("json")));
    return created(c, {
        orderId: result.orderId,
        fulfillmentId: result.fulfillmentId,
        kind: result.kind,
        lines: result.lines,
        shipmentId: result.shipmentId,
        orderStatus: result.orderStatus,
        fulfillmentStatus: result.fulfillmentStatus,
        replayed: result.replayed,
        awaitingPayment: result.awaitingPayment,
    });
});

/** The dashboard hand-over, from its validated body (the route and its prepare). */
export async function dashboardHandOver(c: Context, body: z.infer<typeof createFulfilmentBodySchema>): Promise<HandOverInput> {
    return { ...body, requestKey: await principalBodyKey(c, "dashboard.orders.fulfillment_create", body.requestKey) };
}

/** The ledger's input for a hand-over (`handOverOrderLines` and its prepare); cash taken with it is a recorded payment. */
export function fulfilmentInputOf(c: Context, body: HandOverInput): RecordOrderFulfilmentInput {
    if (body.cashReceivedMinor !== undefined) requireRecordPayment(c);
    return {
        requestKey: body.requestKey,
        kind: body.kind,
        lines: body.lines?.map((line) => ({ itemId: line.orderItemId, quantity: line.quantity })),
        parcel: body.tracking,
        cashReceivedMinor: body.cashReceivedMinor,
    };
}

/** A hand-over as the dashboard and the app API take it (amounts in integer minor units). */
export interface HandOverInput {
    requestKey: string;
    kind: (typeof MANUAL_FULFILLMENT_TYPES)[number];
    lines?: { orderItemId: string; quantity: number }[];
    tracking?: { courierName?: string; trackingId?: string; trackingUrl?: string; note?: string; shipmentAmountMinor?: number };
    cashReceivedMinor?: number;
}

/**
 * Records a hand-over and its effects (timeline, buyer notifications, the
 * delivery cascade after cash at the counter); a repeated request key
 * returns the first result and repeats no effect. Shared by
 * `dashboard.orders.fulfillment_create` and `dashboard.resources.fulfillments.create`.
 */
export async function handOverOrderLines(c: Context<{ Bindings: Env }>, orderId: string, body: HandOverInput) {
    const db = c.get("db");
    const actorId = actorIdOf(c);
    const result = await recordOrderFulfilment(db, orderId, fulfilmentInputOf(c, body), { type: "admin", id: actorId });

    // Cash taken at the counter settled the order in the same batch.
    if (body.cashReceivedMinor !== undefined) await autoFulfilAfterResponse(c, c.get("db"), orderId, "orders-fulfilment-cash");
    if (!result.replayed) {
        const quantity = result.lines.reduce((sum, line) => sum + line.quantity, 0);
        await recordOrderEvent(db, {
            orderId,
            kind: result.kind === "ship" ? "shipment_created" : "status_changed",
            actorId,
            requestKey: `fulfilment:${result.fulfillmentId}`,
            data: result.kind === "ship"
                ? {
                    courierName: body.tracking?.courierName ?? null,
                    trackingId: body.tracking?.trackingId ?? null,
                    final: result.isFinalShipment,
                    quantity,
                    items: result.lines.map((line) => ({ itemId: line.orderItemId, quantity: line.quantity })),
                }
                : { fulfilment: result.kind, quantity, to: result.orderStatus },
        });
        const trackingId = body.tracking?.trackingId ?? null;
        if (result.statusChange) {
            await sendOrderStatusChangeNotification({
                db,
                send: notificationSender(c),
                statusChange: result.statusChange,
                trackingId,
                source: "orders-fulfilment",
            });
        } else if (result.kind === "ship" && result.shipmentId) {
            // An earlier parcel of a split shipment: the buyer hears about
            // each parcel as it leaves, not only the last one (R2-ORD-06).
            await sendOrderNotificationsForStatus({
                db,
                send: notificationSender(c),
                orderIds: [orderId],
                newStatus: "shipped",
                trackingByOrderId: { [orderId]: trackingId },
                dedupeKeyByOrderId: { [orderId]: `shipment:${result.shipmentId}:order_shipped` },
                source: "orders-fulfilment-parcel",
            });
        }
        const delivered = result.delivered?.notification;
        if (delivered) {
            await sendOrderNotification({
                db,
                send: notificationSender(c),
                orderId: delivered.orderId,
                notificationType: delivered.notificationType,
                dedupeKey: delivered.dedupeKey ?? `order_status:${orderId}:${delivered.notificationType}`,
                source: "orders-fulfilment-delivered",
            });
        }
    }
    return result;
}

const voidFulfilmentRoute = createRoute({
    operationId: "dashboard.orders.fulfillment_void",
    permission: PERMISSIONS.ORDERS_MANAGE_SHIPMENTS,
    agent: { revision: "optional", batch: "forbidden" },
    when: "Use when an own-rider parcel came back and its units should go back to unsent.",
    method: "post",
    path: "/{id}/fulfillments/{fulfillmentId}/void",
    tags: ["Admin - Orders"],
    summary: "Void an own-rider parcel that came back: its units go back on the unsent list",
    request: { params: z.object({ id: z.string(), fulfillmentId: z.string() }), body: jsonBody(orderRevisionBodySchema) },
    responses: {
        200: jsonResponse("The voided fulfilment and the order after it", successEnvelope(orderResourceSchema.extend({
            fulfillment: FulfillmentResource,
            orderId: z.string(),
            fulfillmentId: z.string(),
            /** Units put back on the unsent list. */
            quantity: z.number().int(),
            replayed: z.boolean(),
        }))),
        ...adminOrderResourceMutationErrorResponses,
        503: serviceUnavailableResponse,
    },
});

app.openapi(voidFulfilmentRoute, async (c) => {
    const db = c.get("db");
    const { id: orderId, fulfillmentId } = c.req.valid("param");
    const result = await voidOrderFulfilment(db, orderId, fulfillmentId, { expectedVersion: c.req.valid("json").expectedRevision });
    if (!result.replayed) {
        await recordOrderEvent(db, {
            orderId,
            kind: "parcel_returned",
            actorId: actorIdOf(c),
            requestKey: `void:${fulfillmentId}`,
            data: { quantity: result.quantity },
        });
    }
    const [order, fulfillment] = await Promise.all([
        readOrderResource(db, orderId),
        readFulfillmentRepresentation(db, fulfillmentId),
    ]);
    if (!fulfillment) throw new NotFoundError("Fulfilment not found");
    return ok(c, {
        order,
        fulfillment,
        orderId: result.orderId,
        fulfillmentId: result.fulfillmentId,
        quantity: result.quantity,
        replayed: result.replayed,
    });
});

const pickupReadyRoute = createRoute({
    operationId: "dashboard.orders.pickup_ready",
    permission: PERMISSIONS.ORDERS_MANAGE_SHIPMENTS,
    // A repeat returns the first mark; the Idempotency-Key is optional.
    agent: { revision: "optional", batch: "forbidden" },
    when: "Use when a pickup order is ready to collect and the buyer should be told.",
    method: "post",
    path: "/{id}/pickup-ready",
    tags: ["Admin - Orders"],
    summary: "Mark a pickup order ready to collect and tell the buyer",
    request: { params: z.object({ id: z.string() }), body: jsonBody(orderRevisionBodySchema) },
    responses: {
        200: jsonResponse("The order, marked ready for pickup", successEnvelope(orderResourceSchema.extend({
            orderId: z.string(),
            pickupReadyAt: isoTimestampSchema,
            replayed: z.boolean(),
        }))),
        ...adminOrderResourceMutationErrorResponses,
        503: serviceUnavailableResponse,
    },
});

app.openapi(pickupReadyRoute, async (c) => {
    const db = c.get("db");
    const orderId = c.req.valid("param").id;
    const result = await markOrderReadyForPickup(db, orderId, { expectedVersion: c.req.valid("json").expectedRevision });
    if (!result.replayed) {
        await recordOrderEvent(db, {
            orderId,
            kind: "status_changed",
            actorId: actorIdOf(c),
            requestKey: `pickup-ready:${orderId}`,
            data: { pickupReady: true },
        });
    }
    // The row committed with the mark; the scheduled drain sends it if this send fails.
    if (result.notificationOutboxId) await notificationSender(c)([result.notificationOutboxId]);
    return ok(c, {
        order: await readOrderResource(db, orderId),
        orderId: result.orderId,
        pickupReadyAt: result.pickupReadyAt,
        replayed: result.replayed,
    });
});

export { app as adminOrderFulfilmentRoutes };
