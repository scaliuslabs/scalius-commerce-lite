// Precomputed recommendations (Design B) and the sales stats they and the
// home page's "popular" list read, refreshed off the request path.
//
// - `refreshProductRecommendations` runs the live ranking (recommendations.ts,
//   every product's in two batched round trips) and stores each top 24 in
//   `product_recommendations`; callers bound the list by the capacity.
//   Only changed slots are written (D1 bills rows written): an unchanged list
//   writes nothing.
// - `recommendationRefreshTargets` is who to refresh after a catalogue
//   write: the products, the products currently recommending them, and a
//   bounded set of newest public peers in their categories.
// - `recommendationRotationBatch`: the next public products after a
//   persisted cursor, in id order, so a lap visits every public product once
//   (an unchanged list leaves `computed_at` alone, so a staleness order would
//   pick the same products every time).
// - `recentlySoldPublicProducts`: products with new co-purchases.
// - `refreshProductSalesStats`: units sold in the last 30 days from real
//   order lines net of accepted returns, reconciled in one batch without
//   churning unchanged rows.
import {
    orderItems,
    orderReturnLines,
    orderReturns,
    orders,
    productBuyerState,
    productRecommendations,
    productSalesStats,
    products,
    recommendationOrderProducts,
} from "@scalius/database/schema";
import { safeBatch, type Database } from "@scalius/database/client";
import { and, asc, desc, eq, gt, gte, sql, type SQL } from "drizzle-orm";
import {
    rankRecommendationLists,
    recommendationRowReason,
    STORED_RECOMMENDATION_LIMIT,
} from "./recommendations";

/** Newest public category peers refreshed after a product write. */
const RECOMMENDATION_CATEGORY_PEERS = 11;
/** Products currently recommending a written product, refreshed with it. */
const RECOMMENDATION_REVERSE_PEERS = 12;
const SALES_WINDOW_SECONDS = 30 * 86_400;
const REAL_ORDER_STATUSES = ["pending", "processing", "confirmed", "shipped", "delivered", "completed"] as const;

function uniqueIds(ids: readonly string[]): string[] {
    return [...new Set(ids.map((id) => id.trim()).filter((id) => id.length > 0 && id.length <= 180))];
}

function idSet(ids: readonly string[]) {
    return sql`(SELECT CAST(value AS TEXT) FROM json_each(${JSON.stringify(ids)}))`;
}

/**
 * Stored lists written per batch. Sized like RANKING_BATCH_SOURCES: D1 runs a
 * batch serially and a storefront cache miss waits behind it, so one batch
 * should stay under about 200 ms. A cold fill (every slot new, 24 rows a
 * product, their triggers) measured in node:sqlite on 5,000 products
 * (2026-11-13, recommendations-batch-timing.local.test.ts): 40 products 15
 * ms, 80 29 ms, 200 82 ms. 100 keeps half that headroom: both capacities'
 * after-write refresh (5, 40) and rotation (4, 32) store in one call, the
 * the nightly 200 of standard capacity in two.
 */
export const RECOMMENDATION_STORE_BATCH_PRODUCTS = 100;

/** One product's stored list: its changed slots removed, then its ranked rows written. */
export function storedListStatements(db: Database, productId: string, rows: ReadonlyArray<Parameters<typeof recommendationRowReason>[0] & { id: string }>) {
    const entries = JSON.stringify(rows.map((row) => ({ id: row.id, reason: recommendationRowReason(row) })));
    return [
        // Remove only changed slots first: the pair-unique constraint must
        // permit two recommendations swapping positions in the same batch.
        db.delete(productRecommendations).where(and(
            eq(productRecommendations.productId, productId),
            sql`NOT EXISTS (
                SELECT 1 FROM json_each(${entries}) AS entry
                WHERE CAST(entry.key AS INTEGER) = ${productRecommendations.position}
                  AND CAST(json_extract(entry.value, '$.id') AS TEXT) = ${productRecommendations.recommendedProductId}
                  AND CAST(json_extract(entry.value, '$.reason') AS TEXT) = ${productRecommendations.reason}
            )`,
        )),
        db.insert(productRecommendations).select(sql`
            SELECT ${productId}, CAST(entry.key AS INTEGER),
                   CAST(json_extract(entry.value, '$.id') AS TEXT),
                   CAST(json_extract(entry.value, '$.reason') AS TEXT),
                   unixepoch()
            FROM json_each(${entries}) AS entry
            WHERE EXISTS (SELECT 1 FROM ${products} WHERE ${products.id} = ${productId})
              AND EXISTS (
                  SELECT 1 FROM ${products} AS rec_target
                  WHERE rec_target.id = CAST(json_extract(entry.value, '$.id') AS TEXT)
              )
        `).onConflictDoNothing({
            // Slots the delete kept are unchanged: no row, no trigger, no dependency advance.
            target: [productRecommendations.productId, productRecommendations.position],
        }),
    ];
}

/**
 * Recomputes and stores the recommendations of these products: their
 * rankings in two batches per RANKING_BATCH_SOURCES products, then the
 * stored lists, RECOMMENDATION_STORE_BATCH_PRODUCTS a batch (the caller
 * bounds the list). Products that are not
 * public lose their stored rows (their page is not shown).
 */
export async function refreshProductRecommendations(
    db: Database,
    productIds: readonly string[],
): Promise<{ refreshed: number; cleared: number }> {
    const ids = uniqueIds(productIds);
    if (ids.length === 0) return { refreshed: 0, cleared: 0 };
    const publicRows = await db
        .select({ id: productBuyerState.productId })
        .from(productBuyerState)
        .where(and(
            sql`${productBuyerState.productId} IN ${idSet(ids)}`,
            sql`${productBuyerState.isPublic} = 1`,
        ))
        .all();
    const publicIds = new Set(publicRows.map((row) => row.id));
    const hidden = ids.filter((id) => !publicIds.has(id));
    if (hidden.length > 0) {
        await db.delete(productRecommendations)
            .where(sql`${productRecommendations.productId} IN ${idSet(hidden)}`)
            .run();
    }
    const refreshedIds = ids.filter((id) => publicIds.has(id));
    if (refreshedIds.length === 0) return { refreshed: 0, cleared: hidden.length };
    // The rankings, RANKING_BATCH_SOURCES at a time (rankRecommendationLists),
    // then the stored lists, RECOMMENDATION_STORE_BATCH_PRODUCTS a batch.
    const rankings = await rankRecommendationLists(db, refreshedIds.map((id) => [id]), STORED_RECOMMENDATION_LIMIT);
    for (let start = 0; start < refreshedIds.length; start += RECOMMENDATION_STORE_BATCH_PRODUCTS) {
        const chunk = refreshedIds.slice(start, start + RECOMMENDATION_STORE_BATCH_PRODUCTS);
        await safeBatch(db, chunk.flatMap((productId, index) =>
            storedListStatements(db, productId, rankings[start + index]!.rows)) as never);
    }
    return { refreshed: refreshedIds.length, cleared: hidden.length };
}

/**
 * Who to refresh after the given products change: themselves, the products
 * whose stored lists name them, and the newest public products of their
 * published categories. Bounded to about 24 products per written product.
 */
export async function recommendationRefreshTargets(
    db: Database,
    productIds: readonly string[],
): Promise<string[]> {
    const ids = uniqueIds(productIds).slice(0, 90);
    if (ids.length === 0) return [];
    const [reverse, peers] = await Promise.all([
        db.select({ id: productRecommendations.productId })
            .from(productRecommendations)
            .where(sql`${productRecommendations.recommendedProductId} IN ${idSet(ids)}`)
            .limit(RECOMMENDATION_REVERSE_PEERS * ids.length)
            .all(),
        db.select({ id: productBuyerState.productId })
            .from(productBuyerState)
            .where(and(
                sql`${productBuyerState.isPublic} = 1`,
                sql`${productBuyerState.categoryId} IN (
                    SELECT written.category_id FROM ${products} AS written
                    WHERE written.id IN ${idSet(ids)} AND written.category_id IS NOT NULL
                )`,
            ))
            .orderBy(desc(productBuyerState.productCreatedAt), asc(productBuyerState.productId))
            .limit(RECOMMENDATION_CATEGORY_PEERS * ids.length)
            .all(),
    ]);
    return uniqueIds([...ids, ...reverse.map((row) => row.id), ...peers.map((row) => row.id)]);
}

/**
 * The nightly refresh set: public products sold since `soldSince` (their
 * co-purchases changed), then the public products whose stored lists are
 * oldest or missing, up to `limit` in all.
 */
/** Public products with a real order line since `soldSince` (new co-purchases), at most `limit`. */
export async function recentlySoldPublicProducts(
    db: Database,
    input: { soldSince: number; limit: number },
): Promise<string[]> {
    const limit = Math.max(0, Math.trunc(input.limit));
    if (limit === 0) return [];
    // The order/product projection holds exactly the live, real orders' pairs.
    const sold = await db
        .selectDistinct({ id: recommendationOrderProducts.productId })
        .from(recommendationOrderProducts)
        .innerJoin(productBuyerState, eq(productBuyerState.productId, recommendationOrderProducts.productId))
        .where(and(
            gte(recommendationOrderProducts.createdAt, sql`${input.soldSince}`),
            sql`${productBuyerState.isPublic} = 1`,
        ))
        .limit(limit)
        .all();
    return uniqueIds(sold.map((row) => row.id ?? ""));
}

/**
 * The next `limit` public products after `after` in id order, wrapping to the
 * start, and the cursor to save: every public product is visited once per
 * lap whatever its lists' age. Two indexed reads at most.
 */
/** Up to `limit` public products after `after` (null: from the start), in id order; fewer means the lap is done. */
export async function recommendationRotationBatch(
    db: Database,
    input: { after: string | null; limit: number },
): Promise<string[]> {
    const limit = Math.max(0, Math.trunc(input.limit));
    if (limit === 0) return [];
    const rows = await db
        .select({ id: productBuyerState.productId })
        .from(productBuyerState)
        .where(and(
            sql`${productBuyerState.isPublic} = 1`,
            input.after === null ? undefined : gt(productBuyerState.productId, input.after),
        ))
        .orderBy(asc(productBuyerState.productId))
        .limit(limit)
        .all();
    return rows.map((row) => row.id);
}

/**
 * Units sold per product in the last 30 days, from real orders (placed and
 * kept: not cancelled, refunded, returned or unfinished), each line net of
 * its units in accepted return cases (approved, receiving or completed, as
 * the sales reports count returns; a line returned in full counts nothing).
 * A store kit sells as its items' lines: the items keep their units, and the
 * kit's own product is credited with the kits sold, read from its anchor
 * line's frozen `_bundle` entry (net units over its share per kit; a split
 * anchor's lines count the kit once, by the fewest whole kits they hold).
 * Units, not orders: a buyer who takes three takes three off the shelf.
 *
 * One batch reconciles the table. The upsert stamps every product sold in
 * the window with this refresh's time (unchanged projections only refresh
 * their timestamp), so the rows it did not stamp are the products that no
 * longer sold: the delete reads the stats table alone, never each product's
 * line history.
 */
export async function refreshProductSalesStats(db: Database): Promise<{ products: number }> {
    // Both reconciliation statements use the same database time, including
    // when an order reaches the 30-day boundary between their executions.
    // The stamp is also later than every earlier refresh's, so a second
    // refresh within one second still tells its rows from the last one's.
    const [clock] = await db.select({
        now: sql<number>`unixepoch()`,
        last: sql<number | null>`(SELECT max(${productSalesStats.computedAt}) FROM ${productSalesStats})`,
    }).from(sql`(SELECT 1) AS refresh_clock`).all();
    const refreshAt = Math.max(Number(clock!.now), Number(clock!.last ?? 0) + 1);
    const statuses = sql.join(REAL_ORDER_STATUSES.map((status) => sql`${status}`), sql`, `);
    // The window's kept lines (`units`: net of accepted returns) with `columns`.
    const windowLines = (columns: SQL, join: SQL = sql``, where: SQL = sql``) => sql`
                SELECT ${columns}, sales_line.quantity - COALESCE((
                    SELECT SUM(returned_line.approved_quantity)
                    FROM ${orderReturnLines} AS returned_line
                    INNER JOIN ${orderReturns} AS returned_case ON returned_case.id = returned_line.return_id
                    WHERE returned_line.order_id = sales_order.id
                      AND returned_line.order_item_id = sales_line.id
                      AND returned_case.status IN ('approved', 'receiving', 'completed')
                ), 0) AS units
                FROM ${orders} AS sales_order
                INNER JOIN ${orderItems} AS sales_line ON sales_line.order_id = sales_order.id
                ${join}
                WHERE sales_order.status IN (${statuses})
                  AND sales_order.deleted_at IS NULL
                  AND sales_order.created_at >= ${refreshAt - SALES_WINDOW_SECONDS}
                  AND sales_line.quantity > 0
                  ${where}`;
    const results = await safeBatch(db, [
        db.insert(productSalesStats).select(sql`
            SELECT credited.product_id, SUM(credited.units), ${refreshAt}
            FROM (
                SELECT kept_line.product_id AS product_id, kept_line.units AS units
                FROM (${windowLines(sql`sales_line.product_id AS product_id`)}) AS kept_line
                UNION ALL
                SELECT kit_sale.product_id, kit_sale.kits FROM (
                    SELECT kit_line.product_id AS product_id, MIN(kit_line.units / kit_line.per_unit) AS kits
                    FROM (${windowLines(sql`
                        CAST(json_extract(kit_entry.value, '$.bundle.kit.productId') AS TEXT) AS product_id,
                        sales_order.id AS order_id,
                        CAST(json_extract(kit_entry.value, '$.bundle.id') AS TEXT) AS bundle_id,
                        CAST(json_extract(kit_entry.value, '$.bundle.perUnit') AS INTEGER) AS per_unit`, sql`
                        CROSS JOIN json_each(sales_line.properties) AS kit_entry`, sql`
                        AND sales_line.properties LIKE '%"kind":"kit"%'
                        AND json_extract(kit_entry.value, '$.key') = '_bundle'
                        AND json_extract(kit_entry.value, '$.bundle.kind') = 'kit'
                        AND json_type(kit_entry.value, '$.bundle.anchor') = 'true'
                        AND CAST(json_extract(kit_entry.value, '$.bundle.perUnit') AS INTEGER) > 0`)}) AS kit_line
                    GROUP BY kit_line.order_id, kit_line.bundle_id, kit_line.product_id
                ) AS kit_sale
            ) AS credited
            WHERE credited.units > 0
              AND EXISTS (SELECT 1 FROM ${products} WHERE ${products.id} = credited.product_id)
            GROUP BY credited.product_id
        `).onConflictDoUpdate({
            target: productSalesStats.productId,
            set: { sold30d: sql`excluded.sold_30d`, computedAt: sql`${refreshAt}` },
        }),
        db.delete(productSalesStats).where(sql`${productSalesStats.computedAt} < ${refreshAt}`),
        db.select({ count: sql<number>`count(*)` }).from(productSalesStats),
    ] as never) as unknown[];
    const [countRow] = (results[2] as Array<{ count: number }> | undefined) ?? [];
    return { products: Number(countRow?.count ?? 0) };
}
