import { createRoute, z } from "@hono/zod-openapi";
import { adminRouter } from "./admin-router";
import type { Context } from "hono";
import { MAX_LINE_QUANTITY, MAX_ORDER_LINES } from "@scalius/shared/order-limits";
import type { Database } from "@scalius/database/client";
import {
    assertTypedRefundAmount,
    PartialRefundProcessedError,
    prepareRefund,
    processRefund,
    type RefundCaller,
    type RefundNotificationFact,
    type RefundRequest,
    type RefundServiceResult,
    reconcileRefundAttemptForOrder,
    isPaymentMethodId,
} from "@scalius/core/modules/payments";
import { GIFT_CARD_PAYMENT_METHOD } from "@scalius/core/modules/gift-cards";
import { requestPaymentProviders } from "../../plugins/providers/payment";
import type { NotificationSender } from "@scalius/core/modules/notifications";
import { NotFoundError, ValidationError } from "../../utils/api-error";
import { ok } from "../../utils/api-response";
import { getCredentialEncryptionKey } from "../../utils/encryption-key";
import { idempotencyKeyHeaderSchema } from "./idempotency";
import { requiredRequestKey } from "./idempotency-key";
import {
    conflictResponse,
    errorResponses,
    serviceUnavailableResponse,
    successEnvelope,
} from "../../schemas/responses";

import {
    sendOrderRefundNotification,
    sendOrderStatusChangeNotification,
} from "../../utils/order-notifications";
import { notificationSender } from "../../background/notification-sender";
import { afterResponse } from "../../background/after-response";
import { processTaxDocumentCommandsForOrder } from "@scalius/core/modules/tax";
import { requestAppProviders } from "../../plugins/providers/app-providers";
import { requestStaffId } from "./request-actor";
import { minorMoney } from "@scalius/shared/money-field";
import { MAX_MINOR_AMOUNT } from "@scalius/shared/money";

const app = adminRouter();

// ─── Inline response schemas ────────────────────────────────────────────────

/** Where a refund goes: back to the original payments, or one new gift card. */
const REFUND_SETTLEMENTS = ["original", "store_credit"] as const satisfies ReadonlyArray<NonNullable<RefundRequest["settlement"]>>;

/** The order lines a refund is for: quantities only, the amount stays the money (`refund.*` events carry them). */
export const refundLinesSchema = z.array(z.object({
    orderItemId: z.string().min(1).max(180),
    quantity: z.number().int().min(1).max(MAX_LINE_QUANTITY),
}).strict()).min(1).max(MAX_ORDER_LINES).openapi({
    description: "Which order lines (and how many units of each) the refund is for; each at most its quantity less what earlier refunds named. Omit for an amount-only refund.",
});

const refundResultSchema = z.object({
    success: z.boolean(),
    gateway: z.string(),
    orderRefundId: z.string().optional().openapi({ description: "The refund record (dashboard.resources.refunds.list)." }),
    refundId: z.string().optional(),
    amountMinor: minorMoney(z.number().int(), "order").openapi({ description: "What the refund gives back, in minor units of the order's currency." }),
    processingAmountMinor: minorMoney(z.number().int(), "order").optional().openapi({
        description: "Of amountMinor, what the provider accepted and is still completing (a refund waiting on the merchant's balance or the buyer's bank details). It counts as paid until the provider reports it done; absent when none.",
    }),
    isFullRefund: z.boolean(),
    manualSettlementRecorded: z.boolean().optional(),
    replayed: z.boolean().optional(),
    settlement: z.enum(REFUND_SETTLEMENTS).optional(),
    storeCredit: z.object({
        giftCardId: z.string(),
        last4: z.string(),
        amountMinor: minorMoney(z.number().int(), "order"),
    }).optional().openapi({
        description: "The store-credit gift card this refund issued (last 4 only; the code is sent to the customer).",
    }),
    notificationCount: z.number(),
    sideEffectErrors: z.number(),
    error: z.string().optional(),
}).passthrough();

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

const adminRefundMutationErrorResponses = {
    400: errorResponses[400],
    401: errorResponses[401],
    403: errorResponses[403],
    404: errorResponses[404],
    409: conflictResponse,
    503: serviceUnavailableResponse,
} as const;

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

// ─── POST /:id/refund ────────────────────────────────────────────────────────

const refundOrderBodySchema = z.object({
    amountMinor: minorMoney(z.number().int().min(1).max(MAX_MINOR_AMOUNT), "order").optional().openapi({
        description: "What goes back, in minor units of the order's currency; at most what was paid less what was refunded. Omit to refund everything still refundable. An amount naming no lines is on the store's price increment (whole taka in a BDT store) unless it is everything still paid.",
    }),
    reason: z.string().optional(),
    gateway: z.string().max(160)
        .refine((method) => method === GIFT_CARD_PAYMENT_METHOD || isPaymentMethodId(method), "Unsupported payment method")
        .optional().openapi({
            description: "Refund only payments taken by this method (`cod`, a gateway id, an app provider's `<plugin id>:<provider id>`, or gift_card: only the gift-card tenders).",
        }),
    manualSettlementConfirmed: z.boolean().optional(),
    returnLatePaymentByHand: z.boolean().optional().openapi({
        description: "Pay back by hand a late payment whose automatic refund failed (a refund source with returnableByHand) instead of through its provider. Needs manualSettlementConfirmed; recorded on the order as the staff member's decision.",
    }),
    settlement: z.enum(REFUND_SETTLEMENTS).optional().openapi({
        description: "original (default): back to the payments it came from. store_credit: one new gift card for the whole amount, sent to the order contact; no cash or provider refund.",
    }),
    requestKey: z.string().trim().min(8).max(128).regex(/^[A-Za-z0-9_-]+$/).optional().openapi({
        description: "One key per refund (per dialog opening). Repeating it returns the first refund. Required unless the Idempotency-Key header carries it.",
    }),
    lines: refundLinesSchema.optional(),
// A field it does not know is refused, never dropped: an amount sent under
// another name must not become a refund of everything.
}).strict();

type DashboardRefundBody = z.infer<typeof refundOrderBodySchema>;

const refundOrderRoute = createRoute({
    operationId: "dashboard.orders.refund",
    method: "post",
    path: "/{id}/refund",
    tags: ["Admin - Orders"],
    summary: "Process order refund",
    request: {
        params: z.object({ id: z.string() }),
        headers: z.object({
            "idempotency-key": idempotencyKeyHeaderSchema.shape["idempotency-key"].openapi({
                description: "One key per refund: a repeat returns the first refund instead of refunding again. Send it here or as body.requestKey (which wins when both are sent); one of them is required.",
            }),
        }),
        body: {
            content: {
                "application/json": {
                    schema: refundOrderBodySchema
                }
            }
        }
    },
    responses: {
        200: {
            description: "Refund processed",
            content: { "application/json": { schema: successEnvelope(refundResultSchema) } },
        },
        ...adminRefundMutationErrorResponses,
    }
});

/** Who asks comes from the request's principal, never from the body: an app or agent may not turn a COD or recorded payment into store credit. */
function refundCallerOf(c: Context): RefundCaller {
    return c.get("pluginPrincipal") ? "app" : c.get("agentPrincipal") ? "agent" : "staff";
}

/** The durable key also seals a store-credit card's code (fails closed when missing). */
function refundEncryptionKey(c: Context): string | undefined {
    return getCredentialEncryptionKey(c.env as Record<string, unknown>);
}

/**
 * Every read and refusal of the refund `executeOrderRefund` would make, writing
 * nothing (`prepareRefund`): an agent's refund is prepared before anyone is
 * asked to approve it (agent-access/prepare.ts).
 */
export async function prepareOrderRefund(c: Context, db: Database, request: RefundRequest & { requestKey: string }): Promise<void> {
    await prepareRefund(db, { ...request, caller: refundCallerOf(c) }, refundEncryptionKey(c));
}

/** The dashboard refund's request, from its validated body and header (the route and its prepare). */
export async function dashboardRefundRequest(
    c: Context,
    db: Database,
    orderId: string,
    data: DashboardRefundBody,
    headerKey: string | undefined,
): Promise<RefundRequest & { requestKey: string }> {
    // A refund with no key is refused: its retry would refund again.
    const requestKey = await requiredRequestKey(c, "dashboard.orders.refund", headerKey, data.requestKey, "requestKey");
    // A free amount a person typed is on the store's price increment; one naming lines may be
    // their exact total, and the app API's refund (an exact amount) is never held to it.
    if (data.amountMinor !== undefined && !data.lines) await assertTypedRefundAmount(db, orderId, data.amountMinor);
    return {
        orderId,
        ...(data.amountMinor !== undefined ? { amountMinor: data.amountMinor } : {}),
        reason: data.reason ?? "Refund requested",
        gateway: data.gateway,
        manualSettlementConfirmed: data.manualSettlementConfirmed,
        ...(data.returnLatePaymentByHand ? { returnLatePaymentByHand: true } : {}),
        requestKey,
        settlement: data.settlement,
        actorUserId: requestStaffId(c),
        ...(data.lines ? { lines: data.lines } : {}),
    };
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

app.openapi(refundOrderRoute, async (c) => {
    const orderId = c.req.valid("param").id;
    const request = await dashboardRefundRequest(c, c.get("db"), orderId, c.req.valid("json"), c.req.valid("header")["idempotency-key"]);
    const { result, notificationCount, sideEffectErrors } = await executeOrderRefund(c, request);
    return ok(c, { ...publicRefundResult(result), notificationCount, sideEffectErrors });
});

// ─── POST /:id/refund-attempts/:attemptId/reconcile ─────────────────────────

const reconcileRefundAttemptRoute = createRoute({
    operationId: "dashboard.orders.refund_reconcile",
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
