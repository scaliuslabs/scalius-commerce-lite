// Dashboard product reads: list, picker lookups, detail and stats.
import { withSkuCustoms } from "@scalius/shared/sku-customs";
import { listCountCap } from "@scalius/shared/pagination";
import {
    products,
    categories,
    brands,
    productVariants,
    productVariantOptionValues,
    productOptionDefinitions,
    productOptionValues,
    productMedia,
    productRichContent,
    productAttributeValues,
    inventoryMovements,
} from "@scalius/database/schema";
import { and, getTableColumns, sql, eq, asc, inArray, isNull, ne, not, or, type SQL, type SQLWrapper } from "drizzle-orm";
import type { CursorValueKind } from "@scalius/shared/pagination";
import { filterNull, inJsonArray } from "../../utils/in-json-array";
import {
    COUNT_PROBE_COLUMN,
    cappedCountQuery,
    cappedPagination,
    planKeysetPage,
} from "../../utils/keyset";
import { BULK_MATCHING_SLICE, matchingSliceCondition, nextMatchingCursor } from "../../utils/bulk-matching";
import { searchBestFirst, searchKeyColumn, searchKeys, searchRank } from "../../search";
import { listTotal, planListRead, setIsSmall } from "../../utils/list-lead";
import { ValidationError } from "@scalius/core/errors";
import {
  buildBuyerCatalogPricingProjection,
  type BuyerPriceRange,
  buyerPriceRangeColumns,
  loadProductMediaProjections,
  loadProductOptions,
  loadProductVariantSelectedOptions,
  presentBuyerPriceRange,
  presentCatalogPrice,
  type ProductMediaProjection,
  type ProductMediaProjectionRow,
  productVariantBarcodeIdentityEquals,
  type ProductWithDetails,
  kitUnitsSql,
  parsePublishedChannelIds,
  productPublishedToChannelSql,
  publishedChannelIdsSql,
  readStoredCustomization,
  readStoreDecimalPlaces,
  resolveProductImageRepresentation,
  resolveProductMediaProjectionRows,
  selectProductMediaProjectionRows,
} from "../products";
import { safeBatch, type Database } from "@scalius/database/client";
import { bpsToPercent, fromMinor } from "@scalius/shared/money";
import { unixToDate } from "@scalius/shared/timestamps";
import { getBarcodeIdentityKey } from "@scalius/shared/barcode-identity";
import { qualifiedColumn } from "../../utils/qualified-column";

function requireProductTimestamp(
    value: Date | number | string | null | undefined,
    field: string,
): Date {
    const date = unixToDate(value);
    if (!date) {
        throw new ValidationError(`Product ${field} is invalid.`);
    }
    return date;
}

// ─────────────────────────────────────────
// Admin read queries
// ─────────────────────────────────────────

type ProductListSort = "name" | "price" | "category" | "createdAt" | "updatedAt";

/**
 * The sorts the list walks by keyset: the sort column as the ORDER BY
 * compares it, and its cursor value type. A product with no category sorts
 * as NULL (first ascending, last descending).
 */
const PRODUCT_KEYSET_SORTS = {
    name: { column: products.name, kind: "text", nullable: false },
    price: { column: products.priceMinor, kind: "number", nullable: false },
    category: { column: categories.name, kind: "text", nullable: true },
    createdAt: { column: products.createdAt, kind: "number", nullable: false },
    updatedAt: { column: products.updatedAt, kind: "number", nullable: false },
} as const satisfies Record<ProductListSort, { column: SQLWrapper; kind: CursorValueKind; nullable: boolean }>;

/** The filters of the dashboard's product list, shared by the list and its "all matching" bulk actions. */
export interface ProductListFilter {
    search?: string;
    categoryId?: string;
    showTrashed?: boolean;
    status?: "active" | "draft";
    salesChannelId?: string;
    salesChannelState?: "published" | "unpublished";
    /** An app column filter (plugins/list-columns.ts): an indexed match on the app's records. */
    appCondition?: SQL;
    /** Read the search's matches first (`productListLeads`). */
    leadWithMatches?: boolean;
}

/**
 * The keys (`searchKeyColumn`) of the products a search finds: a word of the
 * product, a word of one of its live SKUs, or a SKU's exact barcode. Index
 * lookups only, never a probe of every product's SKUs.
 */
function productSearchKeys(db: Database, search: string): SQL | undefined {
    const key = sql.raw(searchKeyColumn(db));
    const sources: SQL[] = [];
    const productKeys = searchKeys(db, "products", search);
    const variantKeys = searchKeys(db, "product_variants", search);
    if (productKeys) sources.push(productKeys);
    if (variantKeys) {
        // On D1 the index drives, so a LIMIT stops it too; `IN` would list every match first.
        const matched = searchKeyColumn(db) === "rowid"
            ? { from: sql`(SELECT NULL AS sku_key WHERE 1 = 0 UNION ALL ${variantKeys}) AS sku_match CROSS JOIN ${productVariants}`, where: sql`${productVariants}.rowid = sku_match.sku_key` }
            : { from: sql`${productVariants}`, where: sql`${productVariants}.${key} IN (${variantKeys})` };
        sources.push(sql`SELECT matched_product.${key} FROM ${matched.from}
            INNER JOIN ${products} AS matched_product ON matched_product.id = ${productVariants.productId}
            WHERE ${matched.where} AND ${productVariants.deletedAt} IS NULL`);
    }
    const barcodeKey = getBarcodeIdentityKey(search);
    if (barcodeKey) {
        sources.push(sql`SELECT matched_product.${key} FROM ${productVariants}
            INNER JOIN ${products} AS matched_product ON matched_product.id = ${productVariants.productId}
            WHERE ${productVariantBarcodeIdentityEquals(barcodeKey)} AND ${productVariants.deletedAt} IS NULL`);
    }
    // UNION would build the whole set before a LIMIT stops it; a key may repeat.
    return sources.length > 0 ? sql.join(sources, sql` UNION ALL `) : undefined;
}

/** Whether the list should read the search's matches first: they are few (`utils/list-lead.ts`). */
export async function productListLeads(db: Database, filter: Pick<ProductListFilter, "search">): Promise<boolean> {
    const search = filter.search?.trim();
    const keys = search ? productSearchKeys(db, search) : undefined;
    return keys ? setIsSmall(db, keys) : false;
}

/**
 * Of the first `LIST_LEAD_LIMIT` matches of a common word, how many the
 * list's other filters must keep for `commonWordProducts`: with fewer, the
 * index would be read to its end to fill a page. It goes by the search, never
 * by the page, so every page of one search comes from the same order.
 */
const COMMON_WORD_KEPT = 20;

/**
 * The first `need` products of a search too common to read whole, fewer when
 * there are no more: the products whose words match, best first, then those
 * found by a code alone (the exact barcode, then a SKU, oldest first). D1's
 * index hands both over in that order and is read until the page is full.
 * Null where the provider's index cannot (`searchBestFirst`).
 */
async function commonWordProducts(db: Database, search: string, conditions: SQL[], need: number): Promise<string[] | null> {
    const words = searchBestFirst(db, "products", search, { weights: [1, 1] });
    const codes = searchBestFirst(db, "product_variants", search, { weights: [1] });
    if (!words || !codes) return null;
    const byWord = (await db.select({ id: products.id }).from(sql`${words.from}`).crossJoin(products)
        .where(and(words.where, sql`products.rowid = best_match.rowid`, ...conditions))
        .orderBy(sql`best_match.rank`).limit(need)).map(({ id }) => id);
    if (byWord.length === need) return byWord;

    const others = [sql`${products.id} = ${productVariants.productId}`, sql`+${productVariants.deletedAt} IS NULL`,
        sql`${products.id} NOT IN (SELECT CAST(value AS TEXT) FROM json_each(${JSON.stringify(byWord)}))`, ...conditions];
    const barcode = getBarcodeIdentityKey(search);
    // CROSS JOIN keeps the index outer, so DISTINCT meets its rows in order and LIMIT stops the read.
    const bySku = db.selectDistinct({ id: products.id }).from(sql`${codes.from}`).crossJoin(productVariants).crossJoin(products)
        .where(and(codes.where, sql`product_variants.rowid = best_match.rowid`, ...others))
        .orderBy(sql`best_match.rowid`).limit(need - byWord.length);
    const byBarcode = barcode === null ? [] : await db.selectDistinct({ id: products.id }).from(productVariants).crossJoin(products)
        .where(and(productVariantBarcodeIdentityEquals(barcode), ...others)).orderBy(products.id);
    return [...new Set([...byWord, ...byBarcode.map(({ id }) => id), ...(await bySku).map(({ id }) => id)])].slice(0, need);
}

/**
 * The list's WHERE conditions and, for a text search, its relevance order:
 * each product match's FTS5 rank (`product_rank`, read once as a derived
 * table the list left-joins; products matched only through a SKU rank last).
 * The same conditions pick the rows of an "all matching" bulk action, so it
 * acts on exactly what the list shows.
 */
export function productListConditions(db: Database, filter: ProductListFilter): { conditions: SQL[]; rankExpression: SQL | undefined; rankJoin: { join: SQL; on: SQL } | undefined } {
    const {
        search,
        categoryId,
        showTrashed = false,
        status,
        salesChannelId,
        salesChannelState = "published",
    } = filter;
    const whereConditions: SQL[] = filter.appCondition ? [filter.appCondition] : [];

    // The list indexes start with `deleted_at`: the unary `+` keeps SQLite
    // off them when the list reads the search's matches first.
    const deletedAt = filter.leadWithMatches ? sql`+${products.deletedAt}` : sql`${products.deletedAt}`;
    if (showTrashed) {
        whereConditions.push(sql`${deletedAt} IS NOT NULL`);
    } else {
        whereConditions.push(sql`${deletedAt} IS NULL`);
    }
    if (status) {
        whereConditions.push(eq(products.isActive, status === "active"));
    }

    let rankExpression: SQL | undefined;
    let rankJoin: { join: SQL; on: SQL } | undefined;
    const searchKeySet = search ? productSearchKeys(db, search) : undefined;
    if (search && searchKeySet) {
        whereConditions.push(sql`products.${sql.raw(searchKeyColumn(db))} IN (${searchKeySet})`);
        const rank = searchRank(db, "products", search, { alias: "product_rank" });
        if (rank) {
            rankExpression = sql`${rank.score} ASC`;
            rankJoin = rank.join && { join: rank.join.table, on: rank.join.on };
        }
    }

    if (categoryId) {
        whereConditions.push(eq(products.categoryId, categoryId));
    }
    if (salesChannelId) {
        // One primary-key probe per row (MARKETS-DESIGN D6).
        const published = productPublishedToChannelSql(sql`${products.id}`, salesChannelId);
        whereConditions.push(salesChannelState === "published" ? published : sql`NOT ${published}`);
    }

    return { conditions: whereConditions, rankExpression, rankJoin };
}

/**
 * One slice of an "all matching" bulk action (`utils/bulk-matching.ts`): the
 * next `limit` products the list's filter matches after `cursor`, in id
 * order, with the revision each write claims.
 */
export async function listMatchingProductClaims(
    db: Database,
    filter: ProductListFilter,
    cursor: string | undefined,
    limit: number = BULK_MATCHING_SLICE,
): Promise<{ claims: Array<{ id: string; expectedAggregateRevision: number }>; next: string | null }> {
    const { conditions } = productListConditions(db, { ...filter, leadWithMatches: await productListLeads(db, filter) });
    const after = matchingSliceCondition(products.id, cursor);
    const rows = await db
        .select({ id: products.id, aggregateRevision: products.aggregateRevision })
        .from(products)
        .where(and(...conditions, ...(after ? [after] : [])))
        .orderBy(asc(products.id))
        .limit(limit);
    return {
        claims: rows.map((row) => ({ id: row.id, expectedAggregateRevision: row.aggregateRevision })),
        next: nextMatchingCursor(rows, limit),
    };
}

/**
 * Returns a paginated, searchable list of products for the admin dashboard.
 * Includes variant counts, image counts, and primary image URLs.
 */
/** Some SKUs carry a discount of their own and the others are sold at full price (a product's discount covers every SKU). */
function onSaleInPart(
    product: { discountBps: number | null; discountAmountMinor: number | null },
    skus: { count: number; discountedCount: number } | undefined,
): boolean {
    if (!skus || Number(product.discountBps) > 0 || Number(product.discountAmountMinor) > 0) return false;
    return Number(skus.discountedCount) > 0 && Number(skus.discountedCount) < Number(skus.count);
}

export async function listProducts(db: Database, options: {
    search?: string;
    categoryId?: string;
    page?: number;
    limit?: number;
    /** Rows after this cursor (`pageInfo.endCursor`); excludes `before` and `page` beyond 1. */
    after?: string;
    /** Rows before this cursor (`pageInfo.startCursor`). */
    before?: string;
    showTrashed?: boolean;
    /** "active" = sold on the storefront, "draft" = hidden. */
    status?: "active" | "draft";
    sort?: ProductListSort;
    order?: "asc" | "desc";
    /** Agent summaries omit large text/media projections before they leave SQL. */
    agentSummary?: boolean;
    /** Compact dashboard lists can omit rich text while preserving the default API contract. */
    includeDescription?: boolean;
    /** Only products published (`published`, the default) or not published (`unpublished`) to this sales channel. */
    salesChannelId?: string;
    salesChannelState?: "published" | "unpublished";
    /** An app column filter (plugins/list-columns.ts): an indexed match on the app's records. */
    appCondition?: SQL;
}) {
    const {
        search,
        categoryId,
        page = 1,
        limit = 10,
        after,
        before,
        showTrashed = false,
        status,
        sort = "updatedAt",
        order = "desc",
        agentSummary = false,
        includeDescription = true,
        salesChannelId,
        salesChannelState = "published",
    } = options;

    const filter: ProductListFilter = { categoryId, showTrashed, status, salesChannelId, salesChannelState, appCondition: options.appCondition };
    const searched = search ? productSearchKeys(db, search) : undefined;
    const key = sql.raw(searchKeyColumn(db));
    const read = await planListRead(db, {
        table: sql`products`,
        conditions: (named) => productListConditions(db, { ...filter, leadWithMatches: named }).conditions,
        sets: searched ? [{ key: sql`products.${key}`, keys: searched }] : [],
    });
    const whereClause = read.where;
    const { rankExpression, rankJoin } = productListConditions(db, { search });

    // A text search is ordered by relevance (computed per row), so it pages by
    // position inside the first matches; every other sort walks by keyset.
    const keysetSpec = PRODUCT_KEYSET_SORTS[sort] ?? PRODUCT_KEYSET_SORTS.updatedAt;
    const plan = planKeysetPage({ page, limit, after, before }, {
        sort: rankExpression ? "relevance" : sort,
        order: { column: keysetSpec.column, id: products.id, direction: order, nullable: keysetSpec.nullable },
        kind: keysetSpec.kind,
        // Equal ranks in the index's own order, so a page reads the same whichever way it is found.
        ranked: rankExpression ? [rankExpression, sql`products.${key} asc`] : undefined,
    });

    // The page's ids first, from the sort index; the wide row and its
    // channels are then read for those ids only.
    const pageKeysBase = db
        .select({ id: products.id })
        .from(products)
        .leftJoin(categories, eq(categories.id, products.categoryId))
        .$dynamic();
    const pageKeys = (rankJoin ? pageKeysBase.leftJoin(rankJoin.join, rankJoin.on) : pageKeysBase)
        .where(plan.pageWhere(whereClause))
        .orderBy(...plan.orderBy)
        .limit(plan.fetchLimit)
        .offset(plan.offset);

    const productResultsBase = db
        .select({
            id: products.id,
            name: products.name,
            slug: products.slug,
            priceMinor: products.priceMinor,
            description: includeDescription
                ? products.description
                : sql<string | null>`NULL`,
            isActive: products.isActive,
            discountBps: products.discountBps,
            discountType: products.discountType,
            discountAmountMinor: products.discountAmountMinor,
            freeDelivery: products.freeDelivery,
            shippingProfileId: products.shippingProfileId,
            aggregateRevision: products.aggregateRevision,
            createdAt: sql<number>`CAST(${products.createdAt} AS INTEGER)`,
            updatedAt: sql<number>`CAST(${products.updatedAt} AS INTEGER)`,
            deletedAt: sql<number>`CAST(${products.deletedAt} AS INTEGER)`,
            categoryName: sql<string>`${categories.name}`.as("categoryName"),
            salesChannelIds: publishedChannelIdsSql(sql`${products.id}`).as("sales_channel_ids"),
            // The sort column as stored: a cursor compares what the ORDER BY compared.
            keysetValue: sql<number | string | null>`${keysetSpec.column}`.as("keyset_value"),
        })
        .from(products)
        .leftJoin(categories, eq(categories.id, products.categoryId))
        .$dynamic();
    const found = rankExpression && read.lead && !read.lead.first && read.lead.matching >= COMMON_WORD_KEPT
        ? await commonWordProducts(db, search!, productListConditions(db, { ...filter, leadWithMatches: true }).conditions, plan.offset + plan.fetchLimit)
        : null;
    const foundPage = found?.slice(plan.offset);
    const productResultsQuery = foundPage
        ? productResultsBase.where(inJsonArray(products.id, foundPage))
        : (rankJoin ? productResultsBase.leftJoin(rankJoin.join, rankJoin.on) : productResultsBase)
            .where(inArray(products.id, pageKeys))
            .orderBy(...plan.orderBy);

    // The total stops at `listCountCap`; a cursor page also counts the rows
    // leading up to it for its "51-100 of 1,000+". Indexes hold the live
    // products in each sort's order but the category's, and by status.
    const every = !(search?.trim() || categoryId || showTrashed || salesChannelId || options.appCondition);
    const totalCap = listCountCap(every);
    const positionCap = listCountCap(every && !status && (sort === "updatedAt" || sort === "name" || sort === "price"));
    const positionWhere = plan.positionWhere(whereClause);
    const statements: unknown[] = [
        productResultsQuery,
        ...(read.lead ? [] : [cappedCountQuery(db, db.select(COUNT_PROBE_COLUMN).from(products).where(whereClause).$dynamic(), totalCap)]),
    ];
    if (positionWhere) {
        // A `category` position compares the joined category name.
        statements.push(cappedCountQuery(db, db.select(COUNT_PROBE_COLUMN).from(products)
            .leftJoin(categories, eq(categories.id, products.categoryId)).where(positionWhere).$dynamic(), positionCap));
    }
    const [batchResult, decimalPlaces] = await Promise.all([
        // eslint-disable-next-line @typescript-eslint/no-explicit-any -- Drizzle D1 batch typing limitation
        db.batch(statements as any) as Promise<any>,
        readStoreDecimalPlaces(db),
    ]);
    const fetched = batchResult[0] as Awaited<typeof productResultsQuery>;
    if (foundPage) fetched.sort((left, right) => foundPage.indexOf(left.id) - foundPage.indexOf(right.id));
    const { rows: productResults, pageInfo, pageStart } = plan.finish(
        fetched,
        positionWhere ? batchResult.at(-1)?.[0]?.count : undefined,
        positionCap,
    );
    const total = listTotal(read.lead, {
        counted: read.lead ? undefined : Number(batchResult[1]?.[0]?.count ?? 0),
        walked: null,
        page: { start: pageStart, rows: productResults.length, more: pageInfo.hasNextPage },
    });
    const pagination = cappedPagination(total.counted, pageStart, limit, { ...total, cap: totalCap });

    if (productResults.length === 0) {
        return { products: [], pagination, pageInfo };
    }

    const productIds: string[] = productResults.map((p) => p.id);
    const productIdSet = JSON.stringify(productIds);
    // Buyer pricing for this page only: joined into the page query, the
    // projection ranked every SKU in the store to price ten rows.
    const pagePricing = buildBuyerCatalogPricingProjection(db, {
        productScope: sql`${products.id} IN (SELECT CAST(value AS TEXT) FROM json_each(${productIdSet}))`,
    });

    // A bundle keeps no stock of its own: what it can sell is what its items allow.
    const bundleUnits = kitUnitsSql(sql`${productVariants.id}`);
    const enrichmentResults = await safeBatch(db, [
        db
            .select({
                productId: productVariants.productId,
                count: sql<number>`count(${productVariants.id})`,
                trackedCount: sql<number>`sum(CASE WHEN ${productVariants.trackInventory} = 1 THEN 1 ELSE 0 END)`,
                onHand: sql<number>`sum(CASE WHEN ${productVariants.trackInventory} = 1 THEN ${productVariants.stock} ELSE 0 END)`,
                limitedCount: sql<number>`sum(CASE WHEN ${productVariants.trackInventory} = 1 OR ${bundleUnits} >= 0 THEN 1 ELSE 0 END)`,
                available: sql<number>`sum(CASE WHEN ${productVariants.trackInventory} = 0 THEN MAX(COALESCE(${bundleUnits}, 0), 0) WHEN ${productVariants.stock} > ${productVariants.reservedStock} THEN ${productVariants.stock} - ${productVariants.reservedStock} ELSE 0 END)`,
                discountedCount: sql<number>`sum(CASE WHEN ${productVariants.discountBps} > 0 OR ${productVariants.discountAmountMinor} > 0 THEN 1 ELSE 0 END)`,
            })
            .from(productVariants)
            .where(
                sql`${productVariants.productId} IN (
                    SELECT CAST(value AS TEXT) FROM json_each(${productIdSet})
                ) AND +${productVariants.deletedAt} IS NULL`,
            )
            .groupBy(productVariants.productId),
        // Trash only: SKUs with stock history keep a product from permanent delete.
        db
            .selectDistinct({ productId: productVariants.productId })
            .from(productVariants)
            .where(sql`${showTrashed ? sql`1` : sql`0`} = 1 AND ${productVariants.productId} IN (
                SELECT CAST(value AS TEXT) FROM json_each(${productIdSet})
            ) AND EXISTS (SELECT 1 FROM ${inventoryMovements} WHERE ${inventoryMovements.variantId} = ${productVariants.id})`),
        db
            .select({
                productId: productMedia.productId,
                count: sql<number>`count(${productMedia.id})`,
            })
            .from(productMedia)
            .where(sql`${productMedia.productId} IN (
                SELECT CAST(value AS TEXT) FROM json_each(${productIdSet})
            )`)
            .groupBy(productMedia.productId),
        db
            .select({
                productId: productVariants.productId,
                sku: productVariants.sku,
            })
            .from(productVariants)
            .where(
                sql`${productVariants.productId} IN (
                    SELECT CAST(value AS TEXT) FROM json_each(${productIdSet})
                ) AND +${productVariants.deletedAt} IS NULL`,
            )
            .orderBy(productVariants.productId, asc(productVariants.createdAt)),
        selectProductMediaProjectionRows(db, agentSummary ? [] : productIds),
        db.select({ productId: pagePricing.productId, ...buyerPriceRangeColumns(pagePricing) }).from(pagePricing),
    ]);
    type VariantSummaryRow = { productId: string; count: number; trackedCount: number; onHand: number; limitedCount: number; available: number; discountedCount: number };
    const variantCounts = enrichmentResults[0] as VariantSummaryRow[];
    const productsWithStockHistory = new Set((enrichmentResults[1] as { productId: string }[]).map((row) => row.productId));
    const mediaCounts = enrichmentResults[2] as { productId: string; count: number }[];
    const productSkus = enrichmentResults[3] as { productId: string; sku: string }[];
    const mediaProjectionRows = enrichmentResults[4] as ProductMediaProjectionRow[];
    type PageSkuPricing = { productId: string; buyerFromMinor: number | null; buyerToMinor: number | null; buyerBaseMinor: number | null };
    const pricingByProduct = new Map((enrichmentResults[5] as PageSkuPricing[]).map((row) => [row.productId, row]));
    const mediaByProduct = agentSummary
        ? new Map<string, ProductMediaProjection[]>()
        : resolveProductMediaProjectionRows(mediaProjectionRows);

    const variantSummaryMap = new Map(variantCounts.map((row) => [row.productId, row]));

    const mediaCountMap = new Map<string, number>(
        mediaCounts.map((ic: { productId: string; count: number }) => [ic.productId, ic.count]),
    );

    const primaryImageMap = new Map<string, string>(
        productIds.flatMap((productId) => {
            const representation = resolveProductImageRepresentation(mediaByProduct.get(productId) ?? []);
            return representation ? [[productId, representation.url] as const] : [];
        }),
    );

    const skuMap = new Map<string, string>();
    productSkus.forEach((item: { productId: string; sku: string }) => {
        if (!skuMap.has(item.productId)) {
            skuMap.set(item.productId, item.sku);
        }
    });

    const combinedProducts = productResults.map((product) => {
        const price = presentCatalogPrice(product, decimalPlaces);
        return {
        id: product.id,
        name: product.name,
        slug: product.slug,
        price: price.price,
        priceRange: presentBuyerPriceRange(
            pricingByProduct.get(product.id) ?? { buyerFromMinor: null, buyerToMinor: null, buyerBaseMinor: null },
            decimalPlaces,
        ),
        description: product.description,
        isActive: product.isActive,
        discountPercentage: price.discountPercentage,
        discountType: product.discountType || "percentage",
        discountAmount: price.discountAmount,
        freeDelivery: product.freeDelivery,
        shippingProfileId: product.shippingProfileId ?? null,
        aggregateRevision: product.aggregateRevision,
        createdAt: requireProductTimestamp(product.createdAt, "created timestamp"),
        updatedAt: requireProductTimestamp(product.updatedAt, "updated timestamp"),
        category: {
            // Empty without a category: the dashboard words it in its own language.
            name: product.categoryName ?? "",
        },
        variantCount: Number(variantSummaryMap.get(product.id)?.count ?? 0),
        /** Tracked on-hand units across live SKUs; null when no SKU tracks quantity. */
        onHand: Number(variantSummaryMap.get(product.id)?.trackedCount ?? 0) > 0
            ? Number(variantSummaryMap.get(product.id)?.onHand ?? 0)
            : null,
        /** What the SKUs can still sell (on hand minus open orders, never below 0 per SKU; a bundle's from its items); null when nothing limits it. */
        available: Number(variantSummaryMap.get(product.id)?.limitedCount ?? 0) > 0
            ? Number(variantSummaryMap.get(product.id)?.available ?? 0)
            : null,
        /** Some SKUs are on sale and others are not, so one price can't say it. */
        hasVariantDiscount: onSaleInPart(product, variantSummaryMap.get(product.id)),
        /** Trash only: stock history keeps this product from permanent delete. */
        hasStockHistory: productsWithStockHistory.has(product.id),
        mediaCount: mediaCountMap.get(product.id) || 0,
        primaryImage: primaryImageMap.get(product.id) || null,
        sku: skuMap.get(product.id) || undefined,
        salesChannelIds: parsePublishedChannelIds(product.salesChannelIds),
        };
    });

    return {
        products: combinedProducts,
        pagination,
        pageInfo,
    };
}

/**
 * Bounded operation projection for MCP/CLI product discovery. Rich text and
 * media URLs stay behind the section/detail operations, so a page cannot echo
 * merchant-authored 100k fields into a 64 KiB structured result.
 */
export async function listProductAgentSummaries(db: Database, options: {
    search?: string;
    categoryId?: string;
    page?: number;
    limit?: number;
    after?: string;
    before?: string;
    showTrashed?: boolean;
    sort?: ProductListSort;
    order?: "asc" | "desc";
}) {
    const result = await listProducts(db, { ...options, agentSummary: true });
    return {
        products: result.products.map((product) => ({
            id: product.id,
            name: product.name.slice(0, 100),
            slug: product.slug.slice(0, 100),
            price: product.price,
            isActive: product.isActive,
            aggregateRevision: product.aggregateRevision,
            category: { name: product.category.name.slice(0, 100) },
            variantCount: product.variantCount,
            sku: product.sku?.slice(0, 100),
        })),
        pagination: result.pagination,
        pageInfo: result.pageInfo,
    };
}

export interface ProductPickerSummary {
    id: string;
    name: string;
    price: number;
    /** What buyers pay; null when the product has no live SKU. */
    priceRange: BuyerPriceRange | null;
    categoryId: string | null;
    primaryImage: string | null;
    discountPercentage: number | null;
}

function normalizeLookupIds(ids: string[]): string[] {
    return Array.from(new Set(ids.map((id) => id.trim()).filter(Boolean))).slice(0, 90);
}

/** Returns lightweight product metadata for already-known product IDs. */
export async function getProductsByIds(
    db: Database,
    ids: string[],
): Promise<ProductPickerSummary[]> {
    const lookupIds = normalizeLookupIds(ids);
    if (lookupIds.length === 0) return [];

    const orderById = new Map(lookupIds.map((id, index) => [id, index]));
    // One bound JSON parameter: the outer read already binds up to 90 ids.
    const buyerPricing = buildBuyerCatalogPricingProjection(db, {
        productScope: sql`${products.id} IN (SELECT CAST(value AS TEXT) FROM json_each(${JSON.stringify(lookupIds)}))`,
    });
    const [rows, decimalPlaces] = await Promise.all([db
        .select({
            id: products.id,
            name: products.name,
            priceMinor: products.priceMinor,
            ...buyerPriceRangeColumns(buyerPricing),
            categoryId: products.categoryId,
            discountBps: products.discountBps,
        })
        .from(products)
        .leftJoin(buyerPricing, eq(buyerPricing.productId, products.id))
        .where(and(inJsonArray(products.id, lookupIds), filterNull(products.deletedAt))), readStoreDecimalPlaces(db)]);

    const mediaByProduct = await loadProductMediaProjections(db, rows.map((row) => row.id));
    return rows.map(({ priceMinor, discountBps, buyerFromMinor, buyerToMinor, buyerBaseMinor, ...row }) => ({
        ...row,
        price: fromMinor(priceMinor, decimalPlaces),
        priceRange: presentBuyerPriceRange({ buyerFromMinor, buyerToMinor, buyerBaseMinor }, decimalPlaces),
        discountPercentage: bpsToPercent(discountBps),
        primaryImage: resolveProductImageRepresentation(mediaByProduct.get(row.id) ?? [])?.url ?? null,
    })).sort((a, b) => (orderById.get(a.id) ?? 0) - (orderById.get(b.id) ?? 0));
}

/**
 * Returns full product details including variants and ordered media.
 * Returns null if the product does not exist.
 */
/** The editor's product: each SKU says whether it is a bundle, and the page counts its other products' offers. */
export type ProductEditorDetails = Omit<ProductWithDetails, "variants"> & {
    relatedObjectsJson: string | null;
    variants: Array<ProductWithDetails["variants"][number] & { isKit: boolean }>;
    pageOfferCount: number;
    keptStock: KeptStock[];
};

/** Units still on record on a removed combination: adding its option values again brings them back. */
export interface KeptStock {
    options: Array<{ name: string; value: string }>;
    quantity: number;
}

async function loadKeptStock(db: Database, productId: string): Promise<KeptStock[]> {
    const rows = await db
        .select({
            variantId: productVariants.id,
            quantity: productVariants.stock,
            name: productOptionDefinitions.name,
            value: productOptionValues.value,
        })
        .from(productVariants)
        .innerJoin(productVariantOptionValues, eq(productVariantOptionValues.variantId, productVariants.id))
        .innerJoin(productOptionDefinitions, eq(productOptionDefinitions.id, productVariantOptionValues.optionDefinitionId))
        .innerJoin(productOptionValues, eq(productOptionValues.id, productVariantOptionValues.optionValueId))
        .where(and(
            eq(productVariants.productId, productId),
            not(isNull(productVariants.deletedAt)),
            eq(productVariants.isDefault, false),
            eq(productVariants.trackInventory, true),
            ne(productVariants.stock, 0),
        ))
        .orderBy(asc(productVariants.id), asc(productOptionDefinitions.position));
    const byVariant = new Map<string, KeptStock>();
    for (const { variantId, quantity, name, value } of rows) {
        const kept = byVariant.get(variantId) ?? { options: [], quantity };
        kept.options.push({ name, value });
        byVariant.set(variantId, kept);
    }
    return [...byVariant.values()];
}

export async function getProductDetails(
    db: Database,
    id: string,
    relatedObjectsProjection?: SQL<string | null>,
): Promise<ProductEditorDetails | null> {
    // Every read is keyed by the product id: one wave, not three.
    const productRead = db
        .select({
            relatedObjectsJson: relatedObjectsProjection ?? sql<string | null>`null`,
            id: products.id,
            name: products.name,
            description: products.description,
            priceMinor: products.priceMinor,
            categoryId: products.categoryId,
            brandId: products.brandId,
            slug: products.slug,
            metaTitle: products.metaTitle,
            metaDescription: products.metaDescription,
            canonicalPath: products.canonicalPath,
            noIndex: products.noIndex,
            excludeFromSitemap: products.excludeFromSitemap,
            salesChannelIds: publishedChannelIdsSql(sql`${products.id}`),
            productCondition: products.productCondition,
            emiEligible: products.emiEligible,
            layout: products.layout,
            aggregateRevision: products.aggregateRevision,
            createdAt: products.createdAt,
            updatedAt: products.updatedAt,
            deletedAt: products.deletedAt,
            isActive: products.isActive,
            discountBps: products.discountBps,
            discountType: products.discountType,
            discountAmountMinor: products.discountAmountMinor,
            freeDelivery: products.freeDelivery,
            shippingProfileId: products.shippingProfileId,
            taxClassId: products.taxClassId,
            taxClassificationVersion: products.taxClassificationVersion,
            isGiftCard: products.isGiftCard,
            warrantyPolicyId: products.warrantyPolicyId,
            customizationSchema: products.customizationSchema,
            category: {
                name: categories.name,
            },
            /** The brand picker's label (a trashed brand keeps its name until changed). */
            brandName: brands.name,
            /** The page's offers of other products (the editor's collapsed card counts them without its own read). */
            pageOfferCount: sql<number>`(SELECT count(*) FROM product_page_offers AS detail_offer WHERE detail_offer.product_id = ${products.id})`.mapWith(Number),
        })
        .from(products)
        .leftJoin(categories, eq(categories.id, products.categoryId))
        .leftJoin(brands, eq(brands.id, products.brandId))
        .where(eq(products.id, id));

    const [[result], variants, mediaByProduct, richContent, attributeValues, decimalPlaces, optionsByProduct, selectedOptionsByVariant, keptStock] = await Promise.all([
        productRead,
        db
            .select({
                ...getTableColumns(productVariants),
                // A bundle (kit) SKU holds no stock of its own: the editor shows no quantity for it.
                isKit: sql<number>`EXISTS (SELECT 1 FROM variant_components AS detail_kit WHERE detail_kit.kit_variant_id = ${qualifiedColumn(productVariants.id)})`.mapWith(Number),
            })
            .from(productVariants)
            .where(and(eq(productVariants.productId, id), isNull(productVariants.deletedAt))),
        loadProductMediaProjections(db, [id]),
        db
            .select()
            .from(productRichContent)
            .where(eq(productRichContent.productId, id))
            .orderBy(asc(productRichContent.sortOrder)),
        db
            .select({
                id: productAttributeValues.id,
                attributeId: productAttributeValues.attributeId,
                value: productAttributeValues.value,
            })
            .from(productAttributeValues)
            .where(eq(productAttributeValues.productId, id)),
        readStoreDecimalPlaces(db),
        loadProductOptions(db, [id]),
        loadProductVariantSelectedOptions(db, id),
        loadKeptStock(db, id),
    ]);
    if (!result) return null;
    const customization = readStoredCustomization(result.customizationSchema, decimalPlaces);
    return {
        ...presentCatalogPrice(result, decimalPlaces),
        salesChannelIds: parsePublishedChannelIds(result.salesChannelIds),
        customizationSchema: customization.customization,
        customizationSchemaInvalid: customization.invalid,
        createdAt: requireProductTimestamp(result.createdAt, "created timestamp"),
        updatedAt: requireProductTimestamp(result.updatedAt, "updated timestamp"),
        deletedAt: result.deletedAt
            ? requireProductTimestamp(result.deletedAt, "deleted timestamp")
            : null,
        variants: variants.map(({ isKit, ...variant }) => ({
            ...presentCatalogPrice(withSkuCustoms(variant), decimalPlaces),
            isKit: Number(isKit) === 1,
            selectedOptions: selectedOptionsByVariant.get(variant.id) ?? [],
        })),
        pageOfferCount: Number(result.pageOfferCount ?? 0),
        keptStock,
        options: optionsByProduct.get(id) ?? [],
        media: mediaByProduct.get(id) ?? [],
        additionalInfo: richContent.map((item) => ({
            id: item.id,
            title: item.title,
            content: item.content,
            sortOrder: item.sortOrder,
        })),
        attributes: attributeValues.map((attr) => ({
            attributeId: attr.attributeId,
            value: attr.value,
        })),
    } as ProductEditorDetails;
}

/** Returns aggregate product and category counts for the products dashboard. */
export async function getProductStats(db: Database) {
    const [productCounts, productsWithImagesArr, categoriesCountArr] = await db.batch([
        // Naming both states of the flag reads products_public_newest_idx alone, not each product's row.
        db
            .select({
                total: sql<number>`count(*)`,
                active: sql<number>`count(CASE WHEN ${products.isActive} = 1 THEN 1 END)`,
            })
            .from(products)
            .where(sql`${products.isActive} IN (0, 1) AND ${products.deletedAt} IS NULL`),
        db
            .select({
                count: sql<number>`count(DISTINCT ${products.id})`,
            })
            .from(products)
            .where(sql`${products.deletedAt} IS NULL AND EXISTS (
                SELECT 1
                FROM product_media AS admin_product_media
                JOIN media AS admin_media ON admin_media.id = admin_product_media.media_id
                LEFT JOIN media AS admin_poster ON admin_poster.id = admin_media.poster_media_id
                WHERE admin_product_media.product_id = ${products.id}
                  AND admin_media.status IN ('ready', 'trashed')
                  AND (
                    admin_media.kind = 'image'
                    OR (
                      admin_media.kind = 'video'
                      AND admin_poster.kind = 'image'
                      AND admin_poster.status IN ('ready', 'trashed')
                    )
                  )
            )`),
        db
            .select({ count: sql<number>`count(*)` })
            .from(categories)
            .where(sql`${categories.deletedAt} IS NULL`),
    ]);

    return {
        totalProducts: productCounts[0]?.total ?? 0,
        activeProducts: productCounts[0]?.active ?? 0,
        productsWithImages: productsWithImagesArr[0]?.count ?? 0,
        categoriesCount: categoriesCountArr[0]?.count ?? 0,
    };
}
