import { z, type RouteConfig, type RouteHandler } from "@hono/zod-openapi";
import { createRoute } from "../../openapi/route";
import { adminRouter } from "./admin-router";
import {
    ADMIN_ORDER_SUPPORT_REQUEST_STATUSES,
    getOrderSupportRequestStatusLabel,
    createOrderReturn,
    createOrderReturnSchema,
    getOrderReturn,
    listOrderReturns,
    listOrderSupportRequests,
    recordOrderEvent,
    updateOrderStatus,
} from "@scalius/core/modules/orders";
import { updateAdminOrderSupportRequestStatus } from "@scalius/core/modules/conversations";
import { orders } from "@scalius/database/schema";
import { eq } from "drizzle-orm";
import {
    sendOrderSupportRequestNotification,
} from "../../utils/order-notifications";

import { ok } from "../../utils/api-response";
import { jsonBody, jsonResponse, successEnvelope } from "../../schemas/responses";
import { orderSupportRequestSchema } from "../../schemas/entities";
import { ForbiddenError, NotFoundError, ValidationError } from "../../utils/api-error";
import { PERMISSIONS } from "@scalius/core/auth/rbac/permissions";
import { notificationSender } from "../../background/notification-sender";
import { runApproveOrderReturn } from "./orders-returns";
import { requestStaffId } from "./request-actor";

const app = adminRouter();

type AdminRouteHandler<R extends RouteConfig> = RouteHandler<R, { Bindings: Env }>;

const updateSupportRequestStatusBodySchema = z.object({
    status: z.enum(ADMIN_ORDER_SUPPORT_REQUEST_STATUSES),
    note: z.string().max(1000).nullable().optional(),
    /** What comes back: needed to accept a return request, which opens the return and approves it. */
    returnRequest: createOrderReturnSchema.optional(),
});

const updateSupportRequestStatusRoute = createRoute({
    operationId: "dashboard.orders.support_request_update",
    permission: PERMISSIONS.ORDERS_EDIT,
    agent: { openWorld: true, revision: "optional", batch: "forbidden" },
    when: "Use when answering a buyer's cancel, return or refund request on an order.",
    method: "put",
    path: "/{id}/support-requests/{requestId}/status",
    tags: ["Admin - Orders"],
    summary: "Update an order support request status",
    request: {
        params: z.object({
            id: z.string(),
            requestId: z.string(),
        }),
        body: jsonBody(updateSupportRequestStatusBodySchema),
    },
    responses: {
        200: jsonResponse("Support request updated", successEnvelope(z.object({
            request: orderSupportRequestSchema,
            supportRequests: z.array(orderSupportRequestSchema),
        }))),
    },
    errors: [409],
});

const updateSupportRequestStatusHandler: AdminRouteHandler<
    typeof updateSupportRequestStatusRoute
> = async (c) => {
    const db = c.get("db");
    const { id: orderId, requestId } = c.req.valid("param");
    const body = c.req.valid("json");
    const actingStaffId = requestStaffId(c);
    let linkedReturnId: string | null = null;
    let targetStatus = body.status;
    // The buyer gets one message about one decision (R2-ORD-08): "Order
    // cancelled" for an accepted cancellation, and for an accepted return the
    // approval of its items, which says to send them back.
    let toldOtherwise = false;
    if (body.status === "approved") {
        const supportRequest = (await listOrderSupportRequests(db, orderId)).find(
            (request) => request.id === requestId,
        );
        if (!supportRequest) {
            throw new NotFoundError("Support request not found");
        }
        if (supportRequest.type === "cancel_pre_shipment" && supportRequest.active) {
            // Accepting a cancellation request cancels the order: stock goes
            // back and the customer is told. If it can't be cancelled (money
            // was paid, or it already shipped) the request stays open (ORD-08).
            await cancelOrderForRequest(c, orderId, actingStaffId);
            targetStatus = "completed";
            toldOtherwise = true;
        }
        if (supportRequest.type === "return") {
            // Accepting approves the items, so it needs the right to do that.
            if (!c.get("adminPermissions").has(PERMISSIONS.ORDERS_CHANGE_STATUS)) {
                throw new ForbiddenError("You don't have permission to accept returns. Ask the owner for: Confirm and cancel orders, accept returns.");
            }
            toldOtherwise = true;
            linkedReturnId = supportRequest.returnId
                ?? (await listOrderReturns(db, orderId)).find(
                    (candidate) => candidate.source === "support_request"
                        && candidate.sourceReferenceId === requestId,
                )?.id
                ?? null;
            if (!linkedReturnId) {
                if (!body.returnRequest) {
                    throw new ValidationError(
                        "Approving a return request requires item quantities and an idempotency command key.",
                    );
                }
                const createdReturn = await createOrderReturn(
                    db,
                    orderId,
                    body.returnRequest,
                    { type: "admin", id: actingStaffId },
                    { source: "support_request", sourceReferenceId: requestId },
                );
                linkedReturnId = createdReturn.returnId;
            }
            // One decision: staff just chose what comes back, so nobody approves it a second time.
            const accepted = await getOrderReturn(db, orderId, linkedReturnId);
            if (accepted.status === "requested") {
                await runApproveOrderReturn(c, orderId, linkedReturnId, {
                    commandKey: `${requestId}:accept`,
                    expectedVersion: accepted.version,
                    lines: accepted.lines.map((line) => ({ lineId: line.id, approvedQuantity: line.requestedQuantity, rejectedQuantity: 0 })),
                });
            }
        }
    }
    const result = await updateAdminOrderSupportRequestStatus(db, orderId, requestId, {
        status: targetStatus,
        note: body.note ?? null,
        actorId: actingStaffId,
        returnId: linkedReturnId,
    });
    if (result.statusChanged) {
        await recordOrderEvent(db, {
            orderId,
            kind: "request_resolved",
            actorId: actingStaffId,
            body: body.note?.trim() || null,
            data: { type: result.request.type, status: result.newStatus },
        });
    }
    if (result.statusChanged && !toldOtherwise) {
        await sendOrderSupportRequestNotification({
            db,
            send: notificationSender(c),
            orderId,
            requestId: result.request.id,
            notificationType: "support_request_status_updated",
            source: "admin-support-request-status",
            status: result.newStatus,
            data: {
                supportRequestType: result.request.type,
                supportRequestTypeLabel: result.request.label,
                supportRequestStatus: result.newStatus,
                supportRequestStatusLabel: getOrderSupportRequestStatusLabel(result.newStatus),
                previousSupportRequestStatus: result.previousStatus,
            },
        });
    }

    return ok(c, {
        request: result.request,
        supportRequests: result.supportRequests,
    });
};

async function cancelOrderForRequest(
    c: Parameters<typeof updateSupportRequestStatusHandler>[0],
    orderId: string,
    actorId: string | null,
): Promise<void> {
    const db = c.get("db");
    // Accepting cancels the order, so it needs the same right as cancelling.
    if (!c.get("adminPermissions").has(PERMISSIONS.ORDERS_CHANGE_STATUS)) {
        throw new ForbiddenError("You don't have permission to cancel orders.");
    }
    const before = await db.select({ status: orders.status }).from(orders).where(eq(orders.id, orderId)).get();
    if (!before) throw new NotFoundError("Order not found");
    if (before.status === "cancelled") return;
    if (!["incomplete", "pending", "processing", "confirmed"].includes(before.status)) {
        throw new ValidationError("This order was already sent, so it can't be cancelled. Reject the request or start a return.");
    }
    // The cancel, its timeline line and the buyer's message commit together:
    // a death after the cancel cannot lose them (a retry stops at "cancelled" above).
    const result = await updateOrderStatus(db, orderId, "cancelled", undefined, {
        event: { actorId, data: { reason: "customer_request" } },
        notify: { source: "orders-support-request-cancel" },
    });
    if (result.outboxIds && result.outboxIds.length > 0) await notificationSender(c)(result.outboxIds);
}

app.openapi(updateSupportRequestStatusRoute, updateSupportRequestStatusHandler);

export { app as adminOrdersSupportRequestRoutes };
