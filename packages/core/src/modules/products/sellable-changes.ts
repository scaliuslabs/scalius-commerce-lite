// Apps are told that what can still be sold of a SKU moved
// (`variant.sellable_changed`): once, with the number as it is when it is
// told, however many orders moved it. A trigger (0289) notes the SKU with what
// could be sold before, only while somebody listens; a kit is noted by the
// refresh its items queue (kit-refresh-queue.ts). The event drain reads the
// numbers here before it takes the events: writing one is the event.
import { type Database, safeBatch } from "@scalius/database/client";
import { eventDemand, productVariants, sellableChanges } from "@scalius/database/schema";
import { and, asc, eq, exists, inArray, ne, sql, type SQL } from "drizzle-orm";
import { isKitSql, sellableUnitsSql } from "./kits";

/** A kit's number before is not kept: it is told whenever an item of it moved. */
const BEFORE_UNKNOWN = -2;

const column = (name: string) => sql`${productVariants}.${sql.identifier(name)}`;

/**
 * The units of a `product_variants` row a buyer could order now, -1 without a
 * limit: in the whole store, or at the places one channel sells from. A
 * retired SKU has none.
 */
export function sellableNowSql(channelId: string | null = null): SQL<number> {
    return sql<number>`CASE WHEN ${column("deleted_at")} IS NOT NULL THEN 0 ELSE ${sellableUnitsSql({
        id: column("id"), stock: column("stock"), reservedStock: column("reserved_stock"), track: column("track_inventory"), fulfillmentKind: column("fulfillment_kind"),
    }, channelId)} END`;
}

/** Tells up to `limit` SKUs whose number moved; one that came back to what it was is told to nobody. */
export async function tellSellableChanges(db: Database, limit: number): Promise<void> {
    // One row of a table that is empty while nobody listens.
    if (!await db.select({ id: sellableChanges.variantId }).from(sellableChanges).limit(1).get()) return;
    const now = db.select({ units: sellableNowSql() }).from(productVariants).where(eq(productVariants.id, sql`"sellable_changes"."variant_id"`));
    await safeBatch(db, [
        db.update(sellableChanges).set({ units: sql`COALESCE(${now}, 0)`, state: "read" })
            .where(inArray(sellableChanges.variantId, db.select({ id: sellableChanges.variantId }).from(sellableChanges).orderBy(asc(sellableChanges.variantId)).limit(limit))),
        db.update(sellableChanges).set({ sellable: sql`NULLIF(${sellableChanges.units}, -1)`, state: "told" })
            .where(and(eq(sellableChanges.state, "read"), ne(sellableChanges.units, sellableChanges.beforeUnits))),
        db.delete(sellableChanges).where(ne(sellableChanges.state, "waiting")),
    ] as never);
}

/** Notes the kits among these products, for the batch that refreshes them; nothing while nobody listens. */
export function noteKitsSellable(db: Database, productIds: readonly string[]) {
    return db.insert(sellableChanges).select(db.select({
        variantId: productVariants.id,
        productId: productVariants.productId,
        beforeUnits: sql<number>`${sql.raw(String(BEFORE_UNKNOWN))}`.as("before_units"),
        units: sql<number | null>`NULL`.as("units"),
        sellable: sql<number | null>`NULL`.as("sellable"),
        state: sql<"waiting">`'waiting'`.as("state"),
    }).from(productVariants).where(and(
        sql`${productVariants.productId} IN (SELECT value FROM json_each(${JSON.stringify(productIds)}))`,
        sql`${isKitSql(sql`${productVariants.id}`)}`,
        exists(db.select({ one: sql`1` }).from(eventDemand).where(inArray(eventDemand.filter, ["*", "variant.*", "variant.sellable_changed"]))),
    ))).onConflictDoNothing();
}
