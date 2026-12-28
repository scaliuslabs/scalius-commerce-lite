// Where the units an order still has to send leave from (commerce hook H1).
// Changeable while the order is open, also after a part of it left: each
// parcel took its stock from the location the order named then, and returns
// there. The change and its timeline line commit in one batch.
import { holdRows, type Database } from "@scalius/database/client";
import { inventoryLevels, inventoryLocations, orderItems, orders } from "@scalius/database/schema";
import { and, asc, desc, eq, inArray, isNotNull, isNull, ne, sql } from "drizzle-orm";
import { z } from "zod";
import { ConflictError, NotFoundError, OrderRevisionConflictError } from "@scalius/core/errors";
import {
  getDefaultInventoryLocation,
  type InventoryLocationRef,
  resolveActiveInventoryLocation,
} from "../../inventory";
import { noActiveShipmentClaimCondition, ShipmentClaimConflictError, unitsLeftSql, writeOrderRows } from "../../order-kernel";
import { inJsonArray } from "../../../utils/in-json-array";
import { buildOrderEventInsert, orderEventIdForRequest } from "../timeline";
import { getOrderEditReadiness, orderEditLockMessage } from "./readiness";

export const setOrderFulfillmentLocationSchema = z.object({
    /** An active location, or null for the store default. */
    locationId: z.string().trim().min(1).max(100).nullable(),
    expectedVersion: z.number().int().min(1),
});
export type SetOrderFulfillmentLocationInput = z.infer<typeof setOrderFulfillmentLocationSchema>;

export interface SetOrderFulfillmentLocationResult {
    id: string;
    version: number;
    fulfillmentLocationId: string | null;
    /** The order's previous own location (null = the default). */
    previousFulfillmentLocationId: string | null;
    changed: boolean;
}

/** One active location, and how many of the units an order still has to send stand there. */
export interface OrderLocationCover {
    id: string;
    name: string;
    isDefault: boolean;
    units: number;
}

/**
 * Which locations hold the units an order still has to send: the one that
 * holds most first, so one that holds them all heads the list. `needed`
 * counts only units that leave a shelf (tracked, physical, regular stock).
 */
export async function getOrderLocationCover(db: Database, orderId: string): Promise<{ needed: number; locations: OrderLocationCover[] }> {
    const unsent = sql<number>`SUM(${unitsLeftSql()})`.mapWith(Number);
    const [order, wanted] = await Promise.all([
        db.select({ id: orders.id }).from(orders).where(and(eq(orders.id, orderId), isNull(orders.deletedAt))).get(),
        db.select({ variantId: orderItems.variantId, units: unsent })
            .from(orderItems)
            .innerJoin(orders, eq(orders.id, orderItems.orderId))
            .where(and(
                eq(orderItems.orderId, orderId),
                eq(orders.inventoryPool, "regular"),
                eq(orderItems.inventoryTracked, true),
                inArray(orderItems.fulfillmentType, ["ship", "pickup"]),
                isNotNull(orderItems.variantId),
                sql`${unitsLeftSql()} > 0`,
            ))
            .groupBy(orderItems.variantId)
            .all(),
    ]);
    if (!order) throw new NotFoundError("Order not found");
    const units = new Map(wanted.map((row) => [row.variantId!, row.units]));
    const rows = await db.select({
        id: inventoryLocations.id,
        name: inventoryLocations.name,
        isDefault: inventoryLocations.isDefault,
        variantId: inventoryLevels.variantId,
        onHand: inventoryLevels.onHand,
    }).from(inventoryLocations)
        .leftJoin(inventoryLevels, and(eq(inventoryLevels.locationId, inventoryLocations.id), inJsonArray(inventoryLevels.variantId, [...units.keys()])))
        .where(eq(inventoryLocations.status, "active"))
        .orderBy(desc(inventoryLocations.isDefault), asc(inventoryLocations.position), asc(inventoryLocations.name), asc(inventoryLocations.id))
        .all();
    const locations = new Map<string, OrderLocationCover>();
    for (const row of rows) {
        const location = locations.get(row.id) ?? { id: row.id, name: row.name, isDefault: row.isDefault, units: 0 };
        if (row.variantId) location.units += Math.min(row.onHand ?? 0, units.get(row.variantId) ?? 0);
        locations.set(row.id, location);
    }
    return {
        needed: [...units.values()].reduce((total, quantity) => total + quantity, 0),
        locations: [...locations.values()].sort((left, right) => right.units - left.units),
    };
}

/** A location by id whatever its status (an order may still name an archived one). */
async function readLocationRef(db: Database, id: string): Promise<InventoryLocationRef | null> {
    return await db.select({ id: inventoryLocations.id, name: inventoryLocations.name })
        .from(inventoryLocations)
        .where(eq(inventoryLocations.id, id))
        .get() ?? null;
}

export async function setOrderFulfillmentLocation(
    db: Database,
    orderId: string,
    input: SetOrderFulfillmentLocationInput,
    actorId: string | null = null,
): Promise<SetOrderFulfillmentLocationResult> {
    const data = setOrderFulfillmentLocationSchema.parse(input);
    const order = await db.select({
        id: orders.id,
        version: orders.version,
        fulfillmentLocationId: orders.fulfillmentLocationId,
        booking: sql<number>`CASE WHEN ${noActiveShipmentClaimCondition()} THEN 0 ELSE 1 END`.mapWith(Number),
    }).from(orders).where(and(eq(orders.id, orderId), isNull(orders.deletedAt))).get();
    if (!order) throw new NotFoundError("Order not found");
    if (order.version !== data.expectedVersion) {
        throw new OrderRevisionConflictError();
    }
    if (order.fulfillmentLocationId === data.locationId) {
        return {
            id: order.id,
            version: order.version,
            fulfillmentLocationId: order.fulfillmentLocationId,
            previousFulfillmentLocationId: order.fulfillmentLocationId,
            changed: false,
        };
    }
    const readiness = await getOrderEditReadiness(db, orderId);
    if (!readiness || (!readiness.details.allowed && readiness.details.reason !== "part_sent")) {
        throw new ConflictError(orderEditLockMessage(readiness?.details.reason ?? null));
    }
    if (order.booking) throw new ShipmentClaimConflictError();
    // Where it shipped from and where it ships from now, as the timeline names them.
    const [to, from] = await Promise.all([
        resolveActiveInventoryLocation(db, data.locationId),
        order.fulfillmentLocationId
            ? readLocationRef(db, order.fulfillmentLocationId)
            : getDefaultInventoryLocation(db),
    ]);

    const nextVersion = data.expectedVersion + 1;
    const update = db.update(orders).set({
        fulfillmentLocationId: data.locationId,
        version: sql`${orders.version} + 1`,
        updatedAt: sql`unixepoch()`,
    }).where(and(
        eq(orders.id, orderId),
        eq(orders.version, data.expectedVersion),
        isNull(orders.deletedAt),
        ne(orders.inventoryAction, "deducted"),
        // The location must still be active when the write lands.
        data.locationId
            ? sql`EXISTS (
                SELECT 1 FROM ${inventoryLocations}
                WHERE ${inventoryLocations.id} = ${data.locationId} AND ${inventoryLocations.status} = 'active'
            )`
            : undefined,
    )).returning({ version: orders.version });
    const event = buildOrderEventInsert(db, {
        // One line per order version: a repeat of this change finds it already logged.
        id: await orderEventIdForRequest(orderId, "fulfillment_location_changed", `v${nextVersion}`),
        orderId,
        kind: "fulfillment_location_changed",
        actorId,
        data: {
            fromLocationId: from?.id ?? null,
            fromName: from?.name ?? null,
            toLocationId: to.id,
            toName: to.name,
            // False: the order follows the store default rather than naming a location.
            explicit: data.locationId !== null,
        },
    }, sql`EXISTS (
        SELECT 1 FROM ${orders}
        WHERE ${orders.id} = ${orderId}
          AND ${orders.version} = ${nextVersion}
          AND ${data.locationId === null ? isNull(orders.fulfillmentLocationId) : eq(orders.fulfillmentLocationId, data.locationId)}
    )`);
    const held = data.locationId ? holdRows(db, inventoryLocations, data.locationId) : [];
    const updated = (await writeOrderRows(db, orderId, [...held, update, event])).at(held.length) as Array<{ version: number }>;
    const row = updated[0];
    if (!row) throw new OrderRevisionConflictError();
    return {
        id: orderId,
        version: row.version,
        fulfillmentLocationId: data.locationId,
        previousFulfillmentLocationId: order.fulfillmentLocationId,
        changed: true,
    };
}
