// A parcel its courier cancels, on staff's request or by its own word.
//
// Units with a courier are out of the store: nothing here puts one back on
// sale before the courier said that it will not carry it. So staff's cancel
// asks the courier first, and only its "cancelled" is written, in one batch:
// the parcel, its hand-over voided, the order and the stock. That write holds
// only while nobody has picked the parcel up; a push that came meanwhile and
// says so wins, and staff read that instead.
//
// The courier's own "cancelled" (a push, a refresh) takes the same way back
// (`takeBackCancelledParcel`): whichever comes second finds the hand-over
// voided and nothing left to do.
import { buildBatchGuard, isBatchGuardError, safeBatch, type Database } from "@scalius/database/client";
import { deliveryShipments, orderFulfillmentLines, orderFulfillments, orderItems, orders, OrderStatus, ShipmentStatus } from "@scalius/database/schema";
import { and, eq, ne, sql } from "drizzle-orm";
import type { BatchItem } from "drizzle-orm/batch";
import { CANCELLABLE_SHIPMENT_STATUSES } from "@scalius/shared/shipment-state";
import { ConflictError, NotFoundError, ValidationError } from "@scalius/core/errors";
import { askCourierToCancel, shipmentMove, updateOrderStatusFromShipment, type CourierProvidersSource } from "../delivery";
import { isOrderInventoryConflictError, prepareTakenBackStock } from "../inventory";
import {
    assertNoActivePaymentSessionAttempt,
    assertNoActiveShipmentClaim,
    assertNoRefundLocksOrder,
    handOverReturnedSql,
    keepRefundedUnitsBackStatement,
    noActivePaymentSessionAttemptForOrderIdCondition,
    noActiveShipmentClaimCondition,
    noRefundLocksOrderForIdCondition,
    orderFulfilmentStatusSql,
    shipmentClaimShipmentStatusSql,
    unitsLeft,
    unitsNeverSentSql,
    unitsRefundedAfterSql,
} from "../order-kernel";
import { buildOrderEventInsert, newOrderEventId, recordOrderEvent } from "../orders";
import { syncCourierFulfilmentFromShipment } from "./ledger";

type Statement = BatchItem<"sqlite">;
const PARCEL_CANCEL_GUARD = "order_parcel_cancel_conflict";
const ATTEMPTS = 3;
/** The order states a parcel's units come back into: past them, or once one came back on a return, its units are a return's. */
const TAKES_UNITS_BACK: ReadonlySet<string> = new Set([OrderStatus.CONFIRMED, OrderStatus.SHIPPED]);
const canStillBeCancelled = (status: string): boolean => (CANCELLABLE_SHIPMENT_STATUSES as readonly string[]).includes(status);

export interface TakenBack {
    /** The parcel's state now: another than cancelled when it was picked up meanwhile, and nothing was written. */
    shipmentStatus: string;
    statusChange: { orderId: string; previousStatus: string; newStatus: string; version: number } | null;
    availabilityTransitionVariantIds: string[];
}

/**
 * Takes back the units of a parcel its courier cancelled, once. With `press`
 * the parcel is still open and is cancelled in the same write, while it can
 * be (a rider assigned since staff pressed changes nothing about the courier's
 * yes); without it the courier's report already moved it.
 *
 * The order goes back to confirmed, waiting to be sent again; it stays sent
 * when another parcel is out and nothing is left to send (the rest was
 * refunded).
 */
export async function takeBackCancelledParcel(
    db: Database,
    shipmentId: string,
    press?: { rawStatus: string; courierName: string; actorId: string | null },
): Promise<TakenBack> {
    for (let attempt = 1; ; attempt += 1) {
        const parcel = await db.select({ orderId: deliveryShipments.orderId, status: deliveryShipments.status })
            .from(deliveryShipments).where(eq(deliveryShipments.id, shipmentId)).get();
        if (!parcel) throw new NotFoundError("Shipment not found");
        const { orderId } = parcel;
        const nothing: TakenBack = { shipmentStatus: parcel.status, statusChange: null, availabilityTransitionVariantIds: [] };
        // The courier's own word may have cancelled it first: what that left undone is done here.
        const cancels = press && parcel.status !== ShipmentStatus.CANCELLED ? press : null;
        const from = parcel.status;
        if (cancels ? !canStillBeCancelled(from) : from !== ShipmentStatus.CANCELLED) return nothing;

        const order = await db.select({
            status: orders.status,
            version: orders.version,
            shipmentClaimId: orders.shipmentClaimId,
            shipmentClaimExpiresAt: orders.shipmentClaimExpiresAt,
            shipmentClaimShipmentStatus: shipmentClaimShipmentStatusSql(),
        }).from(orders).where(eq(orders.id, orderId)).get();
        if (!order) throw new NotFoundError("Order not found");
        const handOver = TAKES_UNITS_BACK.has(order.status) ? await readHandOver(db, orderId, shipmentId) : null;
        if (!handOver && !cancels) return nothing;
        assertNoActiveShipmentClaim(order);
        await assertNoRefundLocksOrder(db, orderId);
        await assertNoActivePaymentSessionAttempt(db, orderId);

        const staysSent = handOver !== null && handOver.othersOut && handOver.leftToSend === 0;
        const nextStatus = handOver && order.status === OrderStatus.SHIPPED && !staysSent ? OrderStatus.CONFIRMED : order.status;
        const stands = and(eq(deliveryShipments.id, shipmentId), eq(deliveryShipments.status, from));
        const unchanged = and(
            eq(orders.id, orderId),
            eq(orders.version, order.version),
            noActiveShipmentClaimCondition(),
            noRefundLocksOrderForIdCondition(orderId),
            noActivePaymentSessionAttemptForOrderIdCondition(orderId),
        )!;
        const stock = handOver
            ? await prepareTakenBackStock(db, orderId, handOver.lines, handOver.locationId, nextStatus)
            : null;
        const statements: Statement[] = [
            buildBatchGuard(db, sql`EXISTS (SELECT 1 FROM ${orders} WHERE ${unchanged})
                AND EXISTS (SELECT 1 FROM ${deliveryShipments} WHERE ${stands})
                AND ${handOver ? sql`EXISTS (SELECT 1 FROM ${orderFulfillments} WHERE ${orderFulfillments.id} = ${handOver.id} AND ${orderFulfillments.status} = 'active')` : sql`1 = 1`}`,
            PARCEL_CANCEL_GUARD),
            ...(cancels ? [
                shipmentMove(db, ShipmentStatus.CANCELLED, "courier", stands, { rawStatus: cancels.rawStatus, lastChecked: new Date() }) as Statement,
                buildOrderEventInsert(db, {
                    id: newOrderEventId(),
                    orderId,
                    kind: "courier_report",
                    actorId: cancels.actorId,
                    data: { shipmentId, courierName: cancels.courierName, outcome: "cancel_cancelled", previousStatus: from, reportedStatus: ShipmentStatus.CANCELLED, rawStatus: cancels.rawStatus },
                }, sql`1 = 1`) as Statement,
            ] : []),
            ...(handOver ? [
                db.update(orderFulfillments).set({ status: "voided", voidedAt: sql`unixepoch()` }).where(eq(orderFulfillments.id, handOver.id)) as Statement,
                keepRefundedUnitsBackStatement(db, orderId) as Statement,
                db.update(orders).set({
                    status: nextStatus,
                    fulfillmentStatus: orderFulfilmentStatusSql(orderId),
                    version: order.version + 1,
                    updatedAt: sql`unixepoch()`,
                }).where(unchanged) as Statement,
            ] : []),
            ...(stock?.statements ?? []),
        ];
        try {
            await safeBatch(db, statements as never);
        } catch (error) {
            const refusal = stock?.translateError(error);
            if (refusal) throw refusal;
            // The order, the parcel or the stock moved since the read: read them again.
            if (!isBatchGuardError(error, PARCEL_CANCEL_GUARD) && !isOrderInventoryConflictError(error)) throw error;
            if (attempt >= ATTEMPTS) throw new ConflictError("This order kept changing. Reload to see the latest, then try again.");
            continue;
        }
        await stock?.afterCommit();
        return {
            shipmentStatus: ShipmentStatus.CANCELLED,
            statusChange: nextStatus === order.status ? null : { orderId, previousStatus: order.status, newStatus: nextStatus, version: order.version + 1 },
            availabilityTransitionVariantIds: stock?.availabilityTransitionVariantIds ?? [],
        };
    }
}

/** The parcel's active hand-over, and what its order looks like once those units are back. */
async function readHandOver(db: Database, orderId: string, shipmentId: string) {
    const lines = await db.select({
        fulfillmentId: orderFulfillments.id,
        locationId: orderFulfillments.locationId,
        orderItemId: orderFulfillmentLines.orderItemId,
        quantity: orderFulfillmentLines.quantity,
    }).from(orderFulfillments)
        .innerJoin(orderFulfillmentLines, eq(orderFulfillmentLines.fulfillmentId, orderFulfillments.id))
        .where(and(eq(orderFulfillments.shipmentId, shipmentId), eq(orderFulfillments.status, "active"), sql`NOT ${handOverReturnedSql(orderFulfillments.id)}`))
        .all();
    const [first] = lines;
    if (!first) return null;
    const back = new Map(lines.map((line) => [line.orderItemId, line.quantity]));
    const [items, others] = await Promise.all([
        db.select({
            id: orderItems.id,
            quantity: orderItems.quantity,
            handedOver: orderItems.fulfilledQuantity,
            neverSent: unitsNeverSentSql(),
            refundedAfter: unitsRefundedAfterSql(),
        }).from(orderItems).where(and(eq(orderItems.orderId, orderId), eq(orderItems.fulfillmentType, "ship"))).all(),
        db.select({ id: orderFulfillments.id }).from(orderFulfillments).where(and(
            eq(orderFulfillments.orderId, orderId),
            eq(orderFulfillments.kind, "ship"),
            eq(orderFulfillments.status, "active"),
            ne(orderFulfillments.id, first.fulfillmentId),
        )).limit(1).all(),
    ]);
    return {
        id: first.fulfillmentId,
        locationId: first.locationId,
        lines,
        othersOut: others.length > 0,
        leftToSend: items.reduce((sum, item) => sum + unitsLeft({ ...item, handedOver: item.handedOver - (back.get(item.id) ?? 0) }), 0),
    };
}

/**
 * The order and its stock follow a parcel's new state, whoever reported it.
 * The ledger goes first for units the courier holds (the delivered gate reads
 * them), after the order for units that came back; a cancelled parcel is one
 * write of its own.
 */
export async function followParcel(db: Database, shipmentId: string, status: string) {
    if (status === ShipmentStatus.CANCELLED) return takeBackCancelledParcel(db, shipmentId);
    await syncCourierFulfilmentFromShipment(db, shipmentId, status);
    const synced = await updateOrderStatusFromShipment(db, shipmentId, status);
    await syncCourierFulfilmentFromShipment(db, shipmentId, status);
    return synced;
}

/** What became of staff's request. Only `cancelled` changed anything. */
export type ParcelCancelOutcome =
    | "cancelled"
    /** The courier goes on with the parcel, and collects its cash. */
    | "refused"
    /** The courier decides later, and says so by a push or a refresh. */
    | "requested"
    /** Nobody knows whether the courier heard it. */
    | "no_answer"
    /** The courier reported another state while it was asked: `shipmentStatus` says which. */
    | "moved";

/** Asks the courier to cancel a booked parcel, and takes its units back when it says yes. */
export async function cancelCourierParcel(
    db: Database,
    input: { orderId: string; shipmentId: string; actorId: string | null; encryptionKey?: string; couriers?: CourierProvidersSource },
): Promise<TakenBack & { outcome: ParcelCancelOutcome; courierName: string; message: string | null }> {
    const { orderId, shipmentId } = input;
    const shipment = await db.select({
        orderId: deliveryShipments.orderId,
        status: deliveryShipments.status,
        externalId: deliveryShipments.externalId,
        providerId: deliveryShipments.providerId,
        orderStatus: orders.status,
    }).from(deliveryShipments).innerJoin(orders, eq(orders.id, deliveryShipments.orderId)).where(eq(deliveryShipments.id, shipmentId)).get();
    if (!shipment) throw new NotFoundError("Shipment not found");
    if (shipment.orderId !== orderId) throw new ValidationError("Shipment does not belong to this order");
    if (!shipment.providerId || !shipment.externalId) throw new ValidationError("Only a parcel booked with a courier can be cancelled with it.");
    if (!canStillBeCancelled(shipment.status) || !TAKES_UNITS_BACK.has(shipment.orderStatus)) {
        throw new ConflictError("This booking can't be cancelled any more. Reload to see where the parcel is.");
    }
    // What would refuse the answer is refused before the courier is asked.
    await assertNoRefundLocksOrder(db, orderId);
    await assertNoActivePaymentSessionAttempt(db, orderId);

    const answer = await askCourierToCancel(db, { id: shipmentId, providerId: shipment.providerId, externalId: shipment.externalId }, input.encryptionKey, input.couriers);
    const taken = answer.outcome === "cancelled"
        ? await takeBackCancelledParcel(db, shipmentId, { rawStatus: answer.message ?? "Cancelled", courierName: answer.courierName, actorId: input.actorId })
        : { shipmentStatus: shipment.status, statusChange: null, availabilityTransitionVariantIds: [] };
    // The courier's own "cancelled" may have come first: that is the same end.
    const outcome = answer.outcome === "cancelled" && taken.shipmentStatus !== ShipmentStatus.CANCELLED ? "moved" : answer.outcome;
    // A cancel's line commits with it; the others change nothing but what staff know.
    if (outcome !== "cancelled") {
        await recordOrderEvent(db, {
            orderId,
            kind: "courier_report",
            actorId: input.actorId,
            data: { shipmentId, courierName: answer.courierName, outcome: `cancel_${outcome}`, previousStatus: shipment.status, reportedStatus: taken.shipmentStatus, rawStatus: answer.message ?? "" },
        });
    }
    return { ...taken, outcome, courierName: answer.courierName, message: answer.message };
}
