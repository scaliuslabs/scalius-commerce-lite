// Product feed rows for the Google/Base and Meta catalogue feeds.
import {
  buildBuyerCatalogPricingProjection,
  catalogDiscountedPrice,
  channelOnHandSql,
  effectiveLowStockThresholdSql,
  loadProductMediaProjections,
  loadProductOptions,
  loadVariantSelectedOptions,
  normalizeDefaultSkuOptions,
  presentCatalogPrice,
  productPublishedToChannelSql,
  type ProductMediaProjection,
  publicProductHasBuyerResolvableSku,
  salesChannelActiveSql,
  publicProductHasPrimaryDiscoveryImage,
  resolveSkuImageRepresentation,
  type StorefrontFeedProduct,
  type StorefrontFeedProductAttribute,
  type SearchRanking,
  type StorefrontFeedProductFilterInput,
  type StorefrontFeedProductPage,
  type StorefrontFeedProductVariant,
  buyerStockColumns,
} from "../products";
import {
    products,
    categories,
    productVariants,
    productAttributeValues,
    productAttributes,
    brands,
} from "@scalius/database/schema";
import { and, sql, desc, eq, isNull, inArray, or, lt, type SQL } from "drizzle-orm";
import { unixToDate } from "@scalius/shared/utils";
import { base64UrlToText, textToBase64Url } from "@scalius/shared/base64url";
import { maskPublicBuyerAvailability } from "@scalius/shared/buyer-availability";
import { AGENTS_CHANNEL_ID, GOOGLE_CHANNEL_ID, ONLINE_STORE_CHANNEL_ID, type CatalogChannelId } from "@scalius/shared/sales-channels";
import type { Database } from "@scalius/database/client";
import { ValidationError } from "@scalius/core/errors";
import { storeCurrencyCodeSql, storeDecimalPlacesFromCode } from "../settings";
import { storeCurrencyFromSql, storePriceIncrementSql } from "../markets";
import {
    marketDecimalPlaces,
    marketListPricesSql,
    marketPriceContextOf,
    priceProductSkus,
    type CatalogDiscountColumns,
    type MarketPriceContext,
    type MarketPricing,
} from "../price-lists";
import { publicCategoryConditions } from "../categories";
import { publicBrandJoinCondition } from "../brands";
import { hasRequiredCustomization, parseStoredCustomizationSchema } from "@scalius/shared/line-properties";
import { deps } from "./declare-deps";
import {
    applyTranslation,
    foldedProductChains,
    foldedTranslationChain,
    localizedSlugSql,
    productTranslationRowsSql,
    translationRowsSql,
    translationScopeOf,
    NAME_FIELDS,
    translateRows,
    translationColumns,
} from "../translations";
import type { TranslationRow } from "@scalius/shared/translations";
import { presentCardRating, reviewStats, reviewStatsJoin } from "./shared";
import { BUILTIN_RANKING_ID } from "./search-app";
import { rankedProducts } from "./search-relevance";
import { invalidCursor } from "../../utils/keyset";

/**
 * What one feed page depends on. Beyond the public set, the feed filters
 * every product by product facts (read live, below), SKU facts (a live
 * physical SKU) and media facts (a real primary image) that no listing key
 * tracks, so a product outside the page
 * can enter or leave it through any SKU, gallery or media change: the
 * coarse table keys are the only exact ones. They also cover every row's
 * gallery, SKU image and band, so no per-row media keys are needed. The SKU
 * topology test reads option definitions, values and SKU assignments of
 * products outside the page too, so those tables are coarse keys as well.
 */
function declareFeedPage(
    params: StorefrontFeedProductFilterInput,
    productIds: readonly string[],
    categoryIds: readonly string[],
): void {
    if (!deps.active()) return;
    deps.listMembership("all");
    deps.discoveryMembership();
    deps.table("product_variants");
    deps.table("product_media");
    deps.table("media");
    deps.table("product_option_definitions");
    deps.table("product_option_values");
    deps.table("product_variant_option_values");
    deps.products(productIds);
    deps.categories(categoryIds);
    // The published brand joined by products.brand_id; attribute names.
    deps.anyBrand();
    deps.anyAttribute();
    if (params.search) {
        deps.search();
        deps.anyCategory();
    }
    if (params.category) deps.anyCategory();
    // The page tests products columns of products outside it: public
    // eligibility (is_active, deleted_at) and the newest order, read live,
    // not from the buyer state `lm:all` tracks, and id, slug and price
    // lookups. A direct write to any of them can move a product into the
    // page while the buyer state stays as it was.
    deps.table("products");
}

/** A required (or unreadable) buyer-input schema: an agent cart can't buy the product. */
function requiresBuyerInput(stored: string | null): boolean {
    const parsed = parseStoredCustomizationSchema(stored);
    return !parsed.ok || hasRequiredCustomization(parsed.schema);
}
import {
    STOREFRONT_ENRICHMENT_ID_CHUNK_SIZE,
    buildStorefrontProductConditions,
    priceFilterBoundsMinor,
    productImageMapFromMedia,
} from "./shared";

type StorefrontFeedProductListRow = {
    id: string;
    name: string;
    description: string | null;
    priceMinor: number;
    slug: string;
    canonicalPath: string | null;
    discountType: string | null;
    discountBps: number;
    discountAmountMinor: number;
    freeDelivery: boolean;
    shippingProfileId: string | null;
    categoryId: string | null;
    productCondition: "new" | "refurbished" | "used" | null;
    createdAt: number;
    updatedAt: number;
    hasCustomerOptions: number;
    availableForSale: number;
};

const STOREFRONT_FEED_CURSOR_PREFIX = "feed-v1.";

/**
 * The ad feeds (Google, Meta) list physical goods with a picture only (Wave A
 * §15 Q12). Buyer agents (the UCP catalogue, `AGENTS_CHANNEL_ID`) read the
 * same projection without that rule: a download, a service or a product without
 * a picture is for sale in the shop, so an agent can find it. Gift cards are in neither.
 */
export const FEED_FULFILLMENT_KIND = "physical" as const;

/**
 * `"products"."id"` spelled out. Drizzle renders a column inside a
 * single-table select list unqualified, and an unqualified `"id"` inside a
 * correlated subquery would bind to the subquery's own table.
 */
const PRODUCT_ID_REF = sql.raw(`"products"."id"`);

/** The product is not a gift card and has at least one live physical SKU. */
export function feedSellsPhysicalGoods(): SQL<boolean> {
    return sql<boolean>`(
        ${sql.raw(`"products"."is_gift_card"`)} = 0
        AND EXISTS (
            SELECT 1
            FROM "product_variants" AS feed_physical_sku
            WHERE feed_physical_sku.product_id = ${PRODUCT_ID_REF}
              AND feed_physical_sku.deleted_at IS NULL
              AND feed_physical_sku.fulfillment_kind = ${FEED_FULFILLMENT_KIND}
        )
    )`;
}

function encodeFeedCursor(position: { createdAt: number; id: string }): string {
    return `${STOREFRONT_FEED_CURSOR_PREFIX}${position.createdAt.toString(36)}.${textToBase64Url(position.id)}`;
}

function decodeFeedCursor(cursor: string): { createdAt: number; id: string } {
    const match = /^feed-v1\.([0-9a-z]+)\.([A-Za-z0-9_-]+)$/.exec(cursor);
    if (!match?.[1] || !match[2]) throw new ValidationError("Invalid product feed cursor.");
    const createdAt = Number.parseInt(match[1], 36);
    if (!Number.isSafeInteger(createdAt) || createdAt < 0) {
        throw new ValidationError("Invalid product feed cursor.");
    }
    try {
        const id = base64UrlToText(match[2]).trim();
        if (!id || id.length > 180) throw new Error("invalid id");
        return { createdAt, id };
    } catch {
        throw new ValidationError("Invalid product feed cursor.");
    }
}

/**
 * A search a search app ranked (agents, UCP) pages by place in that ranking,
 * which its cursor names (`rank<id>.<place>`): a search never changes order,
 * or who answers it, between two pages.
 */
const encodeRankedFeedCursor = (ranking: SearchRanking, position: number) => `${STOREFRONT_FEED_CURSOR_PREFIX}rank${ranking.id}.${position}`;
function rankedFeedPosition(cursor: string): { rankingId: string; position: number } | null {
    const match = /^feed-v1\.rank([0-9a-z]{6,8})\.(\d{1,4})$/.exec(cursor);
    return match ? { rankingId: match[1]!, position: Number(match[2]) } : null;
}

/** The ranking a feed cursor continues; `builtin` for any other cursor. */
export function feedCursorRankingId(cursor: string): string {
    return rankedFeedPosition(cursor)?.rankingId ?? BUILTIN_RANKING_ID;
}

type StorefrontFeedVariantRow = Omit<
    StorefrontFeedProductVariant,
    | "availabilityBand" | "deletedAt" | "selectedOptions" | "imageUrl" | "imageMediaId"
    | "price" | "discountPercentage" | "discountAmount"
> & {
    optionCombinationKey: string | null;
    priceMinor: number;
    discountBps: number;
    discountAmountMinor: number;
    deletedAt: number | null;
    fulfillmentKind: string;
};

interface StorefrontFeedVariantMap {
    /** Physical SKUs only, per product. */
    variants: Map<string, StorefrontFeedProductVariant[]>;
    /** Products that also have live service or digital SKUs, left out of the feed. */
    productsWithNonPhysicalSkus: Set<string>;
    /** In a priced market: each product's own price fields (its card's). */
    productPrices: Map<string, CatalogDiscountColumns>;
}

/** How a presence's feed prices its SKUs (MARKETS-DESIGN D5). */
interface FeedMarketPricing {
    pricing: MarketPricing;
    /** Each product's own discount, which its SKUs without one take. */
    productDiscounts: ReadonlyMap<string, CatalogDiscountColumns>;
    incrementMinor: number;
}

async function readStorefrontFeedAttributeMap(
    db: Database,
    productIds: string[],
): Promise<Map<string, StorefrontFeedProductAttribute[]>> {
    if (productIds.length === 0) {
        return new Map();
    }

    const rows: Array<{
        productId: string;
        name: string;
        slug: string;
        value: string;
    }> = [];
    for (
        let offset = 0;
        offset < productIds.length;
        offset += STOREFRONT_ENRICHMENT_ID_CHUNK_SIZE
    ) {
        const productIdChunk = productIds.slice(
            offset,
            offset + STOREFRONT_ENRICHMENT_ID_CHUNK_SIZE,
        );
        rows.push(...await db
            .select({
                productId: productAttributeValues.productId,
                name: productAttributes.name,
                slug: productAttributes.slug,
                value: productAttributeValues.value,
            })
            .from(productAttributeValues)
            .innerJoin(
                productAttributes,
                and(
                    eq(productAttributeValues.attributeId, productAttributes.id),
                    isNull(productAttributes.deletedAt),
                ),
            )
            .where(inArray(productAttributeValues.productId, productIdChunk))
            .orderBy(
                productAttributeValues.productId,
                productAttributes.id,
                productAttributeValues.id,
            )
            .all());
    }

    const attributeMap = new Map<string, StorefrontFeedProductAttribute[]>();
    for (const row of rows) {
        const attributes = attributeMap.get(row.productId) ?? [];
        attributes.push({ name: row.name, slug: row.slug, value: row.value });
        attributeMap.set(row.productId, attributes);
    }

    return attributeMap;
}

async function readStorefrontFeedVariantMap(
    db: Database,
    productIds: string[],
    decimalPlaces: number,
    mediaMapPromise: Promise<Map<string, ProductMediaProjection[]>> =
        loadProductMediaProjections(db, productIds),
    marketPricing: FeedMarketPricing | null = null,
    channel: CatalogChannelId = GOOGLE_CHANNEL_ID,
): Promise<StorefrontFeedVariantMap> {
    if (productIds.length === 0) {
        return { variants: new Map(), productsWithNonPhysicalSkus: new Set(), productPrices: new Map() };
    }

    const rows: StorefrontFeedVariantRow[] = [];
    for (
        let offset = 0;
        offset < productIds.length;
        offset += STOREFRONT_ENRICHMENT_ID_CHUNK_SIZE
    ) {
        const productIdChunk = productIds.slice(
            offset,
            offset + STOREFRONT_ENRICHMENT_ID_CHUNK_SIZE,
        );
        rows.push(...await db
            .select({
                id: productVariants.id,
                productId: productVariants.productId,
                optionCombinationKey: productVariants.optionCombinationKey,
                imageId: productVariants.imageId,
                weight: productVariants.weight,
                sku: productVariants.sku,
                barcode: productVariants.barcode,
                barcodeType: productVariants.barcodeType,
                priceMinor: productVariants.priceMinor,
                // The units the feed's channel sells (its linked locations' on-hand).
                // A kit's stock is its items' (`buyerStockColumns`), any other SKU's its own.
                ...buyerStockColumns(channel),
                lowStockThreshold: effectiveLowStockThresholdSql(),
                isDefault: productVariants.isDefault,
                discountType: productVariants.discountType,
                discountBps: productVariants.discountBps,
                discountAmountMinor: productVariants.discountAmountMinor,
                deletedAt: sql<number | null>`CAST(${productVariants.deletedAt} AS INTEGER)`,
                fulfillmentKind: productVariants.fulfillmentKind,
                // A presence's market list prices ride on the SKU rows (none at the root).
                ...(marketPricing ? { listPrices: marketListPricesSql(sql.raw('"product_variants"."id"'), { presence: marketPricing.pricing.presence }) } : {}),
            })
            .from(productVariants)
            .where(and(
                inArray(productVariants.productId, productIdChunk),
                isNull(productVariants.deletedAt),
            ))
            .orderBy(productVariants.productId, productVariants.createdAt, productVariants.id)
            .all() as StorefrontFeedVariantRow[]);
    }

    const productsWithNonPhysicalSkus = new Set<string>();
    const listedRows = rows.filter((row) => {
        if (channel === AGENTS_CHANNEL_ID || row.fulfillmentKind === FEED_FULFILLMENT_KIND) return true;
        productsWithNonPhysicalSkus.add(row.productId);
        return false;
    });
    const [selectedOptionMap, mediaMap, market] = await Promise.all([
        loadVariantSelectedOptions(db, listedRows.map((row) => row.id)),
        mediaMapPromise,
        marketPriceContextOf(marketPricing?.pricing),
    ]);
    const { rows: pricedRows, productPrices } = feedRowsInMarket(market, listedRows, marketPricing);
    const variantMap = new Map<string, StorefrontFeedProductVariant[]>();
    for (const { fulfillmentKind: _fulfillmentKind, ...row } of pricedRows) {
        const resolvedImage = resolveSkuImageRepresentation(
            mediaMap.get(row.productId) ?? [],
            row.imageId,
        );
        const variant = maskPublicBuyerAvailability(normalizeDefaultSkuOptions({
            ...presentCatalogPrice(row, decimalPlaces),
            imageMediaId: resolvedImage?.mediaId ?? null,
            imageUrl: resolvedImage?.url ?? null,
            selectedOptions: selectedOptionMap.get(row.id) ?? [],
            deletedAt: row.deletedAt ? unixToDate(row.deletedAt)?.toISOString() ?? null : null,
        }));
        const variants = variantMap.get(row.productId) ?? [];
        variants.push(variant);
        variantMap.set(row.productId, variants);
    }

    return { variants: variantMap, productsWithNonPhysicalSkus, productPrices };
}

/** Feed SKU rows in the page's market (`priceProductSkus`); a neutral market keeps them as read. */
function feedRowsInMarket(
    market: MarketPriceContext | null,
    rows: readonly StorefrontFeedVariantRow[],
    marketPricing: FeedMarketPricing | null,
): { rows: StorefrontFeedVariantRow[]; productPrices: Map<string, CatalogDiscountColumns> } {
    const priced = priceProductSkus(
        marketPricing ? market : null,
        marketPricing?.productDiscounts ?? new Map(),
        rows as ReadonlyArray<StorefrontFeedVariantRow & { listPrices?: string | null }>,
        marketPricing?.incrementMinor ?? 1,
    );
    return { rows: priced.skus as StorefrontFeedVariantRow[], productPrices: priced.productPrices };
}

/**
 * Returns a paginated feed projection for catalog exporters.
 * This keeps normal storefront listings card-light while letting feed callers
 * read attributes and SKU data in page-wide bulk queries.
 */
export async function getStorefrontFeedProducts(
    db: Database,
    params: StorefrontFeedProductFilterInput,
    marketPricing: MarketPricing | null = null,
): Promise<StorefrontFeedProductPage> {
    const {
        page = 1,
        limit = 100,
        sort = "newest",
        cursor,
        channel = GOOGLE_CHANNEL_ID,
    } = params;
    if (page !== 1) {
        throw new ValidationError("Product feed page pagination is retired. Use the cursor returned by the previous response.");
    }
    if (sort !== "newest") {
        throw new ValidationError("Product feed pagination supports newest order only.");
    }
    const feedCreatedAt = sql<number>`CAST(${products.createdAt} AS INTEGER)`;
    const conditions: SQL[] = [];
    const rankedAfter = cursor ? rankedFeedPosition(cursor) : null;
    if (rankedAfter && params.ranking?.id !== rankedAfter.rankingId) throw invalidCursor("This search's order is gone. Start it again without a cursor.");
    const ranking = params.search && (!cursor || rankedAfter) ? params.ranking : null;
    if (rankedAfter) {
        conditions.push(sql`ranked.position > ${rankedAfter.position}`);
    } else if (cursor) {
        // The keyset compares the stored column, never a CAST, so the page
        // seeks products_public_newest_idx instead of sorting the catalogue.
        // `<=` is the index range; the OR only breaks created_at ties.
        const position = decodeFeedCursor(cursor);
        conditions.push(
            sql`${products.createdAt} <= ${position.createdAt}`,
            or(
                sql`${products.createdAt} < ${position.createdAt}`,
                lt(products.id, position.id),
            )!,
        );
    }
    // A feed file: its range of (creation second, id) positions, on the stored
    // column first (an index range), then the id within the boundary second.
    const { fileFrom, fileBefore } = params;
    if (fileFrom) {
        conditions.push(sql`${products.createdAt} >= ${fileFrom.second}`);
        if (fileFrom.id !== null) conditions.push(sql`(${products.createdAt} > ${fileFrom.second} OR ${products.id} >= ${fileFrom.id})`);
    }
    if (fileBefore) {
        if (fileBefore.id === null) conditions.push(sql`${products.createdAt} < ${fileBefore.second}`);
        else conditions.push(sql`${products.createdAt} <= ${fileBefore.second}`, sql`(${products.createdAt} < ${fileBefore.second} OR ${products.id} < ${fileBefore.id})`);
    }
    // The projection passed here only selects SKU-level price-range filters;
    // the page query itself never joins it (see below).
    // A price filter in a market prices its bounds in the market first (FX).
    const boundsMarket = marketPricing && (params.minPrice !== undefined || params.maxPrice !== undefined)
        ? await marketPricing.context
        : null;
    const priceBounds = priceFilterBoundsMinor(params, boundsMarket);
    // A live list prices its SKUs in the market: any list price can move a product across the bounds.
    if (priceBounds.marketListPrices) deps.table("price_list_prices");
    conditions.push(...buildStorefrontProductConditions(db, {
        ...params,
        ranking,
        ...priceBounds,
    }, {
        includeLookupHandles: true,
        includeVariantLookups: true,
    }, buildBuyerCatalogPricingProjection(db)));
    // The feed's own channel publication (the online store's is in the public
    // conditions above: a row links to the product page), while the channel
    // is on (an uncorrelated check, decided once).
    conditions.push(productPublishedToChannelSql(PRODUCT_ID_REF, channel));
    conditions.push(salesChannelActiveSql(channel));
    if (channel === AGENTS_CHANNEL_ID) conditions.push(eq(products.isGiftCard, false));
    else conditions.push(feedSellsPhysicalGoods(), publicProductHasPrimaryDiscoveryImage());
    // A presence's feed in its language (MARKETS-DESIGN D9): titles,
    // descriptions, handles, option labels, categories and brands.
    const translation = translationScopeOf(marketPricing);

    const query = db
        .select({
            id: products.id,
            name: products.name,
            description: products.description,
            priceMinor: products.priceMinor,
            slug: products.slug,
            canonicalPath: products.canonicalPath,
            productCondition: products.productCondition,
            discountType: products.discountType,
            discountBps: products.discountBps,
            discountAmountMinor: products.discountAmountMinor,
            freeDelivery: products.freeDelivery,
            shippingProfileId: products.shippingProfileId,
            categoryId: products.categoryId,
            customizationSchema: products.customizationSchema,
            // The published brand record only; a LEFT JOIN on its key, so the
            // page keeps its newest-first index seek.
            brandId: brands.id,
            brandName: brands.name,
            brandSlug: brands.slug,
            createdAt: feedCreatedAt.as("createdAt"),
            ...(ranking ? { rankedPosition: sql<number>`ranked.position`.as("feed_ranked_position") } : {}),
            updatedAt: sql<number>`CAST(${products.updatedAt} AS INTEGER)`.as("updatedAt"),
            storeCurrencyCode: storeCurrencyCodeSql(),
            storePriceIncrementMinor: storePriceIncrementSql(),
            // The card rating (catalog/cards.ts): primary-key probes of the
            // review projection inside this statement, null while the store's
            // reviews are off. Review writes advance the product's own key.
            ratingAvgCenti: sql<number | null>`(
                SELECT ${reviewStats.ratingAvgCenti} FROM ${reviewStats} WHERE ${reviewStatsJoin(products.id)}
            )`.as("feed_rating_avg_centi"),
            reviewCount: sql<number | null>`(
                SELECT ${reviewStats.reviewCount} FROM ${reviewStats} WHERE ${reviewStatsJoin(products.id)}
            )`.as("feed_review_count"),
            ...(translation ? {
                trRows: productTranslationRowsSql(translation, products.id),
                trSlug: localizedSlugSql(translation, "product", products.id),
                brandTrRows: translationRowsSql(translation, "brand", brands.id),
            } : {}),
        })
        .from(products)
        .leftJoin(brands, publicBrandJoinCondition(products.brandId))
        .where(and(...conditions))
        .$dynamic();
    if (ranking) query.innerJoin(rankedProducts(ranking), sql`ranked.product_id = ${products.id}`);

    // The public eligibility conditions already guarantee a buyer SKU, so the
    // page needs no pricing join; the page's own availability is read with
    // the enrichment below from a projection scoped to these ids.
    const scannedProducts = await query
        // Every row's deleted_at is NULL here, so it orders nothing. PostgreSQL walks products_public_newest_idx only when
        // the order names its columns in turn; without this one it sorted every product of the store for each page.
        .orderBy(...(ranking ? [sql`ranked.position`] : [products.deletedAt, desc(products.createdAt), desc(products.id)]))
        .limit(limit + 1)
        .all();
    const hasNextPage = scannedProducts.length > limit;
    const productsList = scannedProducts.slice(0, limit);
    // A presence's feed is in its market's currency (MARKETS-DESIGN step 6; Google's rule: the target country's).
    const feedMarket = await marketPriceContextOf(marketPricing);
    const decimalPlaces = marketDecimalPlaces(feedMarket, storeDecimalPlacesFromCode(productsList[0]?.storeCurrencyCode));
    const productIds = productsList.map((product) => product.id);
    const categoryIds = [...new Set(productsList.map((product) => product.categoryId).filter(Boolean))] as string[];
    const mediaMapPromise = loadProductMediaProjections(db, productIds);
    const pagePricing = buildBuyerCatalogPricingProjection(db, {
        productScope: sql`${products.id} IN (SELECT CAST(value AS TEXT) FROM json_each(${JSON.stringify(productIds)}))`,
        channelId: channel,
    });

    const [mediaMap, categoriesData, attributeMap, feedVariants, optionMap, pricingRows] = await Promise.all([
        mediaMapPromise,
        categoryIds.length > 0
            ? db
                .select({ id: categories.id, name: categories.name, slug: categories.slug, ...translationColumns(translation, "category", categories.id) })
                .from(categories)
                .where(and(
                    // One JSON parameter: a 100-card page can name 100 categories,
                    // and 100 ids plus the status bind exceed D1's 100 limit.
                    sql`${categories.id} IN (SELECT CAST(value AS TEXT) FROM json_each(${JSON.stringify(categoryIds)}))`,
                    ...publicCategoryConditions(),
                ))
                .all()
                .then((rows) => translateRows(translation, "category", rows, NAME_FIELDS)) as Promise<Array<{ id: string; name: string; slug: string }>>
            : Promise.resolve([] as Array<{ id: string; name: string; slug: string }>),
        readStorefrontFeedAttributeMap(db, productIds),
        readStorefrontFeedVariantMap(db, productIds, decimalPlaces, mediaMapPromise, marketPricing
            ? {
                pricing: marketPricing,
                productDiscounts: new Map(productsList.map((product) => [product.id, product])),
                incrementMinor: storeCurrencyFromSql(productsList[0]?.storeCurrencyCode, productsList[0]?.storePriceIncrementMinor).priceIncrementMinor,
            }
            : null, channel),
        loadProductOptions(db, productIds),
        productIds.length > 0
            ? db.select({
                productId: pagePricing.productId,
                hasCustomerOptions: pagePricing.hasCustomerOptions,
                availableForSale: pagePricing.availableForSale,
            }).from(pagePricing).all()
            : Promise.resolve([]),
    ]);
    declareFeedPage(params, productIds, categoryIds);
    const imageMap = productImageMapFromMedia(mediaMap);
    const categoryMap = new Map(categoriesData.map((cat) => [cat.id, cat]));
    const pricingByProduct = new Map(pricingRows.map((row) => [row.productId, row]));

    const variantMap = feedVariants.variants;

    if (translation) {
        deps.translations("product", productIds);
        deps.translations("brand", productsList.map((product) => product.brandId));
    }
    const feedProducts: StorefrontFeedProduct[] = productsList.map(({ storeCurrencyCode, storePriceIncrementMinor, customizationSchema, brandId, brandName: sourceBrandName, brandSlug, ratingAvgCenti, reviewCount, ...readRow }) => {
        const { trRows, trSlug, brandTrRows, ...sourceRow } = readRow as typeof readRow & { trRows?: string | null; trSlug?: string | null; brandTrRows?: string | null };
        const chains = translation ? foldedProductChains(translation, trRows) : new Map<string, TranslationRow[]>();
        const productRow = translation
            ? applyTranslation(sourceRow, chains.get(`product:${sourceRow.id}`) ?? [], { name: "name", description: "description" }, trSlug ?? null)
            : sourceRow;
        const brandName = translation && sourceBrandName
            ? applyTranslation({ name: sourceBrandName }, foldedTranslationChain(translation, brandTrRows), NAME_FIELDS).name
            : sourceBrandName;
        const translateOption = <T extends { id: string; name: string }>(option: T): T =>
            applyTranslation(option, chains.get(`product_option:${option.id}`) ?? [], NAME_FIELDS);
        const storeCurrency = feedMarket
            ? { code: feedMarket.currencyCode, priceIncrementMinor: feedMarket.incrementMinor }
            : storeCurrencyFromSql(storeCurrencyCode, storePriceIncrementMinor);
        const pricing = pricingByProduct.get(productRow.id);
        // The buyer projection counts every SKU. When a product also sells a
        // service, its feed availability comes from its physical SKUs only.
        const availableForSale = Boolean(pricing?.availableForSale) && (
            !feedVariants.productsWithNonPhysicalSkus.has(productRow.id)
            || (variantMap.get(productRow.id) ?? []).some((variant) => variant.availabilityBand !== "out_of_stock")
        );
        const product = {
            ...productRow,
            // In a priced market the product's price is its card's (its SKUs carry their own).
            ...feedVariants.productPrices.get(productRow.id),
            hasCustomerOptions: pricing?.hasCustomerOptions ?? 0,
            availableForSale: availableForSale ? 1 : 0,
        };
        const imgData = imageMap.get(product.id);
        const category = product.categoryId ? categoryMap.get(product.categoryId) ?? null : null;
        const price = presentCatalogPrice(product, decimalPlaces);
        return {
            id: product.id,
            name: product.name,
            slug: product.slug,
            canonicalPath: product.canonicalPath,
            options: (optionMap.get(product.id) ?? []).map(({ values: _values, ...option }) => translateOption(option)),
            description: product.description,
            price: price.price,
            discountType: product.discountType,
            discountPercentage: price.discountPercentage,
            discountAmount: price.discountAmount,
            discountedPrice: catalogDiscountedPrice(product, storeCurrency.code, storeCurrency.priceIncrementMinor),
            freeDelivery: product.freeDelivery,
            // Its delivery charge: the shipping-methods `profileRates` of this profile (null: General).
            shippingProfileId: product.shippingProfileId ?? null,
            categoryId: category?.id ?? null,
            // Agents and the UCP catalogue can't send buyer inputs: they skip
            // products that require one (an unreadable schema counts too).
            requiresCustomization: requiresBuyerInput(customizationSchema),
            productCondition: product.productCondition,
            hasVariants: Boolean(product.hasCustomerOptions),
            availableForSale: Boolean(product.availableForSale),
            imageUrl: imgData?.url || null,
            imageMediaId: imgData?.mediaId ?? null,
            imageAlt: imgData?.alt || null,
            category,
            brand: brandId && brandName && brandSlug ? { id: brandId, name: brandName, slug: brandSlug } : null,
            attributes: attributeMap.get(product.id) ?? [],
            rating: presentCardRating(ratingAvgCenti, reviewCount),
            variants: translation
                ? (variantMap.get(product.id) ?? []).map((variant) => ({
                    ...variant,
                    selectedOptions: variant.selectedOptions.map((option) => applyTranslation(
                        applyTranslation(option, chains.get(`product_option:${option.optionDefinitionId}`) ?? [], NAME_FIELDS),
                        chains.get(`product_option_value:${option.optionValueId}`) ?? [],
                        { value: "value" },
                    )),
                }))
                : variantMap.get(product.id) ?? [],
            updatedAt: unixToDate(product.updatedAt)?.toISOString() || null,
        };
    });

    return {
        products: feedProducts,
        pagination: {
            limit,
            hasNextPage,
            ...(hasNextPage && productsList.length > 0
                ? { cursor: ranking ? encodeRankedFeedCursor(ranking, Number((productsList.at(-1) as { rankedPosition?: number }).rankedPosition)) : encodeFeedCursor(productsList[productsList.length - 1]!) }
                : {}),
        },
    };
}

/**
 * Reads one exact product ID through the normal public feed eligibility gate.
 * The exact-ID contract deliberately does not accept slugs, variant IDs, or SKUs.
 */
export async function getEligibleStorefrontFeedProductById(
    db: Database,
    productId: string,
    channel: CatalogChannelId = GOOGLE_CHANNEL_ID,
): Promise<StorefrontFeedProduct | null> {
    const result = await getStorefrontFeedProducts(db, {
        ids: productId,
        limit: 10,
        channel,
    });
    return (
        result.products.find((product) => product.id === productId) ?? null
    );
}

export interface ProductFeedProjectionDiagnostic {
    productId: string;
    isActive: boolean;
    isDeleted: boolean;
    /** Published to the online store, where a feed row links. */
    publishedToOnlineStore: boolean;
    /** Published to the feed's channel, and the channel is on. */
    publishedToChannel: boolean;
    /** False for gift cards and products with only service or digital SKUs. */
    sellsPhysicalGoods: boolean;
    hasBuyerResolvableSku: boolean;
    hasPrimaryDiscoveryImage: boolean;
    matchingSkuCount: number;
}

/**
 * Diagnostic fallback for an exact product ID that public feed eligibility
 * rejected. It returns evidence only; callers must never use this fallback as
 * an alternate row source because the public feed intentionally prefilters
 * buyer SKU topology and the product primary image before projection.
 */
export async function getFeedProjectionDiagnosticById(
    db: Database,
    productId: string,
    normalizedSku = "",
    channel: CatalogChannelId = GOOGLE_CHANNEL_ID,
): Promise<ProductFeedProjectionDiagnostic | null> {
    const product = await db
        .select({
            productId: products.id,
            isActive: products.isActive,
            publishedToOnlineStore: productPublishedToChannelSql(PRODUCT_ID_REF, ONLINE_STORE_CHANNEL_ID),
            publishedToChannel: sql<boolean>`(${productPublishedToChannelSql(PRODUCT_ID_REF, channel)} AND ${salesChannelActiveSql(channel)})`,
            isDeleted: sql<boolean>`${products.deletedAt} IS NOT NULL`,
            sellsPhysicalGoods: feedSellsPhysicalGoods(),
            hasBuyerResolvableSku: publicProductHasBuyerResolvableSku(PRODUCT_ID_REF),
            hasPrimaryDiscoveryImage: publicProductHasPrimaryDiscoveryImage(PRODUCT_ID_REF),
            matchingSkuCount: sql<number>`(
                SELECT count(*)
                FROM "product_variants" AS preview_sku
                WHERE preview_sku.product_id = ${PRODUCT_ID_REF}
                  AND preview_sku.deleted_at IS NULL
                  AND lower(trim(preview_sku.sku)) = ${normalizedSku}
            )`,
        })
        .from(products)
        .where(eq(products.id, productId))
        .get();

    return product
        ? {
            productId: product.productId,
            isActive: Boolean(product.isActive),
            isDeleted: Boolean(product.isDeleted),
            publishedToOnlineStore: Boolean(product.publishedToOnlineStore),
            publishedToChannel: Boolean(product.publishedToChannel),
            sellsPhysicalGoods: Boolean(product.sellsPhysicalGoods),
            hasBuyerResolvableSku: Boolean(product.hasBuyerResolvableSku),
            hasPrimaryDiscoveryImage: Boolean(product.hasPrimaryDiscoveryImage),
            matchingSkuCount: Number(product.matchingSkuCount) || 0,
        }
        : null;
}
