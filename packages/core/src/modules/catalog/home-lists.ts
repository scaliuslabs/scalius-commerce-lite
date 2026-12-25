// Homepage section product lists (newest, on sale, popular, a category),
// planned as statements for the homepage's second D1 batch beside the
// collection reads (storefront/storefront.service.ts): each product
// statement is scoped to the products it returns (the buyer pricing
// projection never ranks the whole catalogue) and carries a media statement
// for exactly the same rows, so cards need no third round trip. The lists
// come from `homeSectionRequests` (@scalius/shared/storefront-theme).
import { NAME_FIELDS, translateRows, translationColumns, type TranslationScope } from "../translations";
import {
    ON_SALE_DISCOUNT_SQL,
    ON_SALE_SKU_ROW_SQL,
    categories,
    productBuyerState,
    products,
} from "@scalius/database/schema";
import type { Database } from "@scalius/database/client";
import type { safeBatch } from "@scalius/database/client";
import { and, asc, desc, eq, inArray, sql, type SQL, type SQLWrapper } from "drizzle-orm";
import type { HomeProductListRequest } from "@scalius/shared/storefront-theme";
import {
  buildBuyerCatalogPricingProjection,
  type ProductMediaProjection,
  type ProductMediaProjectionRow,
  publicProductHasBuyerResolvableSku,
  resolveProductMediaProjectionRows,
  selectProductMediaProjectionRows,
} from "../products";
import { allOf } from "../../utils/all-of";
import { buyerState, publicBuyerStateCondition } from "./buyer-state";
import { categoryScope, declareProductCards, deps } from "./declare-deps";
import { popularPageIds } from "./popular-plan";
import { storeDecimalPlacesFromCode } from "../settings";
import { resolveProductCardFacts, selectProductCardFactRows, type ProductCardFactRow } from "./card-facts";
import { publicCategoryConditions, publishedCategoryIdExists } from "../categories";
import {
    buildCollectionProductSelect,
    resolveProductCards,
    type RawProduct,
    type ResolvedProduct,
} from "./cards";

import type { ProductCardFieldsById } from "./card-fields";

type BatchStatement = Parameters<typeof safeBatch>[1][number];

/**
 * On-sale candidates read per card: the discount marker on the product or a
 * SKU is a superset of "a buyer pays less now" (a discount only on sold-out
 * SKUs does not count), so a few extra newest candidates fill the list.
 */
const ON_SALE_CANDIDATES_PER_CARD = 3;
/** Discounted SKUs read per candidate: an optioned product often has several on sale. */
const ON_SALE_SKUS_PER_CANDIDATE = 4;

export interface HomeProductList {
    key: string;
    products: ResolvedProduct[];
    /** A category list's category (public categories only). */
    category: { id: string; name: string; slug: string; canonicalPath: string | null } | null;
    /** A popular list with nothing sold yet: only the newest products, so it is no "best selling" list. */
    nothingSold?: true;
}

/**
 * What one home list depends on: every product its selection read (`p:`,
 * shown or not: a member the cards drop today, or a candidate the list
 * filters out, is shown tomorrow by a change to that product alone), the
 * images of the cards shown, and the set and order the selection walks.
 *
 * - Newest and category lists take their members from the buyer-state
 *   projection's public newest (or category newest) order: `lm:all` or
 *   `lm:cat:<id>`.
 * - Popular is ordered by the `popular` sales projection dependency, over
 *   public members, then the public newest order (`lm:all`). Each card also declares its own visible sold-count key.
 * - On sale reads a candidate window: which rows are in it (`lo:sale:all`,
 *   advanced by every write to a discount-marked product or live SKU, the
 *   only way a row enters, leaves or moves in it) and each candidate's facts.
 * - Products named by id (a hero slide's) depend on each named product, shown
 *   or not: one that turns public, or changes its price, redraws the page.
 */
function declareHomeProductList(
    source: HomeProductListRequest["source"],
    productIds: readonly string[],
    mediaByProduct: ReadonlyMap<string, ProductMediaProjection[]>,
    memberIds: readonly string[],
): void {
    if (!deps.active()) return;
    declareProductCards(productIds, mediaByProduct);
    if (source.kind === "products") {
        deps.products(source.productIds);
        return;
    }
    if (source.kind === "popular") deps.popular();
    deps.products(memberIds);
    if (source.kind === "category") {
        deps.listMembership(categoryScope(source.categoryId));
        deps.category(source.categoryId);
        return;
    }
    if (source.kind === "on-sale") {
        deps.listOrder("sale", "all");
        return;
    }
    deps.listMembership("all");
}

const newestFirst = () => [desc(products.createdAt), asc(products.id)] as const;

/**
 * The newest discounted products, from the two partial indexes that hold
 * only discounted rows (migration 0083): products with their own discount,
 * and products with a discounted SKU. Each side reads at most its window
 * however large the catalogue and however rare the sale; the predicates are
 * the indexes' own text, so SQLite proves the indexes apply. Every
 * candidate is public (active, not deleted); SKU-side products are reached
 * by id, with the public test written so it cannot drive a walk over every
 * active product. A superset of the list: buyer eligibility and "pays less
 * now" are checked after.
 */
function onSaleCandidates(window: number): SQL {
    return sql`SELECT on_sale.id FROM (
        SELECT sale_product.id AS id, sale_product.created_at AS created_at FROM (
            SELECT id, created_at FROM products
            WHERE is_active = 1 AND deleted_at IS NULL AND ${sql.raw(ON_SALE_DISCOUNT_SQL)}
            ORDER BY created_at DESC, id ASC LIMIT ${window}
        ) AS sale_product
        UNION
        SELECT sale_sku_product.id AS id, sale_sku_product.created_at AS created_at
        FROM products AS sale_sku_product
        WHERE sale_sku_product.id IN (
            SELECT sale_sku.product_id FROM (
                SELECT product_id FROM product_variants WHERE ${sql.raw(ON_SALE_SKU_ROW_SQL)}
                ORDER BY created_at DESC LIMIT ${window * ON_SALE_SKUS_PER_CANDIDATE}
            ) AS sale_sku
        )
          -- Public, written so no index on these columns can drive the walk.
          AND sale_sku_product.is_active <> 0 AND coalesce(sale_sku_product.deleted_at, 0) = 0
    ) AS on_sale ORDER BY on_sale.created_at DESC, on_sale.id ASC LIMIT ${window}`;
}

/**
 * Statements for the product lists (not collections: those go through the
 * collection plan) and how to read them from the batch results.
 */
export function planHomeProductLists(
    db: Database,
    lists: readonly HomeProductListRequest[],
    /** A presence read's language: cards and categories folded in its translations (none at the root). */
    translation: TranslationScope | null = null,
): {
    statements: BatchStatement[];
    productIdQueries: SQLWrapper[];
    /** The statements whose rows are cards (`priceCardRowsInResults`), relative to the plan. */
    productRowSlots: number[];
    /** `presentShopAmount`: a shop-currency fee in the page market's currency (none at the root). */
    resolve(results: readonly unknown[], offset: number, presentShopAmount?: (shopMinor: number) => number, fields?: ProductCardFieldsById): HomeProductList[];
} {
    const statements: BatchStatement[] = [];
    const productIdQueries: SQLWrapper[] = [];
    const slots: Array<{ key: string; rows: number; media: number; facts: number; members: number | null }> = [];
    const categoryIds: string[] = [];

    /**
     * One list: its cards, their media, and the ids its selection read (the
     * members, or the on-sale candidate window), which it depends on.
     */
    const add = (key: string, rows: BatchStatement, ids: SQLWrapper, members: BatchStatement | null) => {
        productIdQueries.push(ids);
        const rowsSlot = statements.push(rows) - 1;
        const mediaSlot = statements.push(selectProductMediaProjectionRows(db, ids)) - 1;
        const factsSlot = statements.push(selectProductCardFactRows(db, ids, translation?.presence ?? null)) - 1;
        // Products named by id depend on the names themselves: no member statement.
        const membersSlot = members ? statements.push(members) - 1 : null;
        slots.push({ key, rows: rowsSlot, media: mediaSlot, facts: factsSlot, members: membersSlot });
    };

    for (const list of lists) {
        const { source, limit } = list;
        if (source.kind === "newest" || source.kind === "category") {
            // The exact products, newest first, from the buyer-state
            // projection (the rows the listing keys advance with): the
            // public-newest (or category-newest) index walk stops after
            // `limit` rows.
            const conditions = source.kind === "category"
                ? [
                    sql`${productBuyerState.isPublic} = 1`,
                    eq(productBuyerState.categoryId, source.categoryId),
                    publishedCategoryIdExists(productBuyerState.categoryId),
                ]
                : [sql`${productBuyerState.isPublic} = 1`];
            if (source.kind === "category") categoryIds.push(source.categoryId);
            const ids = db.select({ id: productBuyerState.productId }).from(productBuyerState).where(and(...conditions))
                .orderBy(desc(productBuyerState.productCreatedAt), asc(productBuyerState.productId)).limit(limit);
            const pricing = buildBuyerCatalogPricingProjection(db, { productScope: inArray(products.id, ids) });
            add(list.key, db.select(buildCollectionProductSelect(pricing, translation)).from(products)
                .innerJoin(pricing, eq(products.id, pricing.productId))
                .where(inArray(products.id, ids))
                .orderBy(...newestFirst()), ids, ids);
        } else if (source.kind === "on-sale") {
            const candidates = sql`${products.id} IN (${onSaleCandidates(limit * ON_SALE_CANDIDATES_PER_CARD)})`;
            const pricing = buildBuyerCatalogPricingProjection(db, { productScope: candidates });
            // Candidates are public already; repeating is_active / deleted_at
            // here would let SQLite walk the public-newest index instead of
            // reading the few candidates by id.
            const onSale = and(candidates, publicProductHasBuyerResolvableSku(), eq(pricing.hasDiscount, 1));
            const ids = db.select({ id: products.id }).from(products)
                .innerJoin(pricing, eq(products.id, pricing.productId))
                .where(onSale).orderBy(...newestFirst()).limit(limit);
            add(list.key, db.select(buildCollectionProductSelect(pricing, translation)).from(products)
                .innerJoin(pricing, eq(products.id, pricing.productId))
                .where(onSale).orderBy(...newestFirst()).limit(limit), ids,
            // The candidate window itself, shown or not: what the list depends on.
            db.select({ id: products.id }).from(products).where(candidates));
        } else if (source.kind === "products") {
            // The products sections name by id (hero slides, hand-picked lists), each read only
            // while it is public, by the buyer-state projection's primary key: a few bound ids, no
            // table walk. All of them are read and `resolve` cuts: a limit here would keep the
            // first in the index, not the first the merchant picked.
            const named = inArray(productBuyerState.productId, source.productIds);
            const ids = db.select({ id: productBuyerState.productId }).from(productBuyerState)
                .where(and(named, sql`${productBuyerState.isPublic} = 1`));
            const pricing = buildBuyerCatalogPricingProjection(db, { productScope: inArray(products.id, ids) });
            add(list.key, db.select(buildCollectionProductSelect(pricing, translation)).from(products)
                .innerJoin(pricing, eq(products.id, pricing.productId))
                .where(inArray(products.id, ids)), ids, null);
        } else if (source.kind === "popular") {
            // The first products of the listing its "View all" opens
            // (`sort=popular`, popular-plan.ts): best selling first, then the
            // newest, so a store's first sales never empty the section. Both
            // index walks stop after `limit` public products.
            const page = popularPageIds({
                conditions: [publicBuyerStateCondition()],
                needsProducts: false,
                rest: (extra, rows) => sql`
                    SELECT ${buyerState.productId} AS page_product_id FROM ${buyerState}
                    WHERE ${allOf([publicBuyerStateCondition(), ...extra])}
                    ORDER BY ${buyerState.productCreatedAt} DESC, ${buyerState.productId}
                    LIMIT ${sql.raw(String(rows))}`,
                boundary: undefined,
                limit: limit - 1,
                offset: 0,
            });
            const popularPage = sql`(${page}) AS popular_page`;
            const id = sql<string>`popular_page.page_product_id`;
            const ids = db.select({ id }).from(popularPage);
            const pricing = buildBuyerCatalogPricingProjection(db, { productScope: inArray(products.id, ids) });
            add(list.key, db.select(buildCollectionProductSelect(pricing, translation)).from(products)
                .innerJoin(pricing, eq(products.id, pricing.productId))
                .where(inArray(products.id, ids)), ids,
            // In the page's order, each with whether it is a best seller: `resolve` reads both.
            db.select({ id, popular: sql<number>`popular_page.popularity_tier` }).from(popularPage));
        }
    }

    const categorySlot = categoryIds.length > 0
        ? statements.push(db.select({
            id: categories.id,
            name: categories.name,
            slug: categories.slug,
            canonicalPath: categories.canonicalPath,
            ...translationColumns(translation, "category", categories.id, { fields: NAME_FIELDS }),
        }).from(categories).where(and(
            sql`${categories.id} IN (SELECT CAST(value AS TEXT) FROM json_each(${JSON.stringify(categoryIds)}))`,
            ...publicCategoryConditions(),
        ))) - 1
        : null;

    return {
        statements,
        productIdQueries,
        productRowSlots: slots.map((slot) => slot.rows),
        resolve(results, offset, presentShopAmount, fields) {
            const categoryRows = categorySlot === null
                ? []
                : translateRows(translation, "category", results[offset + categorySlot] as NonNullable<HomeProductList["category"]>[], NAME_FIELDS);
            const categoryById = new Map(categoryRows.map((row) => [row.id, row]));
            return slots.map(({ key, rows, media, facts, members }) => {
                const { source, limit } = lists.find((list) => list.key === key)!;
                const read = results[offset + rows] as RawProduct[];
                const memberRows = members === null ? [] : results[offset + members] as Array<{ id: string; popular?: number }>;
                // Read by id: the order is the merchant's, or the popular page's.
                const orderedIds = source.kind === "products" ? source.productIds
                    : source.kind === "popular" ? memberRows.map((row) => row.id) : null;
                const productRows = orderedIds
                    ? orderedIds.flatMap((id) => read.find((row) => row.id === id) ?? []).slice(0, limit)
                    : read;
                const mediaByProduct = resolveProductMediaProjectionRows(results[offset + media] as ProductMediaProjectionRow[]);
                // Every media row read is resolved (a storage key that stops
                // being valid fails the read), shown or not: its card keys.
                declareProductCards(mediaByProduct.keys(), mediaByProduct);
                const cards = resolveProductCards(
                    productRows,
                    mediaByProduct,
                    resolveProductCardFacts(
                        results[offset + facts] as ProductCardFactRow[],
                        storeDecimalPlacesFromCode(productRows[0]?.storeCurrencyCode),
                        new Set(productRows.filter((row) => row.freeDelivery).map((row) => row.id)),
                        presentShopAmount,
                    ),
                    translation,
                    fields,
                );
                declareHomeProductList(source, productRows.map((row) => row.id), mediaByProduct, memberRows.map((row) => row.id));
                const category = source.kind === "category" ? categoryById.get(source.categoryId) ?? null : null;
                return {
                    key,
                    // A category that is no longer public shows nothing.
                    products: source.kind === "category" && !category
                        ? []
                        : productRows.flatMap((row) => cards.get(row.id) ?? []),
                    category,
                    ...(source.kind === "popular" && !memberRows.some((row) => Number(row.popular) === 1) ? { nothingSold: true as const } : {}),
                };
            });
        },
    };
}
