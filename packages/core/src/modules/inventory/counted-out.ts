// Units a stock count already took off the shelf because somebody outside had
// them: a booking was called off, or its order cancelled, the units went back
// on the shelf by the books, staff counted and found them gone, and then the
// courier turns out to have the parcel. Its hand-over would take them a
// second time.
import type { Database } from "@scalius/database/client";
import { inventoryMovements, inventoryOperations } from "@scalius/database/schema";
import { and, eq, sql } from "drizzle-orm";
import { inJsonArray } from "../../utils/in-json-array";
import { executeInventoryOperation } from "./inventory-operations";

export interface LeavingUnits { variantId: string; quantity: number }

/**
 * Of these units of the order, those that a stock count took off the shelf
 * after the order last moved its own. Only a count says what stood there: a
 * unit written off as damaged or lost says nothing of the parcel's. At most the
 * units that leave, one row a SKU.
 */
export async function unitsCountedOut(db: Database, orderId: string, leaving: readonly LeavingUnits[], locationId: string | null): Promise<LeavingUnits[]> {
    const units = new Map<string, number>();
    for (const line of leaving) units.set(line.variantId, (units.get(line.variantId) ?? 0) + line.quantity);
    if (units.size === 0) return [];
    const rows = await db.select({
        variantId: inventoryMovements.variantId,
        gone: sql<number>`-sum(${inventoryMovements.stockDelta})`.mapWith(Number),
    }).from(inventoryMovements)
        .innerJoin(inventoryOperations, and(eq(inventoryOperations.movementId, inventoryMovements.id), eq(inventoryOperations.operationType, "stocktake")))
        .where(sql`${inJsonArray(inventoryMovements.variantId, [...units.keys()])}
        AND ${inventoryMovements.type} = 'adjusted' AND ${inventoryMovements.pool} = 'regular' AND ${inventoryMovements.ledgerVersion} = 2
        ${locationId ? sql`AND ${inventoryMovements.locationId} = ${locationId}` : sql``}
        AND ${inventoryMovements.stockVersionAfter} > (SELECT max(own.stock_version_after) FROM ${inventoryMovements} AS own
            WHERE own.variant_id = "inventory_movements"."variant_id" AND own.order_id = ${orderId} AND own.ledger_version = 2)`)
        .groupBy(inventoryMovements.variantId).all();
    const gone = new Map(rows.map((row) => [row.variantId, row.gone]));
    return [...units].map(([variantId, quantity]) => ({ variantId, quantity: Math.min(quantity, Math.max(0, gone.get(variantId) ?? 0)) })).filter((line) => line.quantity > 0);
}

/** Puts them on the shelf again, once a `key`, so that the hand-over that follows takes them once: the ledger tells both. */
export async function putCountedUnitsBack(db: Database, input: { key: string; units: readonly LeavingUnits[]; locationId: string | null }): Promise<void> {
    for (const { variantId, quantity } of input.units) {
        await executeInventoryOperation(db, {
            operationKey: `${input.key}:${variantId}`, operationType: "manual_adjustment", variantId, pool: "stock", mode: "relative", delta: quantity,
            reason: "Counted as gone while a courier had them: back on the books, to leave with their parcel", ...(input.locationId ? { locationId: input.locationId } : {}),
        });
    }
}
