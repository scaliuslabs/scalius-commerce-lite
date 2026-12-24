import { z } from "@hono/zod-openapi";
import { createRoute } from "../../openapi/route";
import { adminRouter } from "./admin-router";
import type { Context } from "hono";
import type { Database } from "@scalius/database/client";
import {
    PartialRefundProcessedError,
    processRefund,
    type RefundNotificationFact,
    type RefundRequest,
    type RefundServiceResult,
    reconcileRefundAttemptForOrder,
} from "@scalius/core/modules/payments";
import { requestPaymentProviders } from "../../plugins/providers/payment";
import type { NotificationSender } from "@scalius/core/modules/notifications";
import { NotFoundError, ValidationError } from "../../utils/api-error";
import { ok } from "../../utils/api-response";
import { getCredentialEncryptionKey } from "../../utils/encryption-key";
import { errorResponses, successEnvelope } from "../../schemas/responses";

import {
    sendOrderRefundNotification,
    sendOrderStatusChangeNotification,
} from "../../utils/order-notifications";
import { notificationSender } from "../../background/notification-sender";
import { afterResponse } from "../../background/after-response";
import { processTaxDocumentCommandsForOrder } from "@scalius/core/modules/tax";
import { requestAppProviders } from "../../plugins/providers/app-providers";
import { ORDER_REFUND, refundCallerOf, refundEncryptionKey } from "../../openapi/operation-registry/operations/refunds";
import { validatedRequest } from "../../openapi/operation-registry/define";
import { PERMISSIONS } from "@scalius/core/auth/rbac/permissions";

const app = adminRouter();

// ─── Inline response schemas ────────────────────────────────────────────────

const reconcileRefundAttemptResultSchema = successEnvelope(z.object({
    attemptId: z.string(),
    status: z.enum(["finalized", "failed", "deferred"]),
    reason: z.enum([
        "not_recoverable",
        "leased",
        "pending_not_due",
        "claim_unavailable",
        "reconciliation_error",
    ]).optional(),
    orderIds: z.array(z.string()),
    notificationCount: z.number(),
    sideEffectErrors: z.number(),
}));

const adminRefundRecoveryErrorResponses = {
    401: errorResponses[401],
    403: errorResponses[403],
    404: errorResponses[404],
} as const;

/**
 * Records (idempotently, by its dedupe key) and sends one refund notice. A
 * completed refund's row already exists (its finalization committed it), so
 * this only sends it; a `refund_processing` or `refund_failed` notice is new.
 */
async function notifyRefundFact(options: {
    db: Database;
    send: NotificationSender | undefined;
    orderId: string;
    gateway?: string;
    notification: RefundNotificationFact | {
        notificationType: "order_refunded" | "order_partially_refunded";
        dedupeKey: string;
        amount: number;
        refundId?: string;
    };
    /** Store credit: the message says so, with the new card's last 4 (never its code). */
    storeCreditLast4?: string;
    source: string;
}) {
    await sendOrderRefundNotification({
        db: options.db,
        send: options.send,
        orderId: options.orderId,
        notificationType: options.notification.notificationType,
        dedupeKey: options.notification.dedupeKey,
        source: options.source,
        data: {
            amount: options.notification.amount,
            ...(options.gateway ? { gateway: options.gateway } : {}),
            ...(options.notification.refundId ? { refundId: options.notification.refundId } : {}),
            ...(options.storeCreditLast4 ? { settlement: "store_credit", storeCreditLast4: options.storeCreditLast4 } : {}),
        },
    });
}

async function recordPartialRefundProcessedSideEffects(options: {
    db: Database;
    send: NotificationSender | undefined;
    error: PartialRefundProcessedError;
    source: string;
    statusSource?: string;
}) {
    try {

        if (options.error.statusChange && options.statusSource) {
            await sendOrderStatusChangeNotification({
                db: options.db,
                send: options.send,
                statusChange: options.error.statusChange,
                source: options.statusSource,
            });
        }
        for (const notification of options.error.refundNotifications) {
            await notifyRefundFact({
                db: options.db,
                send: options.send,
                orderId: notification.orderId,
                gateway: options.error.gateway,
                notification,
                source: options.source,
            });
        }
    } catch (sideEffectError: unknown) {
        console.error("[orders-refund] Partial refund side effects failed after local commit:", sideEffectError);
    }
}

async function recordReconciledRefundAttemptSideEffects(options: {
    db: Database;
    send: NotificationSender | undefined;
    notifications: RefundNotificationFact[];
}): Promise<{ notificationCount: number; sideEffectErrors: number }> {
    let notificationCount = 0;
    let sideEffectErrors = 0;

    for (const notification of options.notifications) {
        try {
            await notifyRefundFact({
                db: options.db,
                send: options.send,
                orderId: notification.orderId,
                notification,
                source: "orders-refund-reconciliation",
            });
            notificationCount += 1;
        } catch (error: unknown) {
            sideEffectErrors += 1;
            console.error("[orders-refund] Refund reconciliation notification failed after local commit:", error);
        }
    }

    return { notificationCount, sideEffectErrors };
}

/**
 * Hands the notices a refund committed to the sender. A failure leaves them
 * due for the scheduled drain, never lost.
 */
async function sendCommittedRefundNotices(options: {
    send: NotificationSender | undefined;
    outboxIds: readonly string[];
}): Promise<{ notificationCount: number; sideEffectErrors: number }> {
    if (options.outboxIds.length === 0 || !options.send) return { notificationCount: options.outboxIds.length, sideEffectErrors: 0 };
    try {
        await options.send(options.outboxIds);
        return { notificationCount: options.outboxIds.length, sideEffectErrors: 0 };
    } catch (error: unknown) {
        console.error("[orders-refund] Refund notice send failed after local commit:", error instanceof Error ? error.name : "error");
        return { notificationCount: 0, sideEffectErrors: 1 };
    }
}

/**
 * Sends the store-credit card's `gift_card_issued` row (committed with the
 * refund). A failure leaves it for the scheduled drain.
 */
async function sendStoreCreditNotification(options: {
    db: Database;
    send: NotificationSender | undefined;
    outboxId: string | undefined;
}): Promise<{ notificationCount: number; sideEffectErrors: number }> {
    if (!options.outboxId || !options.send) return { notificationCount: 0, sideEffectErrors: 0 };
    await options.send([options.outboxId]);
    return { notificationCount: 1, sideEffectErrors: 0 };
}

export function publicRefundResult<T extends {
    refundNotification?: unknown;
    notificationOutboxIds?: unknown;
    availabilityTransitionVariantIds?: unknown;
    storeCredit?: { giftCardId: string; last4: string; amountMinor: number; notificationOutboxId?: string };
}>(result: T): Omit<T, "refundNotification" | "notificationOutboxIds" | "availabilityTransitionVariantIds"> {
    const {
        refundNotification: _refundNotification,
        notificationOutboxIds: _outboxIds,
        availabilityTransitionVariantIds: _cacheSignal,
        ...publicResult
    } = result;
    if (!publicResult.storeCredit) return publicResult;
    const { notificationOutboxId: _outboxId, ...storeCredit } = publicResult.storeCredit;
    return { ...publicResult, storeCredit };
}

/**
 * One refund as staff, an agent or an app makes it: the refund, its timeline
 * line (once, with the request key) and its notifications. The dashboard
 * route and the app API (resources-refunds.ts) both run it.
 */
export async function executeOrderRefund(
    c: Context<{ Bindings: Env }>,
    // A refund moves money that can't be taken back: every caller names its retry key.
    request: RefundRequest & { requestKey: string },
): Promise<{ result: RefundServiceResult; notificationCount: number; sideEffectErrors: number }> {
    const db = c.get("db");
    let result: RefundServiceResult;
    try {
        result = await processRefund(
            db,
            { ...request, caller: refundCallerOf(c) },
            refundEncryptionKey(c),
            // App gateways refund through the same port as built-in ones (read only when one is named).
            () => requestPaymentProviders(c),
        );
    } catch (error: unknown) {
        if (error instanceof PartialRefundProcessedError) {
            await recordPartialRefundProcessedSideEffects({
                db,
                send: notificationSender(c),
                error,
                source: "orders-refund-partial-failure",
            });
        }
        throw error;
    }
    if (!result.success) throw new ValidationError(result.error || "Refund processing failed");
    if (result.replayed) {
        // A repeated click: the first request committed the timeline line and
        // the notice with the refund; the scheduled drain sends a notice it
        // didn't get to.
        return { result, notificationCount: 0, sideEffectErrors: 0 };
    }
    // The refund's own batch wrote its timeline line and the notice's outbox row: send it now.
    const sideEffects = await sendCommittedRefundNotices({
        send: notificationSender(c),
        outboxIds: result.notificationOutboxIds ?? [],
    });
    const storeCreditSideEffects = await sendStoreCreditNotification({
        db,
        send: notificationSender(c),
        outboxId: result.storeCredit?.notificationOutboxId,
    });
    // An app tax provider is owed a refund document for each refund payment
    // (0168 writes the command with it): sent now, retried by the scheduled drain.
    await afterResponse(c, "refund tax documents", () => processTaxDocumentCommandsForOrder(db, request.orderId, requestAppProviders(c)));
    return {
        result,
        notificationCount: sideEffects.notificationCount + storeCreditSideEffects.notificationCount,
        sideEffectErrors: sideEffects.sideEffectErrors + storeCreditSideEffects.sideEffectErrors,
    };
}

// ─── POST /:id/refund ────────────────────────────────────────────────────────

app.openapi(ORDER_REFUND.route, async (c) => {
    const request = await ORDER_REFUND.input(c, c.get("db"), validatedRequest(c));
    const { result, notificationCount, sideEffectErrors } = await executeOrderRefund(c, request);
    return ok(c, { ...publicRefundResult(result), notificationCount, sideEffectErrors });
});

// ─── POST /:id/refund-attempts/:attemptId/reconcile ─────────────────────────

const reconcileRefundAttemptRoute = createRoute({
    operationId: "dashboard.orders.refund_reconcile",
    permission: PERMISSIONS.ORDERS_REFUND,
    agent: { risk: "financial", openWorld: true, batch: "forbidden" },
    when: "Use when a refund's provider result is unknown and must be checked.",
    method: "post",
    path: "/{id}/refund-attempts/{attemptId}/reconcile",
    tags: ["Admin - Orders"],
    summary: "Check refund recovery",
    request: {
        params: z.object({
            id: z.string(),
            attemptId: z.string(),
        }),
    },
    responses: {
        200: {
            description: "Refund recovery check completed",
            content: { "application/json": { schema: reconcileRefundAttemptResultSchema } },
        },
        ...adminRefundRecoveryErrorResponses,
    },
});

app.openapi(reconcileRefundAttemptRoute, async (c) => {
    const { id: orderId, attemptId } = c.req.valid("param");
    const db = c.get("db");
    const result = await reconcileRefundAttemptForOrder(
        db,
        orderId,
        attemptId,
        {
            encryptionKey: getCredentialEncryptionKey(c.env as Record<string, unknown>),
            providers: () => requestPaymentProviders(c),
        },
    );
    if (!result.found) {
        throw new NotFoundError("Refund attempt not found");
    }

    const sideEffects = await recordReconciledRefundAttemptSideEffects({
        db,
        send: notificationSender(c),
        notifications: result.refundNotifications,
    });

    return ok(c, {
        attemptId,
        status: result.status,
        ...(result.reason && result.reason !== "not_found" ? { reason: result.reason } : {}),
        orderIds: result.orderIds,
        notificationCount: sideEffects.notificationCount,
        sideEffectErrors: sideEffects.sideEffectErrors,
    });
});

export { app as adminOrdersRefundRoutes };
