// A parcel the store has again: the one press that puts its units back.
//
// A courier's word, "returned" included, puts nothing on sale: nobody of the
// store has seen the parcel. Staff press "It is here", for a parcel on its way
// back, one its courier never speaks of again, or one that never left. That is
// one write: a return of what the parcel carried, received whole, its good
// units on the shelf they left, the parcel `returned`, and what follows for
// the order, its cash and what the store owes. Whether the order was paid, in
// cash or before, or cancelled meanwhile makes no difference to the press.
//
// What a parcel still carries is a matter of its units, not of its state: the
// units of its hand-over that no return took back (`readCarried`). One that
// carries nothing is back already, whatever its courier says of it. The
// order's version guards the write: a second press, or one beside a courier's
// word, reads again and finds nothing left. A partly delivered parcel stays
// what it is; its rest is back once `returning_at` is empty, and staff say how
// many units that were, for the courier does not.
import { buildBatchGuard, CONSTRAINT_KINDS, isBatchGuardError, isDatabaseError, type Database } from "@scalius/database/client";
import { codTracking, CodStatus, deliveryShipments, orderEvents, orderFulfillments, orders, OrderStatus, ShipmentStatus, user } from "@scalius/database/schema";
import { and, desc, eq, isNotNull, isNull, sql } from "drizzle-orm";
import type { BatchItem } from "drizzle-orm/batch";
import { ConflictError, NotFoundError, ValidationError } from "@scalius/core/errors";
import { shipmentMove } from "../delivery";
import { isOrderInventoryConflictError, prepareRestock } from "../inventory";
import { buildOrderNotificationOutboxInsert } from "../notifications";
import { assertNoActiveShipmentClaim, noActiveShipmentClaimCondition, orderEndByUnits, shipmentClaimShipmentStatusSql, writeOrderRows } from "../order-kernel";
import { buildOrderEventInsert, endParcelsWithNothingOut, newOrderEventId, receivedParcelReturn } from "../orders";
import { codMoveStatement, heldPaymentIdSql, requestSessionCancelStatement } from "../payments";
import { isParcelOut, NOTHING_TO_SEND_AGAIN, takeBackHandOver } from "./parcel-cancel";
import { PARCEL_ENDED, readCarried, unitsOnceBack, type CarriedLine } from "./parcel-units";

type Statement = BatchItem<"sqlite">;
const PARCEL_BACK_GUARD = "order_parcel_back_conflict";
const ATTEMPTS = 3;

/** Of one order line, the units that came back (all the parcel carried, unless the buyer kept some) and those that can be sold again. */
export interface ParcelBackLine { orderItemId: string; quantity: number; good: number }

/** What staff's numbers were counted for: a parcel that comes back whole (each unit is accounted for), or one the buyer kept a part of. */
export const PARCEL_COUNTED_FOR = ["coming_back", "kept_in_part"] as const;
export type ParcelCountedFor = typeof PARCEL_COUNTED_FOR[number];

export interface ParcelBack {
    /** `already`: somebody pressed before, and nothing was written again. */
    outcome: "taken" | "already";
    /** With `already`: which end won, when and by whom; null when no press ended it (a booking called off in time). */
    ended: ParcelEnd | null;
    orderId: string;
    shipmentId: string;
    /** The return that holds what came back; null when the parcel carried nothing the store still counts as out. */
    returnId: string | null;
    orderStatus: string;
    restockedQuantity: number;
    /** The buyer's message, written with the press when the whole order came back. */
    outboxIds: string[];
    availabilityTransitionVariantIds: string[];
}

/** How a press ended a parcel: its units on sale again, or kept for the same buyer. */
export interface ParcelEnd { as: "returned" | "sent_again"; at: Date; by: string | null }

/** The press that ended the parcel, from the order's timeline. */
export async function howParcelEnded(db: Database, orderId: string, shipmentId: string): Promise<ParcelEnd | null> {
    const field = (path: string) => sql`CASE WHEN json_valid(${orderEvents.data}) THEN json_extract(${orderEvents.data}, ${path}) END`;
    const row = await db.select({ received: sql<number | null>`${field("$.received")}`, at: orderEvents.createdAt, by: user.name }).from(orderEvents)
        .leftJoin(user, eq(user.id, orderEvents.actorId))
        .where(and(eq(orderEvents.orderId, orderId), eq(orderEvents.kind, "parcel_returned"), sql`${field("$.shipmentId")} = ${shipmentId}`))
        .orderBy(desc(orderEvents.createdAt), desc(orderEvents.id)).limit(1).get();
    return row ? { as: row.received === null ? "sent_again" : "returned", at: new Date(Number(row.at) * 1000), by: row.by } : null;
}

/** Whether staff are asked about a parcel: it is out, or units of it are though its state says that it ended (`returning_at`). */
export function canBeBack(parcel: { status: string; returningAt: number | null }): boolean {
    return parcel.returningAt !== null || isParcelOut(parcel.status);
}

/**
 * The other end of the press: staff have the parcel, or it never left, and
 * will send its units again to the same buyer (a wrong address, a buyer who
 * wants it after all). The hand-over is taken back as a cancelled booking's
 * is, so the units stay the order's own, nothing is a return, the money
 * stays as it was, and the buyer hears nothing. Not once the order is
 * delivered, a partly delivered parcel's included: its cash and its message
 * say that the buyer has it.
 */
export async function sendParcelAgain(db: Database, input: { orderId: string; shipmentId: string; actorId: string | null }): Promise<ParcelBack> {
    const { orderId, shipmentId } = input;
    const parcel = await db.select({ orderId: deliveryShipments.orderId, status: deliveryShipments.status, returningAt: deliveryShipments.returningAt, orderStatus: orders.status })
        .from(deliveryShipments).innerJoin(orders, eq(orders.id, deliveryShipments.orderId)).where(eq(deliveryShipments.id, shipmentId)).get();
    if (!parcel) throw new NotFoundError("Shipment not found");
    if (parcel.orderId !== orderId) throw new ValidationError("Shipment does not belong to this order");
    const answer = { orderId, shipmentId, returnId: null, restockedQuantity: 0, outboxIds: [], ended: null };
    const already = async (orderStatus: string): Promise<ParcelBack> => ({ ...answer, outcome: "already", ended: await howParcelEnded(db, orderId, shipmentId), orderStatus, availabilityTransitionVariantIds: [] });
    if (PARCEL_ENDED.has(parcel.status) && parcel.returningAt === null) {
        return already(parcel.orderStatus);
    }
    if (parcel.status === ShipmentStatus.DELIVERED || parcel.status === ShipmentStatus.CREATING || parcel.status === ShipmentStatus.RECONCILE_REQUIRED) throw new ConflictError(refusalOf(parcel.status));
    if (parcel.status === ShipmentStatus.PARTIAL_DELIVERED || (parcel.orderStatus !== OrderStatus.CONFIRMED && parcel.orderStatus !== OrderStatus.SHIPPED)) {
        throw new ConflictError(`This order is ${parcel.orderStatus}, so its parcel can't be sent again. Press "It is here" once you have it.`);
    }
    const taken = await takeBackHandOver(db, shipmentId, { to: ShipmentStatus.RETURNED, actorId: input.actorId });
    if (!PARCEL_ENDED.has(taken.shipmentStatus)) throw new ConflictError("This parcel moved meanwhile. Reload to see where it is.");
    if (!taken.unitsBack) {
        // Somebody pressed at the same moment, or no record says which parcel the units were in.
        if ((await readCarried(db, orderId, shipmentId)).lines.some((line) => line.carried > 0)) throw new ConflictError(NOTHING_TO_SEND_AGAIN);
        const now = await db.select({ status: orders.status }).from(orders).where(eq(orders.id, orderId)).get();
        return already(now?.status ?? parcel.orderStatus);
    }
    return { ...answer, outcome: "taken", orderStatus: taken.statusChange?.newStatus ?? parcel.orderStatus, availabilityTransitionVariantIds: taken.availabilityTransitionVariantIds };
}

/**
 * Takes a parcel back into the store, once (see the file's head). `lines` are
 * the exceptions: without them every unit is back and good. They mean another
 * thing once the courier says that the buyer kept a part, so `countedFor` names
 * the parcel they were counted for; one that moved on since is refused, and so
 * are lines that name none.
 */
export async function takeParcelBack(
    db: Database,
    input: { orderId: string; shipmentId: string; actorId: string | null; lines?: readonly ParcelBackLine[]; countedFor?: ParcelCountedFor; notes?: string | null },
): Promise<ParcelBack> {
    const { orderId, shipmentId, actorId } = input;
    let read: number | null = null;
    for (let attempt = 1; ; attempt += 1) {
        const parcel = await db.select({
            orderId: deliveryShipments.orderId, status: deliveryShipments.status, returningAt: deliveryShipments.returningAt, courierName: deliveryShipments.courierName,
            /** Another parcel of the order that staff are asked about. */
            anotherAsked: sql`EXISTS (SELECT 1 FROM ${deliveryShipments} AS other WHERE other.order_id = ${orderId} AND other.id <> ${shipmentId} AND other.returning_at IS NOT NULL)`.mapWith(Boolean),
        }).from(deliveryShipments).where(eq(deliveryShipments.id, shipmentId)).get();
        if (!parcel) throw new NotFoundError("Shipment not found");
        if (parcel.orderId !== orderId) throw new ValidationError("Shipment does not belong to this order");
        const order = await db.select({
            status: orders.status,
            version: orders.version,
            heldPaymentId: heldPaymentIdSql(orderId),
            codStatus: sql<string | null>`(SELECT ${codTracking.codStatus} FROM ${codTracking} WHERE ${codTracking.orderId} = ${orderId})`,
            shipmentClaimId: orders.shipmentClaimId,
            shipmentClaimExpiresAt: orders.shipmentClaimExpiresAt,
            shipmentClaimShipmentStatus: shipmentClaimShipmentStatusSql(),
        }).from(orders).where(eq(orders.id, orderId)).get();
        if (!order) throw new NotFoundError("Order not found");
        const partial = parcel.status === ShipmentStatus.PARTIAL_DELIVERED;
        const already = async (): Promise<ParcelBack> => ({
            outcome: "already", ended: await howParcelEnded(db, orderId, shipmentId), orderId, shipmentId, returnId: null, orderStatus: order.status, restockedQuantity: 0, outboxIds: [], availabilityTransitionVariantIds: [],
        });
        if (partial && parcel.returningAt === null) return already();
        if (!partial && !PARCEL_ENDED.has(parcel.status) && !isParcelOut(parcel.status)) throw new ConflictError(refusalOf(parcel.status));
        // One that ended is asked about only while its units are out.
        if (PARCEL_ENDED.has(parcel.status) && parcel.returningAt === null) return already();
        const { lines, backTo, openReturn } = await readCarried(db, orderId, shipmentId);
        // A booking its courier refused never held an item: there is no parcel to take back.
        if (parcel.status === ShipmentStatus.FAILED && lines.length === 0
            && !await db.select({ id: orderFulfillments.id }).from(orderFulfillments).where(eq(orderFulfillments.shipmentId, shipmentId)).limit(1).get()) return already();
        if (partial && !input.lines) throw new ValidationError("The buyer kept part of this parcel. Say how many of each item came back.", { reason: "count_needed" });
        const now: ParcelCountedFor = partial ? "kept_in_part" : "coming_back";
        if (input.lines && input.countedFor !== now) {
            throw new ConflictError(partial ? "The courier now says that the buyer kept part of this parcel. Nothing was saved. Count again how many of each item came back."
                : "This parcel comes back whole now. Nothing was saved. Look at it again.", { reason: "parcel_moved", now });
        }
        assertNoActiveShipmentClaim(order);

        // They would come in twice, or not at all once that return is called off.
        const claimed = lines.reduce((sum, line) => sum + line.claimed, 0);
        if (claimed > 0) throw openReturnRefusal(claimed, openReturn);
        const back = whatIsBack(lines, input.lines, partial);
        const press = `parcel-back:${shipmentId}:${order.version}`;
        const stock = await prepareRestock(db, orderId, back.flatMap((line) => line.variantId !== null && line.good > 0
            ? [{ key: line.orderItemId, variantId: line.variantId, quantity: line.good }] : []), { claimKey: press, backTo, createdBy: actorId });
        const received = back.length === 0 ? null : await receivedParcelReturn(db, {
            orderId, shipmentId, commandKey: press, actorId, heldPaymentId: order.heldPaymentId, notes: input.notes ?? null,
            lines: back.map((line) => ({
                orderItemId: line.orderItemId, variantId: line.variantId, inventoryTracked: line.inventoryTracked,
                receivedQuantity: line.quantity, restockQuantity: line.good, damagedQuantity: line.damaged,
                movementId: stock.moved.get(line.orderItemId)?.movementId ?? null, locationId: stock.moved.get(line.orderItemId)?.locationId ?? null,
            })),
        });
        const nextStatus = orderEndByUnits(order.status, await unitsOnceBack(db, orderId, back));
        const whole = nextStatus === OrderStatus.RETURNED && order.status !== OrderStatus.RETURNED;
        const stands = and(
            eq(deliveryShipments.id, shipmentId),
            eq(deliveryShipments.status, parcel.status),
            parcel.returningAt === null ? isNull(deliveryShipments.returningAt) : isNotNull(deliveryShipments.returningAt),
        )!;
        const unchanged = and(eq(orders.id, orderId), eq(orders.version, order.version), noActiveShipmentClaimCondition())!;
        const landed = sql`EXISTS (SELECT 1 FROM ${orders} WHERE ${orders.id} = ${orderId} AND ${orders.status} = ${OrderStatus.RETURNED})`;
        const restockedQuantity = back.reduce((sum, line) => sum + line.good, 0);
        const backQuantity = back.reduce((sum, line) => sum + line.quantity, 0);
        // Told once an order, whoever brought it back and however often somebody presses.
        const message = whole ? buildOrderNotificationOutboxInsert(db, { orderId, notificationType: "order_returned", dedupeKey: `order:${orderId}:returned`, source: "parcel-back" }, landed) : null;
        const statements: Statement[] = [
            buildBatchGuard(db, sql`EXISTS (SELECT 1 FROM ${orders} WHERE ${unchanged}) AND EXISTS (SELECT 1 FROM ${deliveryShipments} WHERE ${stands})`, PARCEL_BACK_GUARD),
            shipmentMove(db, partial ? ShipmentStatus.PARTIAL_DELIVERED : ShipmentStatus.RETURNED, "courier", stands, { returningAt: null, pickedUpAt: null }) as Statement,
            db.update(orders).set({ status: nextStatus as typeof OrderStatus.RETURNED, version: order.version + 1, updatedAt: sql`unixepoch()` }).where(eq(orders.id, orderId)) as Statement,
            ...stock.statements,
            ...(received?.statements ?? []) as Statement[],
            // Another one of the same items may have nothing in it any more: then nobody is asked about it.
            ...(parcel.anotherAsked ? endParcelsWithNothingOut(db, orderId) as Statement[] : []),
            ...(whole ? [
                ...(order.codStatus === CodStatus.PENDING || order.codStatus === CodStatus.FAILED ? [codMoveStatement(db, orderId, "returned") as Statement] : []),
                // Nobody pays for a parcel that came back.
                requestSessionCancelStatement(db, orderId, landed) as unknown as Statement,
                message!.statement as Statement,
            ] : []),
            buildOrderEventInsert(db, {
                id: newOrderEventId(),
                orderId,
                kind: "parcel_returned",
                actorId,
                body: input.notes ?? null,
                data: { shipmentId, courierName: parcel.courierName, received: backQuantity, restocked: restockedQuantity, damaged: back.reduce((sum, line) => sum + line.damaged, 0) },
            }, sql`1 = 1`) as Statement,
        ];
        try {
            await writeOrderRows(db, orderId, statements);
        } catch (error) {
            // The order, the parcel, its return or the stock moved since the read: read them again.
            const refused = isDatabaseError(error, CONSTRAINT_KINDS);
            if (!isBatchGuardError(error, PARCEL_BACK_GUARD) && !isOrderInventoryConflictError(error) && !refused) throw error;
            // Refused twice for the same order: nobody changed it, so to reload would never help.
            if (refused && read === order.version) {
                console.error(`[fulfilment] The database refuses parcel ${shipmentId} of order ${orderId} back:`, error);
                throw new ConflictError("The shop's records refuse this parcel, and nothing was saved. Trying again will not help: ask whoever looks after this shop's software.", { reason: "records_refuse" });
            }
            read = order.version;
            if (attempt >= ATTEMPTS) throw new ConflictError("This order kept changing. Reload to see the latest, then try again.");
            continue;
        }
        await stock.afterCommit();
        return {
            outcome: "taken", ended: null, orderId, shipmentId, returnId: received?.returnId ?? null, orderStatus: nextStatus, restockedQuantity,
            outboxIds: message ? [message.outboxId] : [],
            availabilityTransitionVariantIds: stock.availabilityTransitionVariantIds,
        };
    }
}

/** Names the return staff have to end first, and where: they would come in twice, or not at all once it is called off. */
function openReturnRefusal(quantity: number, open: { id: string; requestedAt: Date } | null): ConflictError {
    const units = quantity === 1 ? "1 item" : `${quantity} items`;
    const asked = open ? ` of ${open.requestedAt.toISOString().slice(0, 10)}` : "";
    return new ConflictError(`The return${asked} on this order already asks for ${units} of this parcel. Receive it under Returns or cancel it there, then press "It is here".`,
        { reason: "open_return", quantity, ...(open ? { returnId: open.id, requestedAt: open.requestedAt.toISOString() } : {}) });
}

function refusalOf(status: string): string {
    if (status === ShipmentStatus.DELIVERED) return "This parcel was delivered. If the buyer sends it back, record a return.";
    return "This parcel waits for a decision first. Reload to see where it is.";
}

/** The units that came back, by staff's word where they gave one: never more than the parcel carried. */
function whatIsBack(carried: readonly CarriedLine[], said: readonly ParcelBackLine[] | undefined, partial: boolean) {
    const word = new Map((said ?? []).map((line) => [line.orderItemId, line]));
    // The page names every item the parcel left with, 0 for one that is not here.
    for (const line of word.values()) if (line.quantity > 0 && !carried.some((each) => each.orderItemId === line.orderItemId)) throw new ValidationError("This parcel does not carry one of these items any more. Reload the order.");
    return carried.map((line) => {
        const line_ = word.get(line.orderItemId);
        const here = line.carried;
        // Of a parcel that came back whole every unit is accounted for: what is not good is damaged or missing.
        const quantity = !partial ? here : line_?.quantity ?? 0;
        if (!partial && line_ && line_.quantity < here) throw new ValidationError("Say how many of them can be sold again; the others count as damaged or missing.", { orderItemId: line.orderItemId });
        // Of what the page names, units another return took in meanwhile are not here.
        const good = partial ? line_?.good ?? 0 : Math.min(line_ ? line_.good : here, here);
        if (quantity > here || good > quantity) throw new ValidationError(`This parcel carried ${here} of this item.`, { orderItemId: line.orderItemId });
        return { orderItemId: line.orderItemId, variantId: line.variantId, inventoryTracked: line.inventoryTracked, quantity,
            // An item without counted stock goes back on no shelf, but what is not good is gone all the same: its cost stays.
            good: line.inventoryTracked ? good : 0, damaged: quantity - good };
    }).filter((line) => line.quantity > 0);
}
