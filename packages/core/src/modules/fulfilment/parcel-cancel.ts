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
// (`takeBackHandOver`): whichever comes second finds the hand-over voided and
// nothing left to do. So does a parcel staff have again and will send again
// (`sendParcelAgain`): its units never stop being the order's.
import { buildBatchGuard, isBatchGuardError, safeBatch, type Database } from "@scalius/database/client";
import { deliveryShipments, orderFulfillmentLines, orderFulfillments, orderItems, orders, OrderStatus, PaymentStatus, ShipmentStatus } from "@scalius/database/schema";
import { and, eq, isNull, sql } from "drizzle-orm";
import type { BatchItem } from "drizzle-orm/batch";
import { CANCELLABLE_SHIPMENT_STATUSES, isSettledShipment } from "@scalius/shared/shipment-state";
import { isOrderOver } from "@scalius/shared/order-due";
import { AppError, ConflictError, NotFoundError, ValidationError } from "@scalius/core/errors";
import { askCourierToCancel, holdUnfollowed, shipmentMove, updateOrderStatusFromShipment, type CourierProvidersSource } from "../delivery";
import { isOrderInventoryConflictError, prepareTakenBackStock } from "../inventory";
import {
    assertNoActivePaymentSessionAttempt,
    assertNoActiveShipmentClaim,
    assertNoRefundLocksOrder,
    handOverReturnedSql,
    noActivePaymentSessionAttemptForOrderIdCondition,
    noActiveShipmentClaimCondition,
    noRefundLocksOrderForIdCondition,
    orderEndByUnits,
    orderFulfilmentStatusSql,
    shipmentClaimShipmentStatusSql,
    unitsKeptBackSql,
} from "../order-kernel";
import { buildOrderEventInsert, endParcelsWithNothingOut, newOrderEventId, recordOrderEvent } from "../orders";
import { syncCourierFulfilmentFromShipment } from "./ledger";
import { askWhereUnitsAre, PARCEL_ENDED, unitsOnceBack } from "./parcel-units";

type Statement = BatchItem<"sqlite">;
const PARCEL_CANCEL_GUARD = "order_parcel_cancel_conflict";
const ATTEMPTS = 3;
export const NOTHING_TO_SEND_AGAIN = 'Nothing of this parcel is left to send to this customer. Press "It is here" instead.';
/** The order states a parcel's units come back into: past them, or once one came back on a return, its units are a return's. */
const TAKES_UNITS_BACK: ReadonlySet<string> = new Set([OrderStatus.CONFIRMED, OrderStatus.SHIPPED]);
/** Nobody has the parcel yet. Its state alone does not say so: a courier says "pending" after a pick-up too. */
const canStillBeCancelled = (parcel: { status: string; pickedUpAt: number | null }): boolean =>
    parcel.pickedUpAt === null && (CANCELLABLE_SHIPMENT_STATUSES as readonly string[]).includes(parcel.status);

/** The parcel left the store's hands, or may have, and nobody said yet where it ended. */
export const isParcelOut = (status: string): boolean => status !== ShipmentStatus.CREATING && status !== ShipmentStatus.RECONCILE_REQUIRED
    && (status === ShipmentStatus.FAILED || !isSettledShipment(status));

/** What staff end the parcel with, in the same write: the courier's yes to their cancel, or their word that they have it and send it again. */
type HandOverPress =
    | { to: typeof ShipmentStatus.CANCELLED; rawStatus: string; courierName: string; actorId: string | null }
    | { to: typeof ShipmentStatus.RETURNED; actorId: string | null };

export interface TakenBack {
    /** The parcel's state now: another than the press asked for when it moved meanwhile, and nothing was written. */
    shipmentStatus: string;
    statusChange: { orderId: string; previousStatus: string; newStatus: string; version: number } | null;
    availabilityTransitionVariantIds: string[];
    /** A hand-over was taken back by this very write. */
    unitsBack: boolean;
}

/**
 * Takes back the units of a parcel that ended before the buyer had it, once,
 * for the same order. With `press` the parcel is still open and ends in the
 * same write, while it can (a rider assigned since staff pressed changes
 * nothing about the courier's yes); without it the courier's own "cancelled"
 * already moved it.
 *
 * The order goes back to confirmed, waiting to be sent again. With nothing
 * left to send (the rest was refunded) it ends where the units of its other
 * parcels are (`orderEndByUnits`). One of which nothing ever left and all the
 * money is back is cancelled, whether the refund named its items or not, as that refund cancels it when it comes second.
 */
export async function takeBackHandOver(
    db: Database,
    shipmentId: string,
    press?: HandOverPress,
): Promise<TakenBack> {
    for (let attempt = 1; ; attempt += 1) {
        const parcel = await db.select({ orderId: deliveryShipments.orderId, status: deliveryShipments.status, pickedUpAt: deliveryShipments.pickedUpAt, returningAt: deliveryShipments.returningAt })
            .from(deliveryShipments).where(eq(deliveryShipments.id, shipmentId)).get();
        if (!parcel) throw new NotFoundError("Shipment not found");
        const { orderId } = parcel;
        const nothing: TakenBack = { shipmentStatus: parcel.status, statusChange: null, availabilityTransitionVariantIds: [], unitsBack: false };
        // The courier's own word may have cancelled it first: what that left undone is done here.
        const ends = press && parcel.status !== press.to ? press : null;
        const from = parcel.status;
        if (ends ? !(ends.to === ShipmentStatus.CANCELLED ? canStillBeCancelled(parcel) : isParcelOut(from) || from === ShipmentStatus.CANCELLED)
            : from !== (press ? press.to : ShipmentStatus.CANCELLED) || (!press && parcel.returningAt !== null)) return nothing;

        const order = await db.select({
            status: orders.status,
            version: orders.version,
            paymentStatus: orders.paymentStatus,
            shipmentClaimId: orders.shipmentClaimId,
            shipmentClaimExpiresAt: orders.shipmentClaimExpiresAt,
            shipmentClaimShipmentStatus: shipmentClaimShipmentStatusSql(),
        }).from(orders).where(eq(orders.id, orderId)).get();
        if (!order) throw new NotFoundError("Order not found");
        const handOver = TAKES_UNITS_BACK.has(order.status) ? await readHandOver(db, orderId, shipmentId) : null;
        if (!handOver && (!ends || PARCEL_ENDED.has(from))) return nothing;
        if (press?.to === ShipmentStatus.RETURNED && (!handOver?.leftToSend || isOrderOver(order))) throw new ConflictError(NOTHING_TO_SEND_AGAIN);
        assertNoActiveShipmentClaim(order);
        await assertNoRefundLocksOrder(db, orderId);
        await assertNoActivePaymentSessionAttempt(db, orderId);

        // Nothing of it left and its money is back: over. More to send, or nothing ever left: it waits. Else its other units say where it ends.
        const nextStatus = !handOver ? order.status
            : !handOver.gaveMore && order.paymentStatus === PaymentStatus.REFUNDED ? OrderStatus.CANCELLED
            : handOver.leftToSend > 0 || !handOver.sentMore ? OrderStatus.CONFIRMED
                : orderEndByUnits(order.status, await unitsOnceBack(db, orderId, handOver.lines)) as typeof OrderStatus.RETURNED;
        const stands = and(eq(deliveryShipments.id, shipmentId), eq(deliveryShipments.status, from), ...(ends?.to === ShipmentStatus.CANCELLED ? [isNull(deliveryShipments.pickedUpAt)] : []));
        const unchanged = and(
            eq(orders.id, orderId),
            eq(orders.version, order.version),
            noActiveShipmentClaimCondition(),
            noRefundLocksOrderForIdCondition(orderId),
            noActivePaymentSessionAttemptForOrderIdCondition(orderId),
        )!;
        const stock = handOver
            ? await prepareTakenBackStock(db, orderId, handOver.lines, handOver.locationId, nextStatus === OrderStatus.CONFIRMED || nextStatus === OrderStatus.CANCELLED ? nextStatus : OrderStatus.SHIPPED)
            : null;
        const statements: Statement[] = [
            buildBatchGuard(db, sql`EXISTS (SELECT 1 FROM ${orders} WHERE ${unchanged})
                AND EXISTS (SELECT 1 FROM ${deliveryShipments} WHERE ${stands})
                AND ${handOver ? sql`EXISTS (SELECT 1 FROM ${orderFulfillments} WHERE ${orderFulfillments.id} = ${handOver.id} AND ${orderFulfillments.status} = 'active')` : sql`1 = 1`}`,
            PARCEL_CANCEL_GUARD),
            ...(press?.to === ShipmentStatus.RETURNED ? [
                // One that was cancelled stays so.
                shipmentMove(db, from === ShipmentStatus.CANCELLED ? from : ShipmentStatus.RETURNED, "courier", stands, { returningAt: null, pickedUpAt: null }) as Statement,
                buildOrderEventInsert(db, {
                    id: newOrderEventId(), orderId, kind: "parcel_returned", actorId: press.actorId,
                    data: { shipmentId, quantity: handOver!.lines.reduce((sum, line) => sum + line.quantity, 0) },
                }, sql`1 = 1`) as Statement,
            ] : ends?.to === ShipmentStatus.CANCELLED ? [
                shipmentMove(db, ShipmentStatus.CANCELLED, "courier", stands, { rawStatus: ends.rawStatus, lastChecked: new Date() }) as Statement,
                buildOrderEventInsert(db, {
                    id: newOrderEventId(),
                    orderId,
                    kind: "courier_report",
                    actorId: ends.actorId,
                    data: { shipmentId, courierName: ends.courierName, outcome: "cancel_cancelled", previousStatus: from, reportedStatus: ShipmentStatus.CANCELLED, rawStatus: ends.rawStatus },
                }, sql`1 = 1`) as Statement,
            ] : []),
            ...(handOver ? [
                db.update(orderFulfillments).set({ status: "voided", voidedAt: sql`unixepoch()` }).where(eq(orderFulfillments.id, handOver.id)) as Statement,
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
            shipmentStatus: press?.to ?? ShipmentStatus.CANCELLED,
            statusChange: nextStatus === order.status ? null : { orderId, previousStatus: order.status, newStatus: nextStatus, version: order.version + 1 },
            availabilityTransitionVariantIds: stock?.availabilityTransitionVariantIds ?? [],
            unitsBack: handOver !== null,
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
        .where(and(eq(orderFulfillments.shipmentId, shipmentId), eq(orderFulfillments.status, "active"), sql`NOT ${handOverReturnedSql(orderFulfillments.id, orderFulfillments.shipmentId)}`))
        .all();
    const [first] = lines;
    if (!first) return null;
    const back = new Map(lines.map((line) => [line.orderItemId, line.quantity]));
    const items = await db.select({
        id: orderItems.id,
        ships: sql<number>`${orderItems.fulfillmentType} = 'ship'`.mapWith(Boolean),
        quantity: orderItems.quantity,
        handedOver: orderItems.fulfilledQuantity,
        keptBack: unitsKeptBackSql(),
    }).from(orderItems).where(eq(orderItems.orderId, orderId)).all();
    const ship = items.filter((item) => item.ships);
    const more = (item: typeof items[number]) => item.handedOver > (back.get(item.id) ?? 0);
    return {
        id: first.fulfillmentId,
        locationId: first.locationId,
        lines,
        /** Units left in another parcel too, back since or not. */
        sentMore: ship.some(more),
        /** Anything else left the store: another parcel, a pickup, a service, a download. */
        gaveMore: items.some(more),
        leftToSend: ship.reduce((sum, item) => sum + Math.max(0, item.quantity - item.handedOver + (back.get(item.id) ?? 0) - item.keptBack), 0),
    };
}

/**
 * The order and its stock follow a parcel's new state, whoever reported it.
 * The ledger goes first (the delivered gate reads it); a cancelled parcel is
 * one write of its own, and one the store has again is staff's
 * (`takeParcelBack`).
 */
export async function followParcel(db: Database, shipmentId: string, status: string) {
    // Staff have it: the press moved everything.
    if (status === ShipmentStatus.RETURNED) return null;
    try {
        if (status === ShipmentStatus.CANCELLED) {
            const taken = await takeBackHandOver(db, shipmentId);
            if (!taken.unitsBack) await askWhereUnitsAre(db, shipmentId);
            return taken;
        }
        await syncCourierFulfilmentFromShipment(db, shipmentId, status);
        const followed = await updateOrderStatusFromShipment(db, shipmentId, status);
        // A late word that it comes back, of a parcel whose units all came in on a return: nobody is asked about it.
        if (status === ShipmentStatus.RETURNING || status === ShipmentStatus.PARTIAL_DELIVERED) {
            const parcel = await db.select({ orderId: deliveryShipments.orderId }).from(deliveryShipments).where(eq(deliveryShipments.id, shipmentId)).get();
            if (parcel) await safeBatch(db, endParcelsWithNothingOut(db, parcel.orderId) as never);
        }
        return followed;
    } catch (error) {
        // Its word is true whatever our side of it says (units the shelf no longer has, a refund in flight): that is ours to put right.
        if (!(error instanceof AppError)) throw error;
        await holdUnfollowed(db, shipmentId, status, error);
        return null;
    }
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
        pickedUpAt: deliveryShipments.pickedUpAt,
        externalId: deliveryShipments.externalId,
        providerId: deliveryShipments.providerId,
        orderStatus: orders.status,
    }).from(deliveryShipments).innerJoin(orders, eq(orders.id, deliveryShipments.orderId)).where(eq(deliveryShipments.id, shipmentId)).get();
    if (!shipment) throw new NotFoundError("Shipment not found");
    if (shipment.orderId !== orderId) throw new ValidationError("Shipment does not belong to this order");
    if (!shipment.providerId || !shipment.externalId) throw new ValidationError("Only a parcel booked with a courier can be cancelled with it.");
    if (!canStillBeCancelled(shipment) || !TAKES_UNITS_BACK.has(shipment.orderStatus)) {
        throw new ConflictError("This booking can't be cancelled any more. Reload to see where the parcel is.");
    }
    // What would refuse the answer is refused before the courier is asked.
    await assertNoRefundLocksOrder(db, orderId);
    await assertNoActivePaymentSessionAttempt(db, orderId);

    const answer = await askCourierToCancel(db, { id: shipmentId, providerId: shipment.providerId, externalId: shipment.externalId }, input.encryptionKey, input.couriers);
    const taken = answer.outcome === "cancelled"
        ? await takeBackHandOver(db, shipmentId, { to: ShipmentStatus.CANCELLED, rawStatus: answer.message ?? "Cancelled", courierName: answer.courierName, actorId: input.actorId })
        : { shipmentStatus: shipment.status, statusChange: null, availabilityTransitionVariantIds: [], unitsBack: false };
    if (answer.outcome === "cancelled" && !taken.unitsBack) await askWhereUnitsAre(db, shipmentId);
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
