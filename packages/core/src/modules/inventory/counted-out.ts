// Units a stock count already took off the shelf because somebody outside had
// them: a booking was called off, or its order cancelled, the units went back
// on the shelf by the books, staff counted and found them gone, and then the
// courier turns out to have the parcel. Its hand-over would take them a
// second time.
//
// A count answers for the units it missed once, whichever parcels had them:
// what a parcel puts back is an operation of its own, and the next parcel gets
// what that one left. So much is free for a parcel whose order last moved the
// units at version V: of every V or earlier, the units counts missed since,
// less those that parcels put back whose own orders last moved theirs since.
import type { Database } from "@scalius/database/client";
import { inventoryMovements, inventoryOperations, productVariants } from "@scalius/database/schema";
import { and, eq, inArray, sql } from "drizzle-orm";
import { ConflictError, StockVersionConflictError } from "@scalius/core/errors";
import { inJsonArray } from "../../utils/in-json-array";
import { executeInventoryOperation } from "./inventory-operations";

export interface LeavingUnits { variantId: string; quantity: number }
export interface LeavingParcel { orderId: string; shipmentId: string; leaving: readonly LeavingUnits[]; locationId: string | null }
interface CountedUnits extends LeavingUnits {
    /** Of them, those this parcel put back before, when its hand-over then failed. */
    putBack: number;
    /** The SKU's stock version its order last moved its units at, and the one all this was read at. */
    since: number; version: number;
}

/** Parcels answered at the same moment each move the SKU twice: one of them may lose to every move of the others. */
const ATTEMPTS = 8;
/** Its key says which parcel put units back, and since when its order had left them alone. */
const PUT_BACK = "counted-out:";
const putBackKey = (shipmentId: string, { variantId, since, putBack }: CountedUnits) => `${PUT_BACK}${since}:${putBack}:${shipmentId}:${variantId}`;
const putBackOf = (key: string) => { const [, since, , shipmentId] = key.split(":"); return { since: Number(since), shipmentId }; };

/**
 * Of the units this parcel takes along, those that a stock count took off the
 * shelf after the order last moved its own (a unit held or let go moves nothing). Only a count says what stood
 * there: a unit written off as damaged or lost says nothing of the parcel's.
 */
export async function unitsCountedOut(db: Database, { orderId, shipmentId, leaving, locationId }: LeavingParcel): Promise<CountedUnits[]> {
    const units = new Map<string, number>();
    for (const line of leaving) units.set(line.variantId, (units.get(line.variantId) ?? 0) + line.quantity);
    if (units.size === 0) return [];
    const adjusted = sql`${inventoryMovements.type} = 'adjusted' AND ${inventoryMovements.pool} = 'regular' AND ${inventoryMovements.ledgerVersion} = 2
        ${locationId ? sql`AND ${inventoryMovements.locationId} = ${locationId}` : sql``}`;
    const own = sql<number>`(SELECT max(own.stock_version_after) FROM ${inventoryMovements} AS own
        WHERE own.variant_id = "inventory_movements"."variant_id" AND own.order_id = ${orderId} AND own.ledger_version = 2 AND own.stock_delta <> 0)`;
    const counted = await db.select({ variantId: inventoryMovements.variantId, since: sql<number>`max(${own})`.mapWith(Number),
        // Read before the units: what moves them later refuses the write.
        version: sql<number>`max((SELECT sku.stock_version FROM ${productVariants} AS sku WHERE sku.id = "inventory_movements"."variant_id"))`.mapWith(Number) }).from(inventoryMovements)
        .innerJoin(inventoryOperations, and(eq(inventoryOperations.movementId, inventoryMovements.id), eq(inventoryOperations.operationType, "stocktake")))
        .where(sql`${inJsonArray(inventoryMovements.variantId, [...units.keys()])} AND ${adjusted} AND ${inventoryMovements.stockVersionAfter} > ${own}`)
        .groupBy(inventoryMovements.variantId).all();
    // Rare: only a unit counted since is looked at any closer.
    if (counted.length === 0) return [];
    // From where each SKU is read: as far back as a parcel whose units were put back since then had left them alone, and
    // on from there until none names an older place. A seek by (variant, version) each time, never the SKU's history.
    const from = new Map(counted.map((row) => [row.variantId, row.since]));
    const read = () => db.select({ variantId: inventoryMovements.variantId, at: sql<number>`${inventoryMovements.stockVersionAfter}`.mapWith(Number), delta: sql<number>`${inventoryMovements.stockDelta}`.mapWith(Number), type: inventoryOperations.operationType, key: inventoryOperations.operationKey })
        .from(inventoryMovements)
        .innerJoin(sql`(SELECT CAST(json_extract(sku.value, '$.v') AS TEXT) AS variant, CAST(json_extract(sku.value, '$.s') AS INTEGER) AS since FROM json_each(${JSON.stringify([...from].map(([v, s]) => ({ v, s })))}) AS sku) AS asked`,
            sql`"inventory_movements"."variant_id" = asked.variant AND "inventory_movements"."stock_version_after" > asked.since`)
        .innerJoin(inventoryOperations, eq(inventoryOperations.movementId, inventoryMovements.id))
        .where(sql`${adjusted} AND ${inArray(inventoryOperations.operationType, ["stocktake", "manual_adjustment"])}`).all()
        .then((all) => all.filter((row) => row.type === "stocktake" || row.key.startsWith(PUT_BACK)));
    let rows = await read();
    for (let older = true; older;) {
        older = false;
        for (const row of rows) {
            if (row.type === "stocktake") continue;
            const { since } = putBackOf(row.key);
            if (since < from.get(row.variantId)!) { from.set(row.variantId, since); older = true; }
        }
        if (older) rows = await read();
    }
    const sum = (of: Array<{ delta: number }>) => of.reduce((total, row) => total + row.delta, 0);
    return counted.flatMap(({ variantId, since, version }) => {
        const moves = rows.filter((row) => row.variantId === variantId);
        const missed = moves.filter((row) => row.type === "stocktake");
        const back = moves.filter((row) => row.type !== "stocktake").map((row) => ({ ...row, by: putBackOf(row.key) }));
        const mine = back.filter((row) => row.by.shipmentId === shipmentId && row.at > since);
        const others = back.filter((row) => !mine.includes(row));
        const free = Math.min(...[since, ...others.map((row) => row.by.since).filter((from) => from < since)]
            .map((from) => -sum(missed.filter((row) => row.at > from)) - sum(others.filter((row) => row.by.since >= from))));
        const quantity = Math.min(units.get(variantId)!, Math.max(0, free));
        return quantity > 0 ? [{ variantId, quantity, putBack: sum(mine), since, version }] : [];
    });
}

/** Puts them on the shelf again, once, so that the hand-over that follows takes them once: the ledger tells both. */
export async function putCountedUnitsBack(db: Database, parcel: LeavingParcel): Promise<void> {
    for (let attempt = 1; ; attempt += 1) {
        const owed = (await unitsCountedOut(db, parcel)).filter((units) => units.quantity > units.putBack);
        if (owed.length === 0) return;
        try {
            for (const units of owed) {
                await executeInventoryOperation(db, {
                    operationKey: putBackKey(parcel.shipmentId, units), operationType: "manual_adjustment", variantId: units.variantId, pool: "stock", mode: "relative", delta: units.quantity - units.putBack,
                    reason: "Counted as gone while a courier had them: back on the books, to leave with their parcel", ...(parcel.locationId ? { locationId: parcel.locationId } : {}),
                    // Another parcel may take the same count's units at this moment.
                    expectedStockVersion: units.version,
                });
            }
            return;
        } catch (error) {
            if (!(error instanceof StockVersionConflictError)) throw error;
            if (attempt >= ATTEMPTS) throw new ConflictError("The stock of this parcel's items kept changing. Try again.");
            await new Promise((resolve) => setTimeout(resolve, Math.random() * 10 * attempt));
        }
    }
}
