// The actions an order is read with (detail, list row, the status command's
// own check): the facts every read builds the same way, then the shared rule
// (@scalius/shared/order-admin-actions). Browser-safe: no database.
import { isAutoFulfillmentType, type FulfillmentType } from "@scalius/shared/fulfilment";
import { orderDueMinor } from "@scalius/shared/order-due";
import { orderAdminActions, type OrderAdminActions } from "@scalius/shared/order-admin-actions";

/** Units of one kind of line: still to hand over, and handed over so far. */
export interface HandOverUnitRow {
    fulfillmentType: string;
    left: number;
    handedOver: number;
}

/** What is left to hand over and what went, summed from the order's lines by kind. */
export function summarizeHandOverUnits(rows: readonly HandOverUnitRow[]) {
    const left = { ship: 0, pickup: 0, service: 0 };
    let shipUnitsSent = 0;
    let cashFitsLines = true;
    for (const row of rows) {
        const type = row.fulfillmentType as keyof typeof left;
        if (type in left) left[type] += Math.max(0, Number(row.left) || 0);
        if (isAutoFulfillmentType(row.fulfillmentType as FulfillmentType)) cashFitsLines = false;
        if (type === "ship") shipUnitsSent += Math.max(0, Number(row.handedOver) || 0);
    }
    return { unitsLeft: left, shipUnitsSent, cashFitsLines };
}

const CLOSED_SHIPMENT_STATUSES = new Set(["cancelled", "failed", "returned"]);

/** The order row's facts, as the list and detail reads select them (money in minor units). */
export interface OrderActionRow {
    status: string;
    onHold: number | boolean;
    openRequestType: string | null;
    codStatus: string | null;
    requiresShipping: boolean;
    pickupReadyAt: unknown;
    shippingMethodKind: string | null;
    disputedMinor: number;
    paymentStatus: string | null;
    paymentMethod: string | null;
    fulfillmentStatus: string | null;
    paidAmountMinor: number;
    totalAmountMinor: number;
    balanceDueMinor: number;
    paymentTermsDays: number | null;
}

/** What the reads beside the row say: the lines, the latest parcel, work in progress and the money facts. */
export interface OrderActionReads {
    units: ReturnType<typeof summarizeHandOverUnits>;
    /** Units that left and are not back (`unitsOutSql`). */
    unitsOut: number;
    /** Refunds took every item off the order. */
    goodsRefunded?: boolean;
    /** The rest of a partly delivered parcel waits to be counted. */
    restUncounted?: boolean;
    /** A parcel is coming back, was kept in part, or waits for staff. */
    parcelUnsettled?: boolean;
    latestShipment: { status: string } | null;
    /** A refund locks the order (`locksOrder`): its outcome is open or its money is being recorded. */
    refundLocksOrder: boolean;
    /** Any refund in flight, one its provider is completing included. */
    refundInFlight: boolean;
    shipmentRecovery: { activeLock: boolean };
    paymentRecovery: { activeProcessing: boolean };
    money: { paymentRecordsSettled: boolean; giftCardOnly: boolean; setAsideMinor?: number; paymentPlanStatus: string | null };
}

/**
 * What staff may do to the order now, for the list row, the order page and
 * the status command alike (the same facts, so the same answer).
 */
export function presentOrderActions(order: OrderActionRow, reads: OrderActionReads): OrderAdminActions {
    return orderAdminActions({
        status: order.status,
        onHold: Boolean(Number(order.onHold)),
        refundLocksOrder: reads.refundLocksOrder,
        refundInFlight: reads.refundInFlight,
        courierCheck: reads.shipmentRecovery.activeLock,
        paymentInProgress: reads.paymentRecovery.activeProcessing,
        requiresShipping: order.requiresShipping !== false,
        fulfillmentStatus: order.fulfillmentStatus,
        ...reads.units,
        unitsOut: reads.unitsOut,
        goodsRefunded: reads.goodsRefunded,
        restUncounted: reads.restUncounted,
        pickupOrder: order.shippingMethodKind === "pickup",
        pickupReady: order.pickupReadyAt !== null && order.pickupReadyAt !== undefined,
        courierBooked: reads.latestShipment !== null && !CLOSED_SHIPMENT_STATUSES.has(reads.latestShipment.status.toLowerCase()),
        cancellationRequested: order.openRequestType === "cancel_pre_shipment",
        openRequest: order.openRequestType !== null,
        parcelUnsettled: reads.parcelUnsettled,
        codStatus: order.codStatus,
        ...reads.money,
        setAside: reads.money.setAsideMinor,
        paymentStatus: order.paymentStatus,
        paymentMethod: order.paymentMethod,
        paid: order.paidAmountMinor,
        disputed: Number(order.disputedMinor) || 0,
        total: order.totalAmountMinor,
        balanceDue: orderDueMinor(order),
        paymentTermsDays: order.paymentTermsDays,
    });
}
