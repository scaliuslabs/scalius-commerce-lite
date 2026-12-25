// Helpers shared by the dashboard order reads and writes. Not exported from the domain entry.
import { qualifiedColumn } from "../../../utils/qualified-column";
import type { Database } from "@scalius/database/client";
import {
    orders,
    orderItems,
    orderInvoices,
    orderReturns,
    orderReturnLines,
    orderSupportRequests,
    orderHolds,
    orderTaxSnapshots,
    customers,
    deliveryShipments,
    paymentSessionAttempts,
    orderPayments,
    codTracking,
    refundAttempts,
    paymentPlans,
    webhookEvents,
    orderDiscountAllocations,
    orderEvents,
    paymentDisputes,
    OrderStatus,
    PaymentMethod,
    PaymentRecordStatus,
    PaymentStatus,
    ShipmentStatus,
} from "@scalius/database/schema";
import {
  isOnlinePaymentMethod,
  onlinePaymentMethodCondition,
  PAYMENT_BLOCKED_ORDER_STATUSES,
    paymentTakenCondition,
    paymentUnderwayCondition,
  setAsideRowSql,
} from "../../payments";
import { sql, eq, inArray, isNull, and, notInArray, type SQL } from "drizzle-orm";
import { PAYMENT_IN_FLIGHT_STATUSES } from "@scalius/shared/payment-record-state";
import type { BatchItem } from "drizzle-orm/batch";
import { calculateCustomerStats } from "@scalius/shared/customer-utils";
import { fromMinor } from "@scalius/shared/money";
import { unixToDate } from "@scalius/shared/utils";
import type { OrderChannel } from "@scalius/shared/order-channel";
import type {
    HeldCourierReport,
    OrderListItem,
    OrderPaymentRecoverySummary,
    OrderShipmentRecoverySummary,
    OrderShipmentSummary,
} from "../types";
import { hasActiveShipmentClaim, isShipmentClaimHeld, isShipmentClaimLeaseLive, noActiveRefundAttemptForOrderColumnCondition } from "../../order-kernel";
import { COURIER_REPORT_HELD, PROVIDER_OUTCOME_UNKNOWN } from "../../delivery";

// ─────────────────────────────────────────
// Service functions
// ─────────────────────────────────────────

export type SQLiteBatchItem = BatchItem<"sqlite">;

export const OPEN_ORDER_STATUSES = new Set<string>([
    OrderStatus.PENDING,
    OrderStatus.PROCESSING,
    OrderStatus.CONFIRMED,
]);

// Drizzle renders `${orders.id}` unqualified in a single-table select, and an
// unqualified `id` inside these EXISTS subqueries binds to the subquery table's
// own id column. Qualify the outer order explicitly.
const OUTER_ORDER_ID = qualifiedColumn(orders.id);

/** A parcel that still carries the order's address: not one the courier refused, cancelled or brought back. */
export function parcelOutCondition(): SQL {
    return notInArray(deliveryShipments.status, [ShipmentStatus.FAILED, ShipmentStatus.CANCELLED, ShipmentStatus.RETURNED]);
}

/** `parcels` of an order one of whose parcels is booked or out; 1 when all it had ended, null when it had none. */
export const PARCEL_OUT = 2;

export function orderEditEvidenceSelection() {
    const exists = (table: SQL, orderId: SQL, extra?: SQL) => sql<number>`EXISTS (
        SELECT 1 FROM ${table} WHERE ${orderId} = ${OUTER_ORDER_ID}${extra ? sql` AND ${extra}` : sql``}
    )`;
    return {
        paymentMethod: orders.paymentMethod,
        paymentStatus: orders.paymentStatus,
        paidAmountMinor: orders.paidAmountMinor,
        fulfillmentStatus: orders.fulfillmentStatus,
        inventoryAction: orders.inventoryAction,
        shipmentClaimId: orders.shipmentClaimId,
        archivedAt: orders.archivedAt,
        hasTaxSnapshot: exists(sql`${orderTaxSnapshots}`, sql`${orderTaxSnapshots.orderId}`),
        hasPaymentHistory: sql<number>`${paymentTakenCondition(OUTER_ORDER_ID)}`,
        hasPaymentUnderway: sql<number>`${paymentUnderwayCondition(OUTER_ORDER_ID)}`,
        // One column for both facts: the order page's read is at D1's limit of 100.
        parcels: sql<number | null>`(SELECT MAX(CASE WHEN ${parcelOutCondition()} THEN 2 ELSE 1 END)
            FROM ${deliveryShipments} WHERE ${deliveryShipments.orderId} = ${OUTER_ORDER_ID})`.mapWith(Number),
        hasRefundHistory: exists(sql`${refundAttempts}`, sql`${refundAttempts.orderId}`),
        hasReturnHistory: exists(sql`${orderReturns}`, sql`${orderReturns.orderId}`),
        hasInvoiceHistory: exists(sql`${orderInvoices}`, sql`${orderInvoices.orderId}`),
        hasPaymentPlan: exists(sql`${paymentPlans}`, sql`${paymentPlans.orderId}`),
        // A store promotion or an app discount: either is repriced only by checkout.
        hasPromotionAllocation: sql<number>`(${exists(sql`${orderDiscountAllocations}`, sql`${orderDiscountAllocations.orderId}`)}
            OR ${exists(sql`${orderEvents}`, sql`${orderEvents.orderId}`, sql`${orderEvents.kind} = 'app_discount'`)})`,
        hasHandedOverItem: exists(
            sql`${orderItems}`,
            sql`${orderItems.orderId}`,
            sql`${orderItems.fulfilledQuantity} > 0`,
        ),
        hasCleanCodTracking: exists(
            sql`${codTracking}`,
            sql`${codTracking.orderId}`,
            sql`${codTracking.codStatus} = 'pending'
              AND ${codTracking.collectedAt} IS NULL
              AND COALESCE(${codTracking.collectedAmountMinor}, 0) = 0`,
        ),
    };
}
export type OrderListPaymentAttemptRow = {
    orderId: string;
    gateway: string;
    paymentType: string;
    status: string;
    attempts: number;
    claimExpiresAt: number | null;
    createdAt: number;
    updatedAt: number;
};
type OrderRecoverySourceRow = {
    id: string;
    status: string;
    paymentStatus: string;
    paymentMethod: string | null;
    /** 1: the order's payment recovery applies; 2: and a provider's payment event waits for staff (manual reconciliation). */
    paymentRecoveryApplicable?: number | boolean;
    shipmentClaimId?: string | null;
    shipmentClaimExpiresAt?: Date | number | string | null;
};

/** Orders whose method is an online gateway (built-in or app), as SQL over `column`. */
export const onlinePaymentMethod = onlinePaymentMethodCondition;

const DEFAULT_PAYMENT_RECOVERY_SUMMARY: OrderPaymentRecoverySummary = {
    state: "none",
    label: "No payment recovery",
    message: null,
    gateway: null,
    paymentType: null,
    status: null,
    attempts: 0,
    activeProcessing: false,
    staleProcessing: false,
    updatedAt: null,
};

const DEFAULT_SHIPMENT_RECOVERY_SUMMARY: OrderShipmentRecoverySummary = {
    state: "none",
    reason: "none",
    severity: "info",
    activeLock: false,
    label: "No shipment recovery",
    message: null,
    shipmentId: null,
    status: null,
    providerType: null,
    canRefresh: false,
    canRetryCreate: false,
    canRepair: false,
    unknownOutcome: false,
    updatedAt: null,
};

function isHostedPaymentMethod(method: string | null | undefined): method is string {
    return isOnlinePaymentMethod(method);
}

const SETTLED_PAYMENT_STATUSES = [
    PaymentStatus.PAID,
    PaymentStatus.PARTIALLY_REFUNDED,
    PaymentStatus.REFUNDED,
] as const;

/** A provider's payment event the store could not apply on its own: staff check it with the provider. */
export function unappliedPaymentEventCondition() {
    return sql`${onlinePaymentMethodCondition(webhookEvents.provider)}
        AND ${webhookEvents.eventType} NOT LIKE 'courier.%'
        AND ${webhookEvents.status} IN ('failed', 'manual_reconciliation')`;
}

export function paymentRecoveryLifecycleCondition() {
    const orderIdSql = sql`${orders.id}`;
    // Open, unsettled orders retain their existing recovery policy. Closed or
    // settled (paid/refunded) orders surface only current provider/money work,
    // never an old failed attempt the buyer already paid past.
    // 2 (still applicable) when a provider's payment event waits for staff, or failed every try: money the store
    // could not apply on its own.
    return sql<number>`CASE
        WHEN EXISTS (
            SELECT 1 FROM ${webhookEvents}
            WHERE ${webhookEvents.orderId} = ${orderIdSql} AND ${unappliedPaymentEventCondition()}
        ) THEN 2
        WHEN NOT ${inArray(orders.status, [...PAYMENT_BLOCKED_ORDER_STATUSES])}
            AND NOT ${inArray(orders.paymentStatus, [...SETTLED_PAYMENT_STATUSES])} THEN 1
        WHEN ${inArray(orders.status, [OrderStatus.CANCELLED, OrderStatus.RETURNED])}
            AND ${orders.paidAmountMinor} > 0 THEN 1
        WHEN EXISTS (
            SELECT 1 FROM ${paymentSessionAttempts}
            WHERE ${paymentSessionAttempts.orderId} = ${orderIdSql}
              AND ${paymentSessionAttempts.status} = 'processing'
        ) THEN 1
        WHEN EXISTS (
            SELECT 1 FROM ${orderPayments}
            WHERE ${orderPayments.orderId} = ${orderIdSql}
              AND ${inArray(orderPayments.status, [...PAYMENT_IN_FLIGHT_STATUSES])}
        ) THEN 1
        WHEN NOT (${noActiveRefundAttemptForOrderColumnCondition(orderIdSql)}) THEN 1
        WHEN EXISTS (
            SELECT 1 FROM ${webhookEvents}
            WHERE ${webhookEvents.orderId} = ${orderIdSql}
              AND ${onlinePaymentMethodCondition(webhookEvents.provider)}
              AND ${webhookEvents.eventType} NOT LIKE 'courier.%'
              AND ${webhookEvents.status} IN ('processing', 'retrying')
        ) THEN 1
        ELSE 0
    END`;
}

function isActivePaymentAttempt(attempt: OrderListPaymentAttemptRow, nowSeconds: number) {
    return attempt.status === "processing"
        && attempt.claimExpiresAt !== null
        && attempt.claimExpiresAt > nowSeconds;
}

function isStalePaymentAttempt(attempt: OrderListPaymentAttemptRow, nowSeconds: number) {
    return attempt.status === "processing"
        && (attempt.claimExpiresAt === null || attempt.claimExpiresAt <= nowSeconds);
}

function findLatestAttempt(
    attempts: OrderListPaymentAttemptRow[],
    predicate: (attempt: OrderListPaymentAttemptRow) => boolean,
) {
    return attempts
        .filter(predicate)
        .sort((a, b) => b.updatedAt - a.updatedAt || b.createdAt - a.createdAt)[0] ?? null;
}

export function buildPaymentRecoverySummary(
    order: OrderRecoverySourceRow,
    attempts: OrderListPaymentAttemptRow[],
    nowSeconds: number,
): OrderPaymentRecoverySummary {
    const activeAttempt = findLatestAttempt(attempts, (attempt) => isActivePaymentAttempt(attempt, nowSeconds));
    if (activeAttempt) {
        return {
            state: "processing",
            label: "Payment setup running",
            message: "An online payment session is being prepared. Avoid manual recovery until it finishes.",
            gateway: activeAttempt.gateway,
            paymentType: activeAttempt.paymentType,
            status: activeAttempt.status,
            attempts: activeAttempt.attempts,
            activeProcessing: true,
            staleProcessing: false,
            updatedAt: unixToDate(activeAttempt.updatedAt),
        };
    }

    const failedAttempt = findLatestAttempt(attempts, (attempt) => attempt.status === "failed");
    const staleAttempt = findLatestAttempt(attempts, (attempt) => isStalePaymentAttempt(attempt, nowSeconds));
    const isClosed = (PAYMENT_BLOCKED_ORDER_STATUSES as readonly string[]).includes(order.status)
        || (SETTLED_PAYMENT_STATUSES as readonly string[]).includes(order.paymentStatus);
    if (isClosed && !order.paymentRecoveryApplicable && !staleAttempt) {
        return { ...DEFAULT_PAYMENT_RECOVERY_SUMMARY };
    }
    // A provider's event the store could not apply (money taken after a cancel): staff check it, open order or not.
    if (Number(order.paymentRecoveryApplicable) === 2) {
        return {
            state: "needs_attention",
            label: "Payment needs attention",
            message: "A payment provider reported money the store could not apply on its own. Check the payment with the provider, and refund it if it was taken.",
            gateway: order.paymentMethod,
            paymentType: null,
            status: order.paymentStatus,
            attempts: 0,
            activeProcessing: false,
            staleProcessing: false,
            updatedAt: null,
        };
    }
    const attentionAttempt = failedAttempt ?? staleAttempt;
    if (attentionAttempt || (isHostedPaymentMethod(order.paymentMethod) && order.paymentStatus === PaymentStatus.FAILED)) {
        return {
            state: "needs_attention",
            label: failedAttempt || order.paymentStatus === PaymentStatus.FAILED
                ? "Payment needs attention"
                : "Payment setup stalled",
            message: isClosed
                ? "This order still has payment activity to reconcile. Review the payment card."
                : failedAttempt || order.paymentStatus === PaymentStatus.FAILED
                ? "The online payment flow failed. Open the order payment panel to retry or reconcile."
                : "Payment setup stopped before finishing. Open the order payment panel before taking shipment or delete actions.",
            gateway: attentionAttempt?.gateway ?? order.paymentMethod,
            paymentType: attentionAttempt?.paymentType ?? null,
            status: attentionAttempt?.status ?? order.paymentStatus,
            attempts: attentionAttempt?.attempts ?? 0,
            activeProcessing: false,
            staleProcessing: staleAttempt !== null,
            updatedAt: unixToDate(attentionAttempt?.updatedAt),
        };
    }

    if (
        isHostedPaymentMethod(order.paymentMethod)
        && order.status === OrderStatus.INCOMPLETE
        && order.paymentStatus === PaymentStatus.UNPAID
    ) {
        const latestAttempt = findLatestAttempt(attempts, () => true);
        return {
            state: "awaiting_payment",
            label: "Awaiting online payment",
            message: "The order is waiting for buyer payment or gateway confirmation.",
            gateway: latestAttempt?.gateway ?? order.paymentMethod,
            paymentType: latestAttempt?.paymentType ?? null,
            status: latestAttempt?.status ?? order.paymentStatus,
            attempts: latestAttempt?.attempts ?? 0,
            activeProcessing: false,
            staleProcessing: false,
            updatedAt: unixToDate(latestAttempt?.updatedAt),
        };
    }

    return { ...DEFAULT_PAYMENT_RECOVERY_SUMMARY };
}

/** The courier's report a shipment row is held for, from its recorded facts; null for any other row. */
export function heldCourierReport(row: { rawStatus: string | null; metadata: string | null }): HeldCourierReport | null {
    if (row.rawStatus !== COURIER_REPORT_HELD) return null;
    let held: Record<string, unknown> = {};
    try {
        const metadata = JSON.parse(row.metadata ?? "{}") as { reconciliation?: Record<string, unknown> };
        held = metadata.reconciliation ?? {};
    } catch {
        return null;
    }
    const text = (value: unknown) => (typeof value === "string" ? value : "");
    return { previousStatus: text(held.previousStatus), reportedStatus: text(held.providerStatus), rawStatus: text(held.rawProviderStatus) };
}

export function buildShipmentRecoverySummary(
    order: OrderRecoverySourceRow,
    latestShipment: OrderShipmentSummary | null,
    nowSeconds: number,
): OrderShipmentRecoverySummary {
    // A running lease is a booking in flight; an expired or held one waits for resolution.
    const hasActiveClaim = isShipmentClaimLeaseLive(order, nowSeconds) && !isShipmentClaimHeld(order);
    const hasClaim = Boolean(order.shipmentClaimId);
    const status = latestShipment?.status?.toLowerCase() ?? null;
    const shipmentId = latestShipment?.id ?? null;
    const providerType = latestShipment?.providerType ?? null;
    const canProviderRefresh = Boolean(latestShipment?.providerId && latestShipment.externalId);

    if (latestShipment?.rawStatus === PROVIDER_OUTCOME_UNKNOWN) {
        return {
            state: "needs_attention",
            reason: "courier_unconfirmed",
            severity: "danger",
            activeLock: true,
            label: "Courier confirmation needed",
            message: "The courier may have accepted this shipment, but Scalius could not confirm the result. Check the courier portal or contact the courier with this order ID before attempting another booking.",
            shipmentId,
            status,
            providerType,
            canRefresh: false,
            canRetryCreate: false,
            canRepair: false,
            unknownOutcome: true,
            updatedAt: latestShipment.updatedAt,
        };
    }

    if (status === ShipmentStatus.RECONCILE_REQUIRED && latestShipment?.rawStatus === COURIER_REPORT_HELD) {
        return {
            state: "needs_attention",
            reason: "courier_report",
            severity: "danger",
            activeLock: true,
            label: "The courier reported another outcome",
            message: "The courier reported a different settled state for this parcel. Apply the report (the order and its stock follow it) or keep the shipment as it was.",
            shipmentId,
            status,
            providerType,
            // A refresh keeps the courier's latest word with the hold; the decision is apply or keep, never a plain Repair.
            canRefresh: true,
            canRetryCreate: false,
            canRepair: false,
            unknownOutcome: false,
            courierReport: latestShipment.courierReport ?? null,
            updatedAt: latestShipment.updatedAt,
        };
    }

    if (status === ShipmentStatus.RECONCILE_REQUIRED) {
        return {
            state: "needs_attention",
            reason: "reconcile_required",
            severity: "danger",
            activeLock: true,
            label: "Shipment needs reconciliation",
            message: "A courier request may have reached the provider, but local order finalization did not settle. Open the shipment history before changing this order.",
            shipmentId,
            status,
            providerType,
            // A refresh refuses a shipment waiting for reconciliation; Repair finishes it.
            canRefresh: false,
            canRetryCreate: false,
            canRepair: true,
            unknownOutcome: false,
            updatedAt: latestShipment?.updatedAt ?? null,
        };
    }

    if (hasActiveClaim) {
        return {
            state: "creating",
            reason: "creating",
            severity: "warning",
            activeLock: true,
            label: "Shipment creation running",
            message: "A shipment is being created or recovered. Wait for it to finish before editing, deleting, or shipping this order again.",
            shipmentId,
            status,
            providerType,
            canRefresh: false,
            canRetryCreate: false,
            canRepair: false,
            unknownOutcome: false,
            updatedAt: latestShipment?.updatedAt ?? null,
        };
    }

    // An expired claim locks the order until it is resolved (the maintenance
    // sweep does it unprompted; Repair does it now): no attempt row, or a
    // failed or cancelled one, releases it; anything else becomes a
    // reconciliation or a courier confirmation.
    // A claim whose own attempt is shown failed or cancelled holds nothing.
    const claimShipment = latestShipment?.id === order.shipmentClaimId;
    if (hasClaim && hasActiveShipmentClaim({
        ...order,
        ...(claimShipment ? { shipmentClaimShipmentStatus: status } : {}),
    }, nowSeconds)) {
        return {
            state: "needs_attention",
            reason: "claim_expired",
            severity: "danger",
            activeLock: true,
            label: "Shipment recovery required",
            message: "A previous shipment attempt expired without a clean finish. Repair checks the attempt: it is released if nothing was booked, otherwise it asks for courier confirmation.",
            shipmentId: order.shipmentClaimId ?? shipmentId,
            status: claimShipment ? status : null,
            providerType: claimShipment ? providerType : null,
            canRefresh: false,
            canRetryCreate: false,
            canRepair: true,
            unknownOutcome: false,
            updatedAt: latestShipment?.updatedAt ?? null,
        };
    }

    if (status === ShipmentStatus.CREATING) {
        return {
            state: "creating",
            reason: "creating",
            severity: "warning",
            activeLock: true,
            label: "Shipment creation running",
            message: "The courier shipment row is still being created. Wait for it to settle before retrying.",
            shipmentId,
            status,
            providerType,
            canRefresh: false,
            canRetryCreate: false,
            canRepair: false,
            unknownOutcome: false,
            updatedAt: latestShipment?.updatedAt ?? null,
        };
    }

    // A failed pickup or delivery is an attempt (the courier tries again), not a booking to fix (R3-ORD-05).
    if (status === ShipmentStatus.FAILED) {
        return {
            state: "failed",
            reason: "failed",
            severity: "warning",
            activeLock: false,
            label: "Shipment failed",
            message: "Fix the delivery provider setup or address issue, then create a new shipment.",
            shipmentId,
            status,
            providerType,
            canRefresh: canProviderRefresh,
            canRetryCreate: true,
            canRepair: false,
            unknownOutcome: false,
            updatedAt: latestShipment?.updatedAt ?? null,
        };
    }

    return { ...DEFAULT_SHIPMENT_RECOVERY_SUMMARY };
}

export interface OrderListFactsRow {
    orderNumber: number | null;
    listCurrencyCode: string;
    archivedAt: Date | null;
    channel: OrderChannel;
    channelSource: string | null;
    /** The sales channel the order sold from (MARKETS-DESIGN D6). */
    salesChannelId: string;
    openRequestType: string | null;
    /** An app's hold for staff review is open (orders/holds.ts). */
    onHold: number | boolean;
    codStatus: string | null;
    codDeliveryAttempts: number | null;
    returnedValueMinor: number;
    refundedMinor: number;
    /** Return value staff chose to keep (a restocking fee), from `refund_kept` timeline entries. */
    keptMinor: number;
    /** Money banks withdrew in disputes and kept (`orders.disputed_minor`). */
    disputedMinor: number;
    /** A dispute on the order is still open (the bank has not decided): nothing is lost yet. */
    disputeOpen: number | boolean;
    requiresShipping: boolean;
    shippingMethodKind: "delivery" | "pickup" | null;
    pickupReadyAt: Date | null;
}

/**
 * Per-order facts the list and detail both show: where the order came from,
 * the open customer request, the cash-on-delivery state, and the value of
 * received returns versus what was already refunded (the "refund owed"
 * amount, ORD-05).
 */
export function orderListFactsSelection() {
    const outerOrderId = sql`${orders.id}`;
    return {
        orderNumber: orders.orderNumber,
        // The order's currency (MARKETS-DESIGN step 6): a list shows each order in it.
        // An expression, not the column: D1 keys joined rows by column name.
        listCurrencyCode: sql<string>`(${orders.currencyCode} || '')`,
        archivedAt: orders.archivedAt,
        channel: orders.channel,
        channelSource: orders.channelSource,
        salesChannelId: orders.salesChannelId,
        disputedMinor: orders.disputedMinor,
        requiresShipping: orders.requiresShipping,
        shippingMethodKind: orders.shippingMethodKind,
        pickupReadyAt: orders.pickupReadyAt,
        openRequestType: sql<string | null>`(
            SELECT ${orderSupportRequests.type} FROM ${orderSupportRequests}
            WHERE ${orderSupportRequests.orderId} = ${outerOrderId}
              AND ${orderSupportRequests.activeKey} IS NOT NULL
            LIMIT 1
        )`,
        // Through payment_disputes(order_id): an order has few disputes.
        disputeOpen: sql<number>`EXISTS (
            SELECT 1 FROM ${paymentDisputes}
            WHERE ${paymentDisputes.orderId} = ${outerOrderId} AND ${paymentDisputes.status} IN ('needs_response', 'under_review')
        )`,
        // The partial open-holds index answers this per row.
        onHold: sql<number>`EXISTS (
            SELECT 1 FROM ${orderHolds}
            WHERE ${orderHolds.orderId} = ${outerOrderId} AND ${orderHolds.releasedAt} IS NULL
        )`,
        codStatus: codTracking.codStatus,
        codDeliveryAttempts: codTracking.deliveryAttempts,
        // Divided once per item, over all its returns: units sent back one at a time are worth the whole line.
        returnedValueMinor: sql<number>`COALESCE((
            SELECT SUM(
                (${orderItems.lineSubtotalMinor} - ${orderItems.discountAmountMinor}
                  + CASE WHEN ${orders.pricesIncludeTax} = 1 THEN 0 ELSE ${orderItems.taxAmountMinor} END)
                * came_back.units / ${orderItems.quantity}
            )
            FROM (
                SELECT ${orderReturnLines.orderItemId} AS item_id, CAST(SUM(${orderReturnLines.receivedQuantity}) AS INTEGER) AS units
                FROM ${orderReturnLines}
                INNER JOIN ${orderReturns} ON ${orderReturns.id} = ${orderReturnLines.returnId}
                WHERE ${orderReturnLines.orderId} = ${outerOrderId}
                  AND ${orderReturns.status} NOT IN ('cancelled', 'rejected')
                GROUP BY ${orderReturnLines.orderItemId}
            ) AS came_back
            INNER JOIN ${orderItems} ON ${orderItems.id} = came_back.item_id
            WHERE ${orderItems.quantity} > 0
        ), 0)`,
        refundedMinor: sql<number>`COALESCE((
            SELECT SUM(${orderPayments.amountMinor}) FROM ${orderPayments}
            WHERE ${orderPayments.orderId} = ${outerOrderId}
              AND ${orderPayments.paymentType} = 'refund'
              AND ${orderPayments.status} = ${PaymentRecordStatus.REFUNDED}
              AND NOT ${setAsideRowSql()}
        ), 0)`,
        // Through order_events(order_id, created_at): an order has few entries.
        keptMinor: sql<number>`COALESCE((
            SELECT SUM(CAST(json_extract(${orderEvents.data}, '$.amountMinor') AS INTEGER)) FROM ${orderEvents}
            WHERE ${orderEvents.orderId} = ${outerOrderId}
              AND ${orderEvents.kind} = 'refund_kept'
        ), 0)`,
    };
}

export function presentOrderListFacts(order: OrderListFactsRow & {
    paymentMethod: string | null;
    paidAmountMinor: number;
    currencyDecimalPlaces: number;
}) {
    const refundedMinor = Number(order.refundedMinor) || 0;
    const capturedMinor = order.paidAmountMinor + refundedMinor;
    // What a bank took back in a dispute is with the buyer already, as a refund is.
    const wentBackMinor = refundedMinor + (Number(order.disputedMinor) || 0);
    const refundDueMinor = Math.max(
        0,
        Math.min(Number(order.returnedValueMinor) || 0, capturedMinor) - wentBackMinor - (Number(order.keptMinor) || 0),
    );
    return {
        orderNumber: order.orderNumber,
        currencyCode: order.listCurrencyCode,
        archivedAt: unixToDate(order.archivedAt),
        channel: order.channel,
        channelSource: order.channelSource,
        salesChannelId: order.salesChannelId,
        openRequestType: order.openRequestType as OrderListItem["openRequestType"],
        onHold: Boolean(Number(order.onHold)),
        cod: order.paymentMethod === PaymentMethod.COD && order.codStatus
            ? { status: order.codStatus, deliveryAttempts: order.codDeliveryAttempts ?? 0 }
            : null,
        refundDue: fromMinor(refundDueMinor, order.currencyDecimalPlaces),
        refundedAmount: fromMinor(refundedMinor, order.currencyDecimalPlaces),
        // The store's loss to disputes, never owed by the buyer.
        disputedAmount: fromMinor(Number(order.disputedMinor) || 0, order.currencyDecimalPlaces),
        disputeOpen: Boolean(Number(order.disputeOpen)),
        requiresShipping: order.requiresShipping !== false,
        shippingMethodKind: order.shippingMethodKind ?? null,
        pickupReadyAt: order.pickupReadyAt ?? null,
    };
}

export async function updateCustomerStatsService(db: Database, customerId: string) {
    const customerOrders = await db.select({ createdAt: orders.createdAt })
        .from(orders).where(and(
            eq(orders.customerId, customerId),
            isNull(orders.deletedAt),
        ));
    const stats = calculateCustomerStats(customerOrders);
    await db.update(customers).set({
        totalOrders: stats.totalOrders,
        lastOrderAt: stats.lastOrderAt ? sql`${Math.floor(stats.lastOrderAt.getTime() / 1000)}` : null,
        updatedAt: sql`unixepoch()`,
    }).where(eq(customers.id, customerId));
}
