// The facts an order's actions are decided by (@scalius/shared/order-admin-actions),
// selected with the order row in the statement a read or a command already
// makes: the list's enrichment batch, the page's second read, the status
// command's own read and bulk confirm's. One selection, one presenter, so a
// row, its page and the commands never decide differently.
import type { OrderAdminActions } from "@scalius/shared/order-admin-actions";
import type { Database } from "@scalius/database/client";
import {
    codTracking,
    deliveryShipments,
    giftCardTransactions,
    orderItems,
    orderPayments,
    orders,
    orderSupportRequests,
    PaymentRecordStatus,
    PaymentStatus,
    ShipmentStatus,
} from "@scalius/database/schema";
import { eq, inArray, sql, type SQL } from "drizzle-orm";
import { PAYMENT_HOLDING_STATUSES, PAYMENT_IN_FLIGHT_STATUSES } from "@scalius/shared/payment-record-state";
import { GIFT_CARD_PAYMENT_METHOD, listHeldGiftCardTenders, type HeldGiftCardTender } from "../../gift-cards";
import { paymentLedgerTotalsSql, setAsideHeldSql, setAsideRowSql } from "../../payments";
import {
    activePaymentSessionAttemptExistsCondition,
    noActiveRefundAttemptForOrderColumnCondition,
    noRefundLocksOrderForColumnCondition,
    orderPaymentPlanStatusSql,
    shipmentClaimShipmentStatusSql,
    refundedUnitsSql,
    unitsLeftSql,
    unitsOutSql,
} from "../../order-kernel";
import { qualifiedColumn } from "../../../utils/qualified-column";
import { noOpenOrderHoldCondition } from "../holds";
import { presentOrderActions, summarizeHandOverUnits } from "../actions";
import { buildShipmentRecoverySummary } from "../admin/shared";

/**
 * Historical captures remain succeeded after a refund; only their net money
 * or an unfinished payment blocks cancellation. Net money is what was
 * received, less what went back, less what banks withdrew in disputes (the
 * store holds none of it, so there is nothing to refund). Money set aside is
 * not the order's: it goes back, or waits in Money to return, whatever the
 * order's status.
 */
export function cancellationPaymentRecordsSafeCondition(orderId: string | SQL): SQL {
    return sql`
        NOT EXISTS (
            SELECT 1 FROM ${orderPayments}
            WHERE ${orderPayments.orderId} = ${orderId}
              AND ${inArray(orderPayments.status, [...PAYMENT_IN_FLIGHT_STATUSES])}
              AND NOT ${setAsideRowSql()}
        )
        AND (SELECT coalesce(sum(CASE
            WHEN ${orderPayments.paymentType} <> 'refund' AND ${orderPayments.status} = ${PaymentRecordStatus.SUCCEEDED}
              THEN ${orderPayments.amountMinor}
            WHEN ${orderPayments.paymentType} = 'refund' AND ${orderPayments.status} = ${PaymentRecordStatus.REFUNDED}
              THEN -${orderPayments.amountMinor}
            ELSE 0 END), 0)
            FROM ${orderPayments} WHERE ${orderPayments.orderId} = ${orderId} AND NOT ${setAsideRowSql()})
          - ${paymentLedgerTotalsSql(orderId).withdrawnMinor} = 0
    `;
}


/**
 * The money on the order is gift-card tender only (no gateway or cash was
 * taken, and nothing else is pending): the held tenders, which cancelling
 * gives back. Null when the order has no gift-card money, or other money too
 * (that goes through the refund flow first).
 */
export async function giftCardOnlyTenders(
    db: Database,
    orderId: string,
    payment: { paymentStatus: string; paidAmountMinor: number },
): Promise<HeldGiftCardTender[] | null> {
    if (payment.paidAmountMinor <= 0) return null;
    if (payment.paymentStatus !== PaymentStatus.PAID && payment.paymentStatus !== PaymentStatus.PARTIAL) return null;
    // One read: the succeeded gift-card tender, and any other money in flight or taken.
    const money = await db
        .select({
            giftCardMinor: sql<number>`coalesce(sum(CASE
                WHEN ${orderPayments.paymentMethod} = ${GIFT_CARD_PAYMENT_METHOD}
                 AND ${orderPayments.status} = ${PaymentRecordStatus.SUCCEEDED}
                THEN ${orderPayments.amountMinor} ELSE 0 END), 0)`,
            otherRows: sql<number>`coalesce(sum(CASE
                WHEN ${orderPayments.paymentMethod} <> ${GIFT_CARD_PAYMENT_METHOD}
                 AND ${inArray(orderPayments.status, [...PAYMENT_HOLDING_STATUSES])}
                 AND NOT ${setAsideRowSql()}
                THEN 1 ELSE 0 END), 0)`,
        })
        .from(orderPayments)
        .where(eq(orderPayments.orderId, orderId))
        .get();
    if (!money || Number(money.otherRows) > 0 || Number(money.giftCardMinor) !== payment.paidAmountMinor) return null;
    const tenders = await listHeldGiftCardTenders(db, orderId);
    const heldMinor = tenders.reduce((total, tender) => total + tender.amountMinor, 0);
    return heldMinor === payment.paidAmountMinor ? tenders : null;
}



const OUTER = qualifiedColumn(orders.id);
const q = qualifiedColumn;

/** Of an order's parcels, one held for staff comes before the latest: it locks the order, so the order must show it. */
export const waitsForStaffFirst = sql`CASE WHEN ${deliveryShipments.status} = ${ShipmentStatus.RECONCILE_REQUIRED} THEN 0 ELSE 1 END`;

/** One kind of line's units: still to hand over (`left`), handed over, or out (handed over and not back). */
function units(type: string | null, which: "left" | "handedOver" | "out"): SQL<number> {
    const amount = which === "left" ? unitsLeftSql() : which === "out" ? unitsOutSql() : sql`${orderItems.fulfilledQuantity}`;
    return sql<number>`(SELECT coalesce(sum(${amount}), 0) FROM ${orderItems}
        WHERE ${orderItems.orderId} = ${OUTER}${type ? sql` AND ${orderItems.fulfillmentType} = ${type}` : sql``})`.mapWith(Number);
}

/** Written in, not bound: the order list reads these facts with every filter it has, near D1's 100 values a statement. */
const UNSETTLED_PARCEL_STATUSES = sql.raw([ShipmentStatus.RETURNING, ShipmentStatus.PARTIAL_DELIVERED, ShipmentStatus.RECONCILE_REQUIRED].map((status) => `'${status}'`).join(", "));

/** A parcel of the order is coming back, was kept in part, or waits for staff's word. */
export function unsettledParcelCondition(orderId: string | SQL): SQL {
    return sql`EXISTS (SELECT 1 FROM ${deliveryShipments} WHERE ${deliveryShipments.orderId} = ${orderId}
        AND (${deliveryShipments.returningAt} IS NOT NULL OR ${deliveryShipments.status} IN (${UNSETTLED_PARCEL_STATUSES})))`;
}

/** The order's buyer requests that wait for an answer: a condition on their table. */
export function openRequestCondition(orderId: string | SQL): SQL {
    return sql`${orderSupportRequests.orderId} = ${orderId} AND ${orderSupportRequests.activeKey} IS NOT NULL`;
}

/**
 * Its buyer does not wait for a cancellation: what a run over many orders asks,
 * in its write too, before it confirms or sends one. The order's own page asks
 * staff for a second yes instead.
 */
export function noOpenCancelRequestCondition(orderId: string | SQL): SQL {
    return sql`NOT EXISTS (SELECT 1 FROM ${orderSupportRequests} WHERE ${openRequestCondition(orderId)} AND ${orderSupportRequests.type} = 'cancel_pre_shipment')`;
}

/**
 * Everything an order's actions are decided by, as columns of a select from
 * `orders` (each fact a subquery on the order's own rows). Each expression is
 * named: D1 keys a batch's rows by column name.
 */
export function orderActionFactsSelection() {
    const paid = (expression: SQL) => sql<number>`(SELECT coalesce(sum(${expression}), 0) FROM ${orderPayments} WHERE ${orderPayments.orderId} = ${OUTER})`.mapWith(Number);
    // Gift-card tender only (`giftCardOnlyTenders`, in one expression): its succeeded tenders, each
    // matching its card's redeem debit, are all the money taken, and nothing else is in flight or taken.
    const giftCardMinor = paid(sql`CASE WHEN ${orderPayments.paymentMethod} = ${GIFT_CARD_PAYMENT_METHOD}
        AND ${orderPayments.status} = ${PaymentRecordStatus.SUCCEEDED} THEN ${orderPayments.amountMinor} ELSE 0 END`);
    const otherMoneyRows = paid(sql`CASE WHEN ${orderPayments.paymentMethod} <> ${GIFT_CARD_PAYMENT_METHOD}
        AND ${inArray(orderPayments.status, [...PAYMENT_HOLDING_STATUSES])} AND NOT ${setAsideRowSql()} THEN 1 ELSE 0 END`);
    const heldTenderMinor = sql<number>`(SELECT coalesce(sum(${q(orderPayments.amountMinor)}), 0)
        FROM ${orderPayments} INNER JOIN ${giftCardTransactions}
          ON ${q(giftCardTransactions.id)} = ${q(orderPayments.providerRef)} AND ${q(giftCardTransactions.kind)} = 'redeem'
        WHERE ${q(orderPayments.orderId)} = ${OUTER}
          AND ${q(orderPayments.paymentMethod)} = ${GIFT_CARD_PAYMENT_METHOD}
          AND ${q(orderPayments.status)} = ${PaymentRecordStatus.SUCCEEDED}
          AND -${q(giftCardTransactions.amountMinor)} = coalesce(${q(orderPayments.settlementAmountMinor)}, ${q(orderPayments.amountMinor)}))`;
    return {
        id: orders.id,
        status: orders.status,
        paymentStatus: orders.paymentStatus,
        paymentMethod: orders.paymentMethod,
        fulfillmentStatus: orders.fulfillmentStatus,
        paidAmountMinor: orders.paidAmountMinor,
        totalAmountMinor: orders.totalAmountMinor,
        balanceDueMinor: orders.balanceDueMinor,
        disputedMinor: orders.disputedMinor,
        paymentTermsDays: orders.paymentTermsDays,
        requiresShipping: orders.requiresShipping,
        pickupReadyAt: orders.pickupReadyAt,
        shippingMethodKind: orders.shippingMethodKind,
        shipmentClaimId: orders.shipmentClaimId,
        shipmentClaimExpiresAt: orders.shipmentClaimExpiresAt,
        shipmentClaimShipmentStatus: shipmentClaimShipmentStatusSql().as("action_shipment_claim_shipment_status"),
        onHold: sql<number>`NOT (${noOpenOrderHoldCondition(OUTER)})`.mapWith(Number).as("action_on_hold"),
        openRequest: sql<string | null>`(SELECT ${orderSupportRequests.type} FROM ${orderSupportRequests}
            WHERE ${openRequestCondition(OUTER)} LIMIT 1)`.as("action_open_request"),
        parcelUnsettled: sql<number>`${unsettledParcelCondition(OUTER)}`.mapWith(Number).as("action_parcel_unsettled"),
        codStatus: sql<string | null>`(SELECT ${codTracking.codStatus} FROM ${codTracking} WHERE ${codTracking.orderId} = ${OUTER})`.as("action_cod_status"),
        shipLeft: units("ship", "left").as("action_ship_left"),
        pickupLeft: units("pickup", "left").as("action_pickup_left"),
        serviceLeft: units("service", "left").as("action_service_left"),
        shipSent: units("ship", "handedOver").as("action_ship_sent"),
        handedOver: units(null, "handedOver").as("action_handed_over"),
        out: units(null, "out").as("action_units_out"),
        goodsRefunded: sql<number>`CASE WHEN ${orders.paymentStatus} = ${PaymentStatus.PARTIALLY_REFUNDED} AND NOT EXISTS (SELECT 1 FROM ${orderItems}
            WHERE ${orderItems.orderId} = ${OUTER} AND ${orderItems.quantity} > ${refundedUnitsSql()}) THEN 1 ELSE 0 END`.mapWith(Number).as("action_goods_refunded"),
        restUncounted: sql<number>`EXISTS (SELECT 1 FROM ${deliveryShipments} WHERE ${deliveryShipments.orderId} = ${OUTER}
            AND ${deliveryShipments.status} = ${ShipmentStatus.PARTIAL_DELIVERED} AND ${deliveryShipments.returningAt} IS NOT NULL)`.mapWith(Number).as("action_rest_uncounted"),
        autoLines: sql<number>`EXISTS (SELECT 1 FROM ${orderItems} WHERE ${orderItems.orderId} = ${OUTER}
            AND ${orderItems.fulfillmentType} IN ('digital', 'gift_card'))`.mapWith(Number).as("action_auto_lines"),
        latestShipmentStatus: sql<string | null>`(SELECT ${deliveryShipments.status} FROM ${deliveryShipments}
            WHERE ${deliveryShipments.orderId} = ${OUTER} ORDER BY ${waitsForStaffFirst}, ${deliveryShipments.createdAt} DESC, ${deliveryShipments.id} DESC LIMIT 1)`.as("action_latest_shipment_status"),
        latestShipmentRawStatus: sql<string | null>`(SELECT ${deliveryShipments.rawStatus} FROM ${deliveryShipments}
            WHERE ${deliveryShipments.orderId} = ${OUTER} ORDER BY ${waitsForStaffFirst}, ${deliveryShipments.createdAt} DESC, ${deliveryShipments.id} DESC LIMIT 1)`.as("action_latest_shipment_raw_status"),
        refundLocksOrder: sql<number>`NOT (${noRefundLocksOrderForColumnCondition(OUTER)})`.mapWith(Number).as("action_refund_locks_order"),
        refundInFlight: sql<number>`NOT (${noActiveRefundAttemptForOrderColumnCondition(OUTER)})`.mapWith(Number).as("action_refund_in_flight"),
        paymentSessionActive: sql<number>`${activePaymentSessionAttemptExistsCondition(OUTER)}`.mapWith(Number).as("action_payment_session_active"),
        paymentRecordsSettled: sql<number>`CASE WHEN ${cancellationPaymentRecordsSafeCondition(OUTER)} THEN 1 ELSE 0 END`.mapWith(Number).as("action_payment_records_settled"),
        giftCardOnly: sql<number>`CASE WHEN ${orders.paidAmountMinor} > 0
            AND ${orders.paymentStatus} IN (${PaymentStatus.PAID}, ${PaymentStatus.PARTIAL})
            AND ${giftCardMinor} = ${orders.paidAmountMinor} AND ${otherMoneyRows} = 0
            AND ${heldTenderMinor} = ${orders.paidAmountMinor} THEN 1 ELSE 0 END`.mapWith(Number).as("action_gift_card_only"),
        setAsideMinor: setAsideHeldSql(OUTER).as("action_set_aside"),
        paymentPlanStatus: sql<string | null>`${orderPaymentPlanStatusSql(OUTER)}`.as("action_payment_plan_status"),
    };
}

const ACTION_FACT_KEYS = Object.keys(orderActionFactsSelection());

/** The row without the facts the read did not also select for itself (`own`, its own selection). */
export function withoutActionFacts<T extends object>(row: T, own: object): T {
    const rest = { ...row } as Record<string, unknown>;
    for (const key of ACTION_FACT_KEYS) if (!(key in own)) delete rest[key];
    return rest as T;
}

/** One order's selected facts (`orderActionFactsSelection`). */
export interface OrderActionFactsRow {
    id: string;
    status: string;
    paymentStatus: string;
    paymentMethod: string | null;
    fulfillmentStatus: string;
    paidAmountMinor: number;
    totalAmountMinor: number;
    balanceDueMinor: number;
    disputedMinor: number;
    paymentTermsDays: number | null;
    requiresShipping: boolean;
    pickupReadyAt: unknown;
    shippingMethodKind: string | null;
    shipmentClaimId: string | null;
    shipmentClaimExpiresAt: unknown;
    shipmentClaimShipmentStatus: string | null;
    onHold: number;
    openRequest: string | null;
    parcelUnsettled: number;
    codStatus: string | null;
    shipLeft: number;
    pickupLeft: number;
    serviceLeft: number;
    shipSent: number;
    handedOver: number;
    out: number;
    goodsRefunded: number;
    restUncounted: number;
    /** Some line is sent once paid (a download, a gift card). */
    autoLines: number;
    latestShipmentStatus: string | null;
    latestShipmentRawStatus: string | null;
    refundLocksOrder: number;
    refundInFlight: number;
    paymentSessionActive: number;
    paymentRecordsSettled: number;
    giftCardOnly: number;
    setAsideMinor: number;
    paymentPlanStatus: string | null;
}

/** The actions an order's selected facts decide. */
export function orderActionsFromFacts(facts: OrderActionFactsRow, nowSeconds = Math.floor(Date.now() / 1000)): OrderAdminActions {
    const latestShipment = facts.latestShipmentStatus === null
        ? null
        : { status: facts.latestShipmentStatus, rawStatus: facts.latestShipmentRawStatus } as Parameters<typeof buildShipmentRecoverySummary>[1];
    const shipmentRecovery = buildShipmentRecoverySummary({
        id: facts.id,
        status: facts.status,
        paymentStatus: facts.paymentStatus,
        paymentMethod: facts.paymentMethod,
        shipmentClaimId: facts.shipmentClaimId,
        shipmentClaimExpiresAt: facts.shipmentClaimExpiresAt as never,
    }, latestShipment, nowSeconds);
    return presentOrderActions({
        status: facts.status,
        onHold: facts.onHold,
        openRequestType: facts.openRequest,
        codStatus: facts.codStatus,
        requiresShipping: facts.requiresShipping,
        pickupReadyAt: facts.pickupReadyAt,
        shippingMethodKind: facts.shippingMethodKind,
        disputedMinor: facts.disputedMinor,
        paymentStatus: facts.paymentStatus,
        paymentMethod: facts.paymentMethod,
        fulfillmentStatus: facts.fulfillmentStatus,
        paidAmountMinor: facts.paidAmountMinor,
        totalAmountMinor: facts.totalAmountMinor,
        balanceDueMinor: facts.balanceDueMinor,
        paymentTermsDays: facts.paymentTermsDays,
    }, {
        units: summarizeHandOverUnits([
            { fulfillmentType: "ship", left: facts.shipLeft, handedOver: facts.shipSent },
            { fulfillmentType: "pickup", left: facts.pickupLeft, handedOver: 0 },
            { fulfillmentType: "service", left: facts.serviceLeft, handedOver: facts.handedOver - facts.shipSent },
            ...(facts.autoLines ? [{ fulfillmentType: "digital", left: 0, handedOver: 0 }] : []),
        ]),
        unitsOut: facts.out,
        goodsRefunded: Boolean(facts.goodsRefunded),
        restUncounted: Boolean(facts.restUncounted),
        parcelUnsettled: Boolean(facts.parcelUnsettled),
        latestShipment: latestShipment && { status: latestShipment.status },
        refundLocksOrder: Boolean(facts.refundLocksOrder),
        refundInFlight: Boolean(facts.refundInFlight),
        shipmentRecovery: { activeLock: shipmentRecovery.activeLock },
        paymentRecovery: { activeProcessing: Boolean(facts.paymentSessionActive) },
        money: {
            paymentRecordsSettled: Boolean(facts.paymentRecordsSettled),
            giftCardOnly: Boolean(facts.giftCardOnly),
            setAsideMinor: Number(facts.setAsideMinor) || 0,
            paymentPlanStatus: facts.paymentPlanStatus,
        },
    });
}
