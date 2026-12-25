// Digital delivery actions on one order (Wave B design §3.5, §7.2): resend the
// delivery message. The outbox row carries ids only; the files and keys are
// resolved when it is sent.
import { z } from "@hono/zod-openapi";
import { createRoute } from "../../../openapi/route";
import { adminRouter } from "../admin-router";
import { countOrderDigitalEntitlements } from "@scalius/core/modules/digital";
import { recordAndSendNotification } from "@scalius/core/modules/notifications";
import { AppError } from "@scalius/core/errors";
import { ok } from "../../../utils/api-response";
import { conflictResponse, errorResponses, jsonBody, jsonResponse, successEnvelope } from "../../../schemas/responses";
import { notificationSender } from "../../../background/notification-sender";
import { principalBodyKey } from "../idempotency-key";
import { PERMISSIONS } from "@scalius/core/auth/rbac/permissions";

const app = adminRouter();

app.openapi(createRoute({
    method: "post",
    path: "/{id}/digital/resend",
    operationId: "dashboard.orders.digital_resend",
    permission: PERMISSIONS.ORDERS_EDIT,
    agent: { openWorld: true, idempotency: "required" },
    when: "Use when a buyer did not get their downloads or licence keys: send them again.",
    tags: ["Admin - Orders"],
    summary: "Send the buyer their downloads and licence keys again",
    description: "Sends every file and key the order still gives access to, by the store's delivery channels. The same request key sends once.",
    request: { params: z.object({ id: z.string().min(1).max(80) }), body: jsonBody(z.object({ requestKey: z.string().uuid() }).strict()) },
    responses: {
        200: jsonResponse("Message queued", successEnvelope(z.object({ outboxId: z.string(), queued: z.boolean() }))),
        ...errorResponses,
        409: conflictResponse,
    },
}), async (c) => {
    const db = c.get("db");
    const orderId = c.req.valid("param").id;
    const requestKey = await principalBodyKey(c, "dashboard.orders.digital_resend", c.req.valid("json").requestKey);
    if (await countOrderDigitalEntitlements(db, orderId) === 0) {
        throw new AppError(409, "nothing_to_resend", "This order has no downloads or keys to send.");
    }
    const result = await recordAndSendNotification({
        db,
        send: notificationSender(c),
        notification: {
            subjectType: "order",
            subjectId: orderId,
            audience: "customer",
            notificationType: "order_digital_delivered",
            dedupeKey: `order:${orderId}:digital_delivered:resend:${requestKey}`,
            source: "admin_resend",
            data: { resend: true },
        },
    });
    return ok(c, { outboxId: result.outboxId, queued: result.enqueued });
});

export { app as adminOrderDigitalRoutes };
