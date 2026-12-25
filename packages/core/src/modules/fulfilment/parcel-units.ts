// Where a parcel's units are, by the units themselves: its hand-over, what
// returns took back and what they still ask for. The parcel's state does not
// say it: a courier cancels a parcel of an order that another one delivered,
// and its units are out all the same.
import type { Database } from "@scalius/database/client";
import { deliveryShipments, orderFulfillmentLines, orderFulfillments, orderItems, orderReturnLines, orderReturns, ShipmentStatus } from "@scalius/database/schema";
import { and, eq, notInArray, sql } from "drizzle-orm";
import { qualifiedColumn } from "../../utils/qualified-column";
import { unitsLeftSql, unitsOutSql, type OrderUnits } from "../order-kernel";

/** The states that say a parcel ended without the buyer: whether its units came back with it, only the units say. */
export const PARCEL_ENDED: ReadonlySet<string> = new Set([ShipmentStatus.RETURNED, ShipmentStatus.CANCELLED]);

export interface CarriedLine {
    orderItemId: string; variantId: string | null; inventoryTracked: boolean;
    /** Units of the parcel that are out. */
    carried: number;
    /** Of them, those an open return asks for already. */
    claimed: number;
}

/**
 * What the parcel still carries, by its units: what its hand-over took, less
 * what came back with it, and never more than the order still has out.
 */
export async function readCarried(db: Database, orderId: string, shipmentId: string): Promise<{ lines: CarriedLine[]; backTo: string | null; openReturn: { id: string; requestedAt: Date } | null }> {
    const [rows, returned] = await Promise.all([
        db.select({
            orderItemId: orderItems.id,
            variantId: orderItems.variantId,
            inventoryTracked: orderItems.inventoryTracked,
            handedOver: orderItems.fulfilledQuantity,
            quantity: orderFulfillmentLines.quantity,
            locationId: orderFulfillments.locationId,
        }).from(orderFulfillments)
            .innerJoin(orderFulfillmentLines, eq(orderFulfillmentLines.fulfillmentId, orderFulfillments.id))
            .innerJoin(orderItems, eq(orderItems.id, orderFulfillmentLines.orderItemId))
            .where(and(eq(orderFulfillments.shipmentId, shipmentId), eq(orderFulfillments.status, "active"))).all(),
        db.select({
            orderItemId: orderReturnLines.orderItemId, status: orderReturns.status, source: orderReturns.source, parcel: orderReturns.sourceReferenceId,
            returnId: orderReturns.id, requestedAt: orderReturns.requestedAt, requested: orderReturnLines.requestedQuantity, approved: orderReturnLines.approvedQuantity, received: orderReturnLines.receivedQuantity,
        }).from(orderReturnLines).innerJoin(orderReturns, eq(orderReturns.id, orderReturnLines.returnId))
            .where(and(eq(orderReturns.orderId, orderId), notInArray(orderReturns.status, ["cancelled", "rejected"]))).orderBy(orderReturns.requestedAt, orderReturns.id).all(),
    ]);
    let openReturn: { id: string; requestedAt: Date } | null = null;
    const lines = rows.map((row) => {
        const own = returned.filter((line) => line.orderItemId === row.orderItemId);
        const byThis = (line: typeof own[number]) => line.source === "courier_return" && line.parcel === shipmentId;
        const units = (pick: (line: typeof own[number]) => number) => own.reduce((sum, line) => sum + pick(line), 0);
        const out = Math.max(0, row.handedOver - units((line) => line.received));
        const carried = Math.min(Math.max(0, row.quantity - units((line) => byThis(line) ? line.received : 0)), out);
        const open = units((line) => line.status === "requested" ? line.requested : line.status === "completed" ? 0 : line.approved - line.received);
        // Those that others of the order can answer for are not this parcel's.
        const claimed = Math.min(carried, Math.max(0, open - (out - carried)));
        const asking = claimed > 0 ? own.find((line) => line.status !== "completed") : undefined;
        if (asking) openReturn ??= { id: asking.returnId, requestedAt: new Date(asking.requestedAt) };
        return { orderItemId: row.orderItemId, variantId: row.variantId, inventoryTracked: row.inventoryTracked, carried, claimed };
    });
    return { lines, backTo: rows[0]?.locationId ?? null, openReturn };
}

/** Asks staff about a parcel its courier called off while its units are out: it shows on the order until they press. */
export async function askWhereUnitsAre(db: Database, shipmentId: string): Promise<void> {
    const parcel = await db.select({ orderId: deliveryShipments.orderId, status: deliveryShipments.status, returningAt: deliveryShipments.returningAt })
        .from(deliveryShipments).where(eq(deliveryShipments.id, shipmentId)).get();
    if (!parcel || parcel.status !== ShipmentStatus.CANCELLED || parcel.returningAt !== null
        || (await readCarried(db, parcel.orderId, shipmentId)).lines.every((line) => line.carried === 0)) return;
    await db.update(deliveryShipments).set({
        returningAt: sql`COALESCE(${deliveryShipments.returningAt}, unixepoch())`, pickedUpAt: sql`COALESCE(${deliveryShipments.pickedUpAt}, unixepoch())`,
    }).where(and(eq(deliveryShipments.id, shipmentId), eq(deliveryShipments.status, ShipmentStatus.CANCELLED)));
}

/** Where the order's units are once these are back. Received is back: a unit a buyer only asked to return is with him still. */
export async function unitsOnceBack(db: Database, orderId: string, back: ReadonlyArray<{ orderItemId: string; quantity: number }>): Promise<OrderUnits> {
    const now = new Map(back.map((line) => [line.orderItemId, line.quantity]));
    const items = await db.select({
        id: orderItems.id, left: unitsLeftSql(), out: unitsOutSql(),
        // Of a delivered parcel, over the counter, or given: a service, a download, a gift card.
        given: sql<number>`coalesce((SELECT sum(${qualifiedColumn(orderFulfillmentLines.quantity)}) FROM ${orderFulfillmentLines}
            INNER JOIN ${orderFulfillments} ON ${qualifiedColumn(orderFulfillments.id)} = ${qualifiedColumn(orderFulfillmentLines.fulfillmentId)} AND ${qualifiedColumn(orderFulfillments.status)} = 'active'
            LEFT JOIN ${deliveryShipments} ON ${qualifiedColumn(deliveryShipments.id)} = ${qualifiedColumn(orderFulfillments.shipmentId)}
            WHERE ${qualifiedColumn(orderFulfillmentLines.orderItemId)} = ${qualifiedColumn(orderItems.id)}
              AND (${qualifiedColumn(orderFulfillments.shipmentId)} IS NULL OR ${qualifiedColumn(deliveryShipments.status)} IN (${ShipmentStatus.DELIVERED}, ${ShipmentStatus.PARTIAL_DELIVERED}))), 0)`.mapWith(Number),
    }).from(orderItems).where(eq(orderItems.orderId, orderId)).all();
    const units: OrderUnits = { left: 0, onTheWay: 0, withBuyer: 0 };
    for (const item of items) {
        const out = Math.max(0, item.out - (now.get(item.id) ?? 0));
        const withBuyer = Math.min(out, item.given);
        units.left += item.left;
        units.withBuyer += withBuyer;
        units.onTheWay += out - withBuyer;
    }
    return units;
}
