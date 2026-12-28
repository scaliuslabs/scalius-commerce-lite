// Apps are told that what can still be sold of a SKU moved
// (`variant.sellable_changed`): once, with the number as it is when it is
// told, however many orders moved it. The SKU is noted in `sellable_changes`,
// only while somebody listens: by triggers (0298) when its stock, promises,
// tracking, kind or deletion move, when its product goes on or off sale, and
// when units move at a place some channel does not sell from; by the write
// itself (`noteSellable`) when a kit's items, what a digital SKU delivers or a
// channel's places change. A kit moves with its items: the drain notes it. The
// event drain reads the numbers here before it takes the events: writing one
// is the event.
import { type Database, holdRow, safeBatch } from "@scalius/database/client";
import { registeredSnapshotWrites } from "@scalius/database/provider";
import { eventDemand, productVariants, sellableChanges, variantComponents } from "@scalius/database/schema";
import { and, asc, eq, exists, gt, inArray, isNull, ne, sql, type SQL } from "drizzle-orm";
import { inJsonArray } from "../../utils/in-json-array";
import { sellableUnitsSql } from "./kits";

/** The number before is not known (a kit's, a digital SKU's, one channel's): it is told whatever it is now. */
const BEFORE_UNKNOWN = -2;

const column = (name: string) => sql`${productVariants}.${sql.identifier(name)}`;

/**
 * The units of a `product_variants` row a buyer could order now, -1 without a
 * limit: in the whole store, or at the places one channel sells from. A
 * retired SKU has none, nor has one whose product is a draft or archived.
 */
export function sellableNowSql(channelId: string | null = null): SQL<number> {
    return sql<number>`CASE WHEN ${column("deleted_at")} IS NOT NULL
        OR NOT EXISTS (SELECT 1 FROM products AS sold_product WHERE sold_product.id = ${column("product_id")} AND sold_product.is_active = 1 AND sold_product.deleted_at IS NULL) THEN 0 ELSE ${sellableUnitsSql({
        id: column("id"), stock: column("stock"), reservedStock: column("reserved_stock"), track: column("track_inventory"), fulfillmentKind: column("fulfillment_kind"),
    }, channelId)} END`;
}

/** Notes the SKUs of `which` (a condition on `product_variants`) for the batch of a write that changes what they sell; nothing while nobody listens. */
export function noteSellable(db: Database, which: SQL) {
    return db.insert(sellableChanges).select(db.select({
        variantId: productVariants.id,
        productId: productVariants.productId,
        beforeUnits: sql<number>`${sql.raw(String(BEFORE_UNKNOWN))}`.as("before_units"),
        units: sql<number | null>`NULL`.as("units"),
        sellable: sql<number | null>`NULL`.as("sellable"),
        state: sql<"waiting">`'waiting'`.as("state"),
    }).from(productVariants).where(and(
        which,
        isNull(productVariants.deletedAt),
        exists(db.select({ one: sql`1` }).from(eventDemand).where(inArray(eventDemand.filter, ["*", "variant.*", "variant.sellable_changed"]))),
    ))).onConflictDoUpdate({ target: sellableChanges.variantId, set: { beforeUnits: BEFORE_UNKNOWN } });
}

/**
 * Tells up to `limit` SKUs whose number moved, and the kits they are in; one that came back to what it was is told to nobody.
 *
 * Where writes run beside each other the notes are held first, one a statement in the order of their SKUs, as an order
 * writes them: the numbers are then read after every order that wrote one of them, and one that moves a SKU after waits
 * and leaves a new note.
 */
export async function tellSellableChanges(db: Database, limit: number): Promise<void> {
    const now = db.select({ units: sellableNowSql() }).from(productVariants).where(eq(productVariants.id, sql`"sellable_changes"."variant_id"`));
    const moved = and(eq(sellableChanges.state, "read"), ne(sellableChanges.units, sellableChanges.beforeUnits))!;
    const waiting = and(gt(sellableChanges.variantId, ""), eq(sellableChanges.state, "waiting"))!;
    const next = db.select({ id: sellableChanges.variantId }).from(sellableChanges).where(waiting).orderBy(asc(sellableChanges.variantId)).limit(limit);
    const read = (which: SQL) => db.update(sellableChanges).set({ units: sql`COALESCE(${now}, 0)`, state: "read" }).where(and(which, eq(sellableChanges.state, "waiting")));
    const besideOthers = registeredSnapshotWrites(db);
    const held = besideOthers ? (await next).map((note) => note.id) : [];
    if (besideOthers && held.length === 0) return;
    // The kits of an item that moved.
    const kits = sql`(SELECT ${variantComponents.kitVariantId} FROM ${variantComponents} WHERE ${variantComponents.componentVariantId} IN (${db.select({ id: sellableChanges.variantId }).from(sellableChanges).where(moved)}))`;
    await safeBatch(db, [
        ...held.map((id) => holdRow(db, sellableChanges, eq(sellableChanges.variantId, id))),
        read(besideOthers ? inJsonArray(sellableChanges.variantId, held) : inArray(sellableChanges.variantId, next)),
        // Both are told by one drain. Their notes are this batch's own once it wrote them.
        noteSellable(db, sql`${productVariants.id} IN ${kits}`),
        read(sql`${sellableChanges.variantId} IN ${kits}`),
        db.update(sellableChanges).set({ sellable: sql`NULLIF(${sellableChanges.units}, -1)`, state: "told" }).where(moved),
        db.delete(sellableChanges).where(ne(sellableChanges.state, "waiting")),
    ] as never);
}
