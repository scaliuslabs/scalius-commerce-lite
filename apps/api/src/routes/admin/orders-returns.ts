import { z } from "@hono/zod-openapi";
import { createRoute, type OperationPolicy } from "../../openapi/route";
import { RETURN_SOURCES, RETURN_STATUSES } from "@scalius/shared/resource-states";
import type { Context } from "hono";
import { adminRouter } from "./admin-router";
import { nullableIsoTimestampSchema } from "../../schemas/timestamps";
import {
    recordOrderEvent,
    approveOrderReturn,
    approveOrderReturnSchema,
    cancelOrderReturn,
    cancelOrderReturnSchema,
    createOrderReturn,
    createOrderReturnSchema,
    getOrderReturn,
    listOrderReturns,
    listOrderSupportRequests,
    receiveOrderReturn,
    receiveOrderReturnSchema,
    reconcileOrderReturnReceipt,
    type ApproveOrderReturnInput,
    type CancelOrderReturnInput,
    type CreateOrderReturnInput,
    type ReceiveOrderReturnInput,
} from "@scalius/core/modules/orders";
import { updateAdminOrderSupportRequestStatus } from "@scalius/core/modules/conversations";
import { created, ok } from "../../utils/api-response";
import {
  jsonBody,
  jsonResponse,
  successEnvelope,
} from "../../schemas/responses";

import { sendOrderNotification } from "../../utils/order-notifications";
import { principalIdempotencyKey } from "./idempotency-key";
import { notificationSender } from "../../background/notification-sender";
import { requestAppId, requestStaffId } from "./request-actor";
import { buyerText } from "@scalius/shared/buyer-text";
import { returnActionsSchema } from "../../schemas/record-actions";
import { PERMISSIONS } from "@scalius/core/auth/rbac/permissions";

const app = adminRouter();

const returnCommandKeySchema = z.string().trim().min(8).max(200);
const returnIdempotencyHeadersSchema = z.object({
    "idempotency-key": returnCommandKeySchema.optional().openapi({
        description: "Standard retry key. May replace body.commandKey; if both are sent they must match.",
    }),
});
const createOrderReturnRequestSchema = createOrderReturnSchema.extend({
    commandKey: returnCommandKeySchema.optional(),
});
const approveOrderReturnRequestSchema = approveOrderReturnSchema.extend({
    commandKey: returnCommandKeySchema.optional(),
});
const receiveOrderReturnRequestSchema = receiveOrderReturnSchema.extend({
    commandKey: returnCommandKeySchema.optional(),
});
const cancelOrderReturnRequestSchema = cancelOrderReturnSchema.extend({
    commandKey: returnCommandKeySchema.optional(),
});

const returnLineSchema = z.object({
    id: z.string(),
    orderItemId: z.string(),
    variantId: z.string().nullable(),
    inventoryTracked: z.boolean(),
    requestedQuantity: z.number().int(),
    approvedQuantity: z.number().int(),
    receivedQuantity: z.number().int(),
    restockQuantity: z.number().int(),
    damagedQuantity: z.number().int(),
    untrackedQuantity: z.number().int().openapi({ description: "Received units of an item whose stock isn't tracked: neither restocked nor damaged." }),
    rejectedQuantity: z.number().int(),
    remainingReturnableQuantity: z.number().int().min(0),
    reason: buyerText(z.string().nullable()),
    notes: buyerText(z.string().nullable()),
});

const returnReceiptSchema = z.object({
    id: z.string(),
    returnLineId: z.string(),
    receivedQuantity: z.number().int(),
    restockQuantity: z.number().int(),
    damagedQuantity: z.number().int(),
    untrackedQuantity: z.number().int().openapi({ description: "Received units of an item whose stock isn't tracked: neither restocked nor damaged." }),
    actorType: z.string(),
    actorId: z.string().nullable(),
    inventoryMovementId: z.string().nullable(),
    restockLocationId: z.string().nullable().openapi({ description: "Location the restocked units went to; null when nothing was restocked." }),
    notes: z.string().nullable(),
    createdAt: z.coerce.date(),
});

const orderReturnSchema = z.object({
    id: z.string(),
    orderId: z.string(),
    status: z.enum(RETURN_STATUSES),
    reason: buyerText(z.string()),
    notes: buyerText(z.string().nullable()),
    actorType: z.string(),
    actorId: z.string().nullable(),
    source: z.enum(RETURN_SOURCES),
    sourceReferenceId: z.string().nullable(),
    version: z.number().int(),
    requestedAt: z.coerce.date(),
    approvedAt: z.coerce.date().nullable(),
    receivingStartedAt: z.coerce.date().nullable(),
    completedAt: z.coerce.date().nullable(),
    rejectedAt: z.coerce.date().nullable(),
    cancelledAt: z.coerce.date().nullable(),
    createdAt: z.coerce.date(),
    updatedAt: z.coerce.date(),
    receiptRecovery: z.object({
        required: z.literal(true),
        startedAt: nullableIsoTimestampSchema,
    }).nullable(),
    receipts: z.array(returnReceiptSchema),
    lines: z.array(returnLineSchema),
    actions: returnActionsSchema,
});

const commandResultSchema = z.object({
    orderId: z.string(),
    returnId: z.string(),
    status: z.enum(RETURN_STATUSES),
    version: z.number().int(),
    restockedQuantity: z.number().int(),
    wholeOrderReturned: z.boolean(),
});

const listRoute = createRoute({
    operationId: "dashboard.orders.returns",
    permission: PERMISSIONS.ORDERS_VIEW,
    when: "Use when listing an order's item returns.",
    method: "get",
    path: "/{id}/returns",
    tags: ["Admin - Orders"],
    summary: "List item-level returns for an order",
    request: { params: z.object({ id: z.string() }) },
    responses: { 200: jsonResponse("Returns", successEnvelope(z.object({ returns: z.array(orderReturnSchema) }))) },
});

const getRoute = createRoute({
    operationId: "dashboard.orders.return_get",
    permission: PERMISSIONS.ORDERS_VIEW,
    when: "Use when reading one item return.",
    method: "get",
    path: "/{id}/returns/{returnId}",
    tags: ["Admin - Orders"],
    summary: "Get an item-level return",
    request: { params: z.object({ id: z.string(), returnId: z.string() }) },
    responses: { 200: jsonResponse("Return", successEnvelope(z.object({ return: orderReturnSchema }))) },
});

const createRouteDefinition = createRoute({
    operationId: "dashboard.orders.return_create",
    permission: PERMISSIONS.ORDERS_CHANGE_STATUS,
    agent: { idempotency: "required", revision: "required" },
    when: "Use when delivered items come back, for money or another one: records the return (then approve and receive it). `itemsHere`: they are in the shop already, so it is approved at once and the customer isn't asked to send them.",
    method: "post",
    path: "/{id}/returns",
    tags: ["Admin - Orders"],
    summary: "Request an item-level return without changing stock",
    request: { params: z.object({ id: z.string() }), headers: returnIdempotencyHeadersSchema, body: jsonBody(createOrderReturnRequestSchema) },
    responses: { 201: jsonResponse("Return requested", successEnvelope(commandResultSchema)) },
    onlyErrors: [400, 401, 403, 404, 409, 503],
});

function mutationRoute(
    action: "approve" | "receive" | "cancel",
    { agent, when }: OperationPolicy,
    schema: typeof approveOrderReturnRequestSchema | typeof receiveOrderReturnRequestSchema | typeof cancelOrderReturnRequestSchema,
) {
    return createRoute({
        operationId: `dashboard.orders.return_${action}`,
        permission: PERMISSIONS.ORDERS_CHANGE_STATUS,
        agent: { ...agent, idempotency: "required", revision: "required" },
        when,
        method: "post",
        path: `/{id}/returns/{returnId}/${action}`,
        tags: ["Admin - Orders"],
        summary: `${action[0]!.toUpperCase()}${action.slice(1)} an item-level return`,
        request: { params: z.object({ id: z.string(), returnId: z.string() }), headers: returnIdempotencyHeadersSchema, body: jsonBody(schema) },
        responses: { 200: jsonResponse("Return updated", successEnvelope(commandResultSchema)) },
        onlyErrors: [400, 401, 403, 404, 409, 503],
    });
}

const approveRoute = mutationRoute("approve", { when: "Use when approving a requested item return." }, approveOrderReturnRequestSchema);
const receiveRoute = mutationRoute("receive", { when: "Use when returned items came back: receive them and put them back in stock." }, receiveOrderReturnRequestSchema);
const cancelRoute = mutationRoute("cancel", { agent: { confirmation: "required" }, when: "Use when cancelling an item return request." }, cancelOrderReturnRequestSchema);

const reconcileRoute = createRoute({
    operationId: "dashboard.orders.return_reconcile",
    permission: PERMISSIONS.ORDERS_CHANGE_STATUS,
    when: "Use when a return receipt was interrupted and must resume.",
    method: "post",
    path: "/{id}/returns/{returnId}/reconcile",
    tags: ["Admin - Orders"],
    summary: "Resume a claimed return receipt from durable server state",
    request: { params: z.object({ id: z.string(), returnId: z.string() }) },
    responses: { 200: jsonResponse("Receipt reconciled", successEnvelope(commandResultSchema)) },
    onlyErrors: [400, 401, 403, 404, 409, 503],
});

// ── The return commands, one implementation for every surface ─────────
// The dashboard's routes here and the stable app API's
// (resources-returns.ts) run these: the core command, then its order
// timeline line and the customer's notification, each once per return.

/** A request the return commands run in: its database, its caller and its background work. */
export type ReturnCommandContext = Context<{ Bindings: Env }>;

/**
 * Who acts: staff by their id; an app as itself (`system`, `app:<id>`, the
 * id the return, its receipt lines and the stock ledger record), never as
 * the Super Admin who approved it. An app's timeline line names no staff.
 */
function actor(c: ReturnCommandContext): { type: "admin" | "system"; id: string | null } {
    const app = requestAppId(c);
    if (app) return { type: "system", id: `app:${app}` };
    return { type: "admin", id: requestStaffId(c) };
}

/** The staff member a timeline line names (none for an app). */
function timelineActorId(c: ReturnCommandContext): string | null {
    const acting = actor(c);
    return acting.type === "admin" ? acting.id : null;
}

/**
 * The one message about a return's items arriving, once per return: a return
 * that brought the whole order back says no more than that. A parcel the
 * courier brought back was announced when it turned around.
 */
async function announceReturnReceived(c: ReturnCommandContext, orderId: string, returnId: string) {
    const { source, status, sourceReferenceId } = await getOrderReturn(c.get("db"), orderId, returnId);
    if (source === "cod_return_to_sender") return;
    // Everything the buyer asked to send back is here: their request is done, without staff closing it by hand.
    if (source === "support_request" && status === "completed" && sourceReferenceId) {
        const request = (await listOrderSupportRequests(c.get("db"), orderId)).find((each) => each.id === sourceReferenceId);
        if (request?.status === "approved") await updateAdminOrderSupportRequestStatus(c.get("db"), orderId, request.id, { status: "completed", actorId: requestStaffId(c) });
    }
    await sendOrderNotification({
        db: c.get("db"),
        send: notificationSender(c),
        orderId,
        notificationType: "return_received",
        data: { returnId },
        dedupeKey: `return:${returnId}:received`,
        source: "orders-return-receive",
    });
}

/** Requests a return of an order's lines (no stock moves) and notes it on the order timeline. */
export async function runCreateOrderReturn(c: ReturnCommandContext, orderId: string, input: CreateOrderReturnInput) {
    const acting = actor(c);
    // An app's return says so (`source: "app"`, its id in the representation's `appId`).
    const result = await createOrderReturn(c.get("db"), orderId, input, acting, acting.type === "system" ? { source: "app" } : {});
    await recordOrderEvent(c.get("db"), {
        orderId,
        kind: "return_created",
        actorId: timelineActorId(c),
        requestKey: input.commandKey,
        body: input.reason?.trim() || null,
        data: { quantity: input.lines.reduce((sum, line) => sum + line.quantity, 0) },
    });
    return result;
}

/** Approves (or rejects) a return's quantities; the customer hears an approval once. */
export async function runApproveOrderReturn(c: ReturnCommandContext, orderId: string, returnId: string, input: ApproveOrderReturnInput) {
    const result = await approveOrderReturn(c.get("db"), orderId, returnId, input, actor(c));
    // The review is its own step on the timeline (R3-ORD-14).
    await recordOrderEvent(c.get("db"), {
        orderId,
        kind: "return_approved",
        actorId: timelineActorId(c),
        requestKey: input.commandKey,
        data: {
            approved: input.lines.reduce((sum, line) => sum + line.approvedQuantity, 0),
            rejected: input.lines.reduce((sum, line) => sum + line.rejectedQuantity, 0),
        },
    });
    // The customer hears it was approved (and to send the items), once per return.
    if (input.lines.some((line) => line.approvedQuantity > 0)) {
        await sendOrderNotification({
            db: c.get("db"),
            send: notificationSender(c),
            orderId,
            notificationType: "return_approved",
            data: { returnId },
            dedupeKey: `return:${returnId}:approved`,
            source: "orders-return-approve",
        });
    }
    return result;
}

/** Receives returned units (restocking or writing them off); the customer hears they arrived once. */
export async function runReceiveOrderReturn(c: ReturnCommandContext, orderId: string, returnId: string, input: ReceiveOrderReturnInput) {
    const result = await receiveOrderReturn(c.get("db"), orderId, returnId, input, actor(c));
    await recordOrderEvent(c.get("db"), {
        orderId,
        kind: "return_received",
        actorId: timelineActorId(c),
        requestKey: input.commandKey,
        data: {
            received: input.lines.reduce((sum, line) => sum + line.receivedQuantity, 0),
            restocked: result.restockedQuantity,
            damaged: input.lines.reduce((sum, line) => sum + line.damagedQuantity, 0),
        },
    });
    await announceReturnReceived(c, orderId, returnId);
    const { availabilityTransitionVariantIds: _cacheSignal, ...response } = result;
    return response;
}

/** Cancels a return that has not been received. */
export function runCancelOrderReturn(c: ReturnCommandContext, orderId: string, returnId: string, input: CancelOrderReturnInput) {
    return cancelOrderReturn(c.get("db"), orderId, returnId, input, actor(c));
}

app.openapi(listRoute, async (c) => ok(c, { returns: await listOrderReturns(c.get("db"), c.req.valid("param").id) }));
app.openapi(getRoute, async (c) => {
    const { id, returnId } = c.req.valid("param");
    return ok(c, { return: await getOrderReturn(c.get("db"), id, returnId) });
});
app.openapi(createRouteDefinition, async (c) => {
    const { commandKey: bodyCommandKey, ...payload } = c.req.valid("json");
    const commandKey = await principalIdempotencyKey(
        c,
        "dashboard.orders.return_create",
        c.req.valid("header")["idempotency-key"],
        bodyCommandKey,
        "commandKey",
    );
    return created(c, await runCreateOrderReturn(c, c.req.valid("param").id, { ...payload, commandKey }));
});
app.openapi(approveRoute, async (c) => {
    const { id, returnId } = c.req.valid("param");
    const { commandKey: bodyCommandKey, ...payload } = c.req.valid("json");
    const commandKey = await principalIdempotencyKey(
        c,
        "dashboard.orders.return_approve",
        c.req.valid("header")["idempotency-key"],
        bodyCommandKey,
        "commandKey",
    );
    return ok(c, await runApproveOrderReturn(c, id, returnId, { ...payload, commandKey } as ApproveOrderReturnInput));
});
app.openapi(receiveRoute, async (c) => {
    const { id, returnId } = c.req.valid("param");
    const { commandKey: bodyCommandKey, ...payload } = c.req.valid("json");
    const commandKey = await principalIdempotencyKey(
        c,
        "dashboard.orders.return_receive",
        c.req.valid("header")["idempotency-key"],
        bodyCommandKey,
        "commandKey",
    );
    return ok(c, await runReceiveOrderReturn(c, id, returnId, { ...payload, commandKey } as ReceiveOrderReturnInput));
});
app.openapi(cancelRoute, async (c) => {
    const { id, returnId } = c.req.valid("param");
    const { commandKey: bodyCommandKey, ...payload } = c.req.valid("json");
    const commandKey = await principalIdempotencyKey(
        c,
        "dashboard.orders.return_cancel",
        c.req.valid("header")["idempotency-key"],
        bodyCommandKey,
        "commandKey",
    );
    return ok(c, await runCancelOrderReturn(c, id, returnId, { ...payload, commandKey } as CancelOrderReturnInput));
});
app.openapi(reconcileRoute, async (c) => {
    const { id, returnId } = c.req.valid("param");
    const result = await reconcileOrderReturnReceipt(c.get("db"), id, returnId);
    await announceReturnReceived(c, id, returnId);
    const { availabilityTransitionVariantIds: _cacheSignal, ...response } = result;
    return ok(c, response);
});

export { app as adminOrdersReturnRoutes };
