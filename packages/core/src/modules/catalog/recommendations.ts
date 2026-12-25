// Ranked product recommendations for the product page, cart, search dead
// ends, 404 and order confirmation.
//
// A ranking scores a bounded pool of eligible (public, buyable,
// buyer-state.ts) products against the source products:
//   1. also bought — other products in the real orders (placed, not
//      cancelled, refunded, returned or unfinished) of the source products'
//      latest ALSO_BOUGHT_SOURCE_ORDERS lines within a year, counted by
//      distinct buyer; two or more buyers rank a product first;
//   2. similarity — same published category, same active collection (manual
//      list or dynamic category rule) and shared attribute values; a related
//      product also scores when its buyer price is within 60–140% of the
//      source price band;
//   3. popularity — distinct buyers among the latest POPULAR_SAMPLE_PAIRS
//      order/product pairs of the last 30 days, used only when enough of the
//      list can be filled that way, otherwise newest first.
// Ties break by newest then id, so the order is deterministic. Every read is
// an index range with a fixed cap, the same SQL on D1, Turso and PostgreSQL;
// the scores are computed here, so rankings made together share their reads.
//
// Precomputed (Design B): the live ranking runs only off the request path
// (recommendation-refresh.ts stores each product's top 24 in
// `product_recommendations`). A request reads stored lists only:
//   - one source product (the product page) reads its list, filtered to
//     products still public and buyable;
//   - several (cart, cart drawer, order confirmation) merge their sources'
//     stored lists by position;
//   - a source without a stored list is queued for the refresh
//     (recommendation-queue.ts), and the list, or a request without sources
//     (cart page, 404, search dead ends), is filled by an index-bounded
//     fallback: the sources' categories' newest products, the 30-day best
//     sellers (`product_sales_stats`) and the newest products, ranked same
//     category, then units sold, then newest.
//
// Freshness: stored lists declare rec:<source> (so a queued product's page
// changes when its list is stored); the fallback declares its windows' list
// membership (`lm:cat:<id>`, `lm:all`), `popular` and every product it read.
// None of these advances on an order: only the refresh jobs move them.
import {
    translationScopeOf,
    PRODUCT_CARD_FIELDS,
    translateRows,
    translationColumns,
    type TranslationScope,
    type TranslatedRowColumns,
} from "../translations";
import { categories, productRecommendations, products } from "@scalius/database/schema";
import type { Database } from "@scalius/database/client";
import { asc, eq, sql, type SQL } from "drizzle-orm";
import { unixToDate } from "@scalius/shared/utils";
import { MIN_POPULAR_UNITS } from "@scalius/shared/listing-sorts";
import {
  effectivePriceMinorSql,
  loadProductMediaProjections,
  operationalSkuRowPredicate,
  presentBuyerPricing,
  quickAddEligibleSql,
  resolveProductCardImages,
} from "../products";
import { storeCurrencyCodeSql, storeDecimalPlacesFromCode } from "../settings";
import { marketPriceContextOf, priceProductCards, type MarketPricing } from "../price-lists";
import { presentCardRating, publishedCategoryIdSet, reviewStats, reviewStatsJoin, type CardRating } from "./shared";
import {
    buyerState,
    buyerStateCardSku,
    buyerStateCardSkuJoin,
    buyerStatePricingSelection,
} from "./buyer-state";
import { categoryScope, declareProductCards, declareRequestedProducts, deps } from "./declare-deps";
import { requestRecommendationRefresh } from "./recommendation-queue";

export const MAX_RECOMMENDATION_SOURCE_IDS = 20;
export const MAX_RECOMMENDATION_LIMIT = 12;
export const DEFAULT_RECOMMENDATION_LIMIT = 8;
/** Rows stored per product (`product_recommendations` positions 0-23). */
export const STORED_RECOMMENDATION_LIMIT = 24;

/** Distinct buyers who bought a product with the source before "Customers also bought" is claimed. */
export const MIN_ALSO_BOUGHT_BUYERS = 2;
/** Distinct buyers in the popularity window before a product counts as popular. */
export const MIN_POPULAR_BUYERS = 2;
export const ALSO_BOUGHT_WINDOW_SECONDS = 365 * 86_400;
/** "Also bought" reads the source products' latest order lines in the window, at most this many. */
export const ALSO_BOUGHT_SOURCE_ORDERS = 1_000;
export const POPULAR_WINDOW_SECONDS = 30 * 86_400;
/** Popularity reads the window's latest order/product pairs, at most this many. */
export const POPULAR_SAMPLE_PAIRS = 5_000;
/** Candidates from co-purchases, and per category, collection rule category and source attribute value. */
export const RELATED_CANDIDATES_PER_SIGNAL = 100;
/** Related candidates scored in all (cart sources and large manual collections can add more). */
export const RELATED_CANDIDATE_LIMIT = 1_000;

export type ProductRecommendationReason = "also_bought" | "similar" | "popular" | "new_arrivals";

export interface ProductRecommendationItem {
    id: string;
    name: string;
    slug: string;
    price: number;
    discountType: string | null;
    discountPercentage: number;
    discountAmount: number;
    discountedPrice: number;
    priceVaries: boolean;
    freeDelivery: boolean;
    categoryId: string | null;
    hasVariants: boolean;
    availableForSale: boolean;
    quickAddEligible: boolean;
    imageUrl: string | null;
    imageMediaId: string | null;
    imageAlt: string | null;
    secondaryImageUrl: string | null;
    imageAspect: number | null;
    createdAt: string | null;
    /** Published-review average and count; null without a published review. */
    rating: CardRating;
}

export interface ProductRecommendations {
    /**
     * What the list mostly is, so the storefront can title it honestly:
     * `also_bought` ("Customers also bought") only when at least half the list
     * is real co-purchase data; `similar` ("You might also like"); and for
     * lists without source products `popular` or `new_arrivals`.
     */
    reason: ProductRecommendationReason;
    products: ProductRecommendationItem[];
}

export interface ProductRecommendationInput {
    productIds?: readonly string[];
    limit?: number;
    /** A market-keyed read's market pricing (null at the root). */
    pricing?: MarketPricing | null;
}

export function normalizeRecommendationSourceIds(ids: readonly string[] | string | undefined): string[] {
    const list = typeof ids === "string" ? ids.split(",") : ids ?? [];
    return Array.from(new Set(
        list.map((id) => id.trim()).filter((id) => id.length > 0 && id.length <= 180),
    )).slice(0, MAX_RECOMMENDATION_SOURCE_IDS);
}

function normalizeLimit(limit: number | undefined): number {
    if (limit === undefined || !Number.isFinite(limit)) return DEFAULT_RECOMMENDATION_LIMIT;
    return Math.min(Math.max(Math.trunc(limit), 1), MAX_RECOMMENDATION_LIMIT);
}

/** A stored collection id list, or an empty list for a malformed config (json_each fails closed on Postgres). */
function collectionIdList(configColumn: string, key: "productIds" | "categoryIds"): SQL {
    return sql.raw(`json_each(CASE WHEN json_valid(${configColumn}) THEN CASE WHEN json_type(${configColumn}, '$.${key}') = 'array' THEN ${configColumn} ELSE '{"${key}":[]}' END ELSE '{"${key}":[]}' END, '$.${key}')`);
}

function activeCollectionSql(collection: string, dynamic: boolean): string {
    const source = `COALESCE(CASE WHEN json_valid(${collection}.config) THEN json_extract(${collection}.config, '$.source') END, 'manual')`;
    return `${collection}.is_active = 1 AND ${collection}.deleted_at IS NULL AND ${source} ${dynamic ? "=" : "<>"} 'dynamic'`;
}

type RecommendationCardRow = {
    id: string;
    name: string;
    slug: string;
    basePriceMinor: number;
    discountType: string | null;
    discountBps: number;
    discountAmountMinor: number;
    effectivePriceMinor: number;
    maxBuyerPriceMinor: number;
    freeDelivery: boolean;
    categoryId: string | null;
    hasCustomerOptions: number | boolean;
    availableForSale: number | boolean;
    quickAddEligible: number | boolean;
    createdAt: number;
    storeCurrencyCode: string | null;
    ratingAvgCenti: number | null;
    reviewCount: number | null;
};

/** One ranked product: its id and the signals that placed it (no card columns). */
type RankedRecommendationRow = {
    id: string;
    alsoBoughtBuyers: number;
    relatedScore: number;
    popularBuyers: number;
    popularOrdering: number;
};


/** Rows of `statement` under the given column names (a batchable read on every provider). */
function rankingRead(db: Database, fields: readonly string[], statement: SQL) {
    return db
        .select(Object.fromEntries(fields.map((field) => [field, sql`ranking_read.${sql.raw(field)}`])) as Record<string, SQL<unknown>>)
        .from(sql`(${statement}) AS ranking_read`);
}

type Row = Record<string, unknown>;
const count = (value: unknown) => Number(value ?? 0);
const text = (value: unknown) => (value === null || value === undefined ? null : String(value));
const parsedJson = <T>(json: unknown): T[] => (typeof json === "string" ? JSON.parse(json) as T[] : []);
const idRows = (ids: Iterable<string>) => sql`json_each(${JSON.stringify([...ids])})`;
const idList = (ids: Iterable<string>) => sql`(SELECT CAST(value AS TEXT) FROM ${idRows(ids)})`;
const n = (value: number) => sql.raw(String(value));

/**
 * Text in the order the id columns sort it (SQLite's BINARY, PostgreSQL's
 * "C"): code points, so a surrogate pair follows U+E000..U+FFFF.
 */
function binaryOrder(left: string, right: string): number {
    const place = (unit: number) => (unit >= 0xe000 ? unit - 0x800 : unit >= 0xd800 ? unit + 0x2000 : unit);
    for (let index = 0; index < Math.min(left.length, right.length); index += 1) {
        const a = left.charCodeAt(index);
        const b = right.charCodeAt(index);
        if (a !== b) return place(a) - place(b);
    }
    return left.length - right.length;
}

/**
 * Rankings whose sources are read together: three round trips for all of
 * them, whatever their number. Products of one category share its newest
 * products and their facts.
 */
const RANKINGS_PER_READ = 40;
/** Candidate ids bound per statement: under 350 KB with 64-byte ids (D1 refuses a value past 2 MB). */
const CANDIDATES_PER_STATEMENT = 5_000;

/** The window's popular products (most buyers, then newest, then id), the newest eligible ones, and the window's exit. */
type Popularity = {
    popular: Array<{ id: string; buyers: number; createdAt: number }>;
    buyers: ReadonlyMap<string, number>;
    newest: string[];
    exitsAt: unknown;
};

/**
 * The store-wide popularity, read once for every ranking of a call: distinct
 * buyers among the window's latest order/product pairs, and the `tail`
 * newest eligible products. Each ranking drops its own sources from both.
 */
function popularityReads(db: Database, tail: number) {
    const sample = sql`SELECT sample.product_id, sample.buyer, sample.created_at
        FROM recommendation_order_products AS sample
        WHERE sample.created_at >= unixepoch() - ${n(POPULAR_WINDOW_SECONDS)}
        ORDER BY sample.created_at DESC, sample.product_id DESC, sample.buyer DESC
        LIMIT ${n(POPULAR_SAMPLE_PAIRS)}`;
    return [
        rankingRead(db, ["id", "buyers", "oldest", "created_at"], sql`
            SELECT popular.product_id AS id, popular.buyers, popular.oldest, buyer_state.product_created_at AS created_at
            FROM (
                SELECT pair.product_id, COUNT(DISTINCT pair.buyer) AS buyers, MIN(pair.created_at) AS oldest FROM (${sample}) AS pair GROUP BY pair.product_id
            ) AS popular
            LEFT JOIN product_buyer_state AS buyer_state ON buyer_state.product_id = popular.product_id
                AND +buyer_state.is_public = 1 AND buyer_state.available_for_sale = 1`),
        rankingRead(db, ["id", "created_at"], sql`
            SELECT newest.product_id AS id, newest.product_created_at AS created_at
            FROM product_buyer_state AS newest WHERE newest.is_public = 1 AND newest.available_for_sale = 1
            ORDER BY newest.product_created_at DESC, newest.product_id LIMIT ${n(tail)}`),
    ];
}

function popularityFrom([sampled, newestRows]: Row[][]): Popularity {
    const oldest = sampled!.reduce((least, row) => Math.min(least, count(row.oldest)), Number.POSITIVE_INFINITY);
    // A sampled product no longer listed has no buyer state here: it dates the window's exit alone.
    const popular = sampled!.filter((row) => row.created_at !== null)
        .map((row) => ({ id: String(row.id), buyers: count(row.buyers), createdAt: count(row.created_at) }))
        .sort((a, b) => b.buyers - a.buyers || b.createdAt - a.createdAt || binaryOrder(a.id, b.id));
    return {
        popular,
        buyers: new Map(popular.map((row) => [row.id, row.buyers])),
        newest: newestRows!.map((row) => ({ id: String(row.id), createdAt: count(row.created_at) }))
            .sort((a, b) => b.createdAt - a.createdAt || binaryOrder(a.id, b.id)).map((row) => row.id),
        exitsAt: Number.isFinite(oldest) ? oldest + POPULAR_WINDOW_SECONDS + 1 : null,
    };
}

/** What the sources of several rankings are: their categories, price bands, attribute values and collections. */
function sourceReads(db: Database, sourceIds: Iterable<string>) {
    const ids = [...sourceIds];
    const bandPrice = effectivePriceMinorSql({
        priceMinor: sql.raw("band_sku.price_minor"),
        discountType: sql.raw("band_sku.discount_type"),
        discountBps: sql.raw("band_sku.discount_bps"),
        discountAmountMinor: sql.raw("band_sku.discount_amount_minor"),
    }, {
        discountType: sql.raw("band_product.discount_type"),
        discountBps: sql.raw("band_product.discount_bps"),
        discountAmountMinor: sql.raw("band_product.discount_amount_minor"),
    });
    const configList = (key: "productIds" | "categoryIds") => collectionIdList("collection.config", key);
    return [
        rankingRead(db, ["id", "category_id"], sql`
            SELECT source_product.id, ${publishedCategoryIdSet(sql`${categories.id} = source_product.category_id`)} AS category_id
            FROM products AS source_product WHERE source_product.id IN ${idList(ids)}`),
        rankingRead(db, ["id", "min_price", "max_price"], sql`
            SELECT band_sku.product_id AS id, MIN(${bandPrice}) AS min_price, MAX(${bandPrice}) AS max_price
            FROM product_variants AS band_sku
            INNER JOIN products AS band_product ON band_product.id = band_sku.product_id
            WHERE band_sku.product_id IN ${idList(ids)}
              AND +band_sku.deleted_at IS NULL AND band_sku.id <> 'default'
              AND ${operationalSkuRowPredicate("band_sku")}
            GROUP BY band_sku.product_id`),
        rankingRead(db, ["id", "attribute_id", "value"], sql`
            SELECT source_value.product_id AS id, source_value.attribute_id, source_value.value
            FROM product_attribute_values AS source_value
            INNER JOIN product_attributes AS attribute
                ON attribute.id = source_value.attribute_id AND attribute.deleted_at IS NULL
            WHERE source_value.product_id IN ${idList(ids)}`),
        // Manual collections holding a source, and every dynamic one with a published rule category.
        rankingRead(db, ["id", "product_ids", "category_ids"], sql`
            SELECT collection.id,
                (SELECT json_group_array(CAST(member.value AS TEXT)) FROM ${configList("productIds")} AS member) AS product_ids,
                NULL AS category_ids
            FROM collections AS collection
            WHERE ${sql.raw(activeCollectionSql("collection", false))}
              AND EXISTS (SELECT 1 FROM ${configList("productIds")} AS hit WHERE CAST(hit.value AS TEXT) IN ${idList(ids)})
            UNION ALL
            SELECT collection.id, NULL,
                (SELECT json_group_array(CAST(rule.value AS TEXT)) FROM ${configList("categoryIds")} AS rule
                    WHERE CAST(rule.value AS TEXT) IN (SELECT id FROM categories WHERE status = 'published' AND deleted_at IS NULL))
            FROM collections AS collection
            WHERE ${sql.raw(activeCollectionSql("collection", true))}`),
    ];
}

/**
 * Who bought a ranking's sources and what else those orders held: its latest
 * order lines (order_items_product_recent_idx), then their real orders' time
 * and buyer by primary key (the LEFT JOIN keeps the bounded sample outer; a
 * line of no real order has none); an order's pairs share its buyer.
 */
function coPurchaseRead(db: Database, sourceIds: Iterable<string>) {
    const ids = [...sourceIds];
    const since = sql`unixepoch() - ${n(ALSO_BOUGHT_WINDOW_SECONDS)}`;
    return rankingRead(db, ["peers", "exits_at"], sql`
        WITH rec_source_orders AS MATERIALIZED (
            SELECT source_line.order_id, source_pair.created_at
            FROM (
                SELECT line.order_id, line.product_id FROM order_items AS line
                WHERE line.product_id IN ${idList(ids)} AND line.created_at >= ${since}
                ORDER BY line.created_at DESC, line.order_id DESC
                LIMIT ${n(ALSO_BOUGHT_SOURCE_ORDERS)}
            ) AS source_line
            LEFT JOIN recommendation_order_products AS source_pair
                ON source_pair.order_id = source_line.order_id AND source_pair.product_id = source_line.product_id
            WHERE source_pair.created_at >= ${since}
        )
        SELECT (SELECT json_group_array(json_object('id', product_id, 'buyers', buyers)) FROM (
                SELECT peer.product_id, COUNT(DISTINCT peer.buyer) AS buyers
                FROM recommendation_order_products AS peer
                WHERE peer.order_id IN (SELECT order_id FROM rec_source_orders)
                GROUP BY peer.product_id
            ) AS co) AS peers,
            (SELECT MIN(created_at) FROM rec_source_orders) + ${n(ALSO_BOUGHT_WINDOW_SECONDS + 1)} AS exits_at`);
}

/** Each category's newest public products and each attribute value's first products, one covering index range each. */
function peerReads(db: Database, categoryIds: Iterable<string>, values: ReadonlyArray<{ attribute: string; value: string }>, categoryPeers: number) {
    return [
        rankingRead(db, ["id", "peers"], sql`
            SELECT CAST(wanted.value AS TEXT) AS id, (
                SELECT json_group_array(json_object('id', newest_peer.product_id, 'at', newest_peer.product_created_at)) FROM (
                    SELECT newest.product_id, newest.product_created_at FROM product_buyer_state AS newest
                    WHERE newest.is_public = 1 AND newest.category_id = CAST(wanted.value AS TEXT)
                    ORDER BY newest.product_created_at DESC, newest.product_id LIMIT ${n(categoryPeers)}
                ) AS newest_peer) AS peers
            FROM ${idRows(categoryIds)} AS wanted`),
        rankingRead(db, ["attribute_id", "value", "peers"], sql`
            SELECT CAST(json_extract(wanted.value, '$.attribute') AS TEXT) AS attribute_id,
                CAST(json_extract(wanted.value, '$.value') AS TEXT) AS value, (
                SELECT json_group_array(value_peer.product_id) FROM (
                    SELECT first_value.product_id FROM product_attribute_values AS first_value
                    WHERE first_value.attribute_id = CAST(json_extract(wanted.value, '$.attribute') AS TEXT)
                      AND first_value.value = CAST(json_extract(wanted.value, '$.value') AS TEXT)
                    ORDER BY first_value.product_id LIMIT ${n(RELATED_CANDIDATES_PER_SIGNAL)}
                ) AS value_peer) AS peers
            FROM json_each(${JSON.stringify(values)}) AS wanted`),
    ];
}

/** The candidates still public and buyable, and their values of the sources' attributes. */
function candidateReads(db: Database, ids: readonly string[], attributeIds: Iterable<string>) {
    const attributes = [...attributeIds];
    return [
        rankingRead(db, ["id", "category_id", "from_minor", "created_at"], sql`
            SELECT candidate.product_id AS id, candidate.category_id, candidate.from_minor, candidate.product_created_at AS created_at
            FROM ${idRows(ids)} AS wanted CROSS JOIN product_buyer_state AS candidate
            WHERE candidate.product_id = wanted.value AND +candidate.is_public = 1 AND candidate.available_for_sale = 1`),
        ...(attributes.length > 0 ? [rankingRead(db, ["id", "attribute_id", "value"], sql`
            SELECT shared.product_id AS id, shared.attribute_id, shared.value
            FROM ${idRows(ids)} AS wanted CROSS JOIN product_attribute_values AS shared
            WHERE shared.product_id = wanted.value AND +shared.attribute_id IN ${idList(attributes)}`)] : []),
    ];
}

type Candidate = { id: string; categoryId: string | null; fromMinor: number | null; createdAt: number; values: Map<string, string> };
type CollectionLink = { id: string; products: Set<string>; categories: Set<string> };

/** One ranking's sources, and what its pool and scores are made from. */
type RankingSource = {
    sources: ReadonlySet<string>;
    categories: Set<string>;
    collections: CollectionLink[];
    /** The sources' distinct values, by attribute. */
    values: Map<string, Set<string>>;
    band: { min: number; max: number } | null;
    /** Distinct buyers of each co-purchased product. */
    coBuyers: Map<string, number>;
    exitsAt: unknown;
};

/** The first `limit` ids in id order, as every cap on a candidate set breaks its ties. */
const firstIds = (ids: Iterable<string>, limit: number) => {
    const list = [...ids];
    return list.length <= limit ? list : list.sort(binaryOrder).slice(0, limit);
};

/** The related candidates (public or not; `rankCandidates` keeps the buyable ones), RELATED_CANDIDATE_LIMIT in all. */
function relatedPool(source: RankingSource, categoryPeers: ReadonlyMap<string, string[]>, valuePeers: ReadonlyMap<string, string[]>): string[] {
    const outside = (id: string) => !source.sources.has(id);
    const pool = new Set([...source.coBuyers].sort((a, b) => b[1] - a[1] || binaryOrder(a[0], b[0]))
        .slice(0, RELATED_CANDIDATES_PER_SIGNAL).map(([id]) => id));
    for (const link of source.collections) for (const id of link.products) pool.add(id);
    for (const category of new Set([...source.categories, ...source.collections.flatMap((link) => [...link.categories])])) {
        for (const id of (categoryPeers.get(category) ?? []).filter(outside).slice(0, RELATED_CANDIDATES_PER_SIGNAL)) pool.add(id);
    }
    const shared = new Map<string, number>();
    for (const [attribute, values] of source.values) for (const value of values) {
        for (const id of valuePeers.get(JSON.stringify([attribute, value])) ?? []) shared.set(id, (shared.get(id) ?? 0) + 1);
    }
    for (const [id] of [...shared].sort((a, b) => b[1] - a[1] || binaryOrder(a[0], b[0])).slice(0, RELATED_CANDIDATES_PER_SIGNAL)) pool.add(id);
    return firstIds(pool, RELATED_CANDIDATE_LIMIT);
}

/** Scores a ranking's candidates: co-purchases first, then similarity, then popularity, newest and id. */
function rankCandidates(source: RankingSource, candidates: Iterable<Candidate>, popularity: Popularity, limit: number): RankedRecommendationRow[] {
    // Popularity orders the list only when it can fill at least half of what the store can show.
    const outside = (id: string) => !source.sources.has(id);
    const population = Math.min(limit, popularity.newest.filter(outside).length);
    const witnesses = popularity.popular.filter((row) => row.buyers >= MIN_POPULAR_BUYERS && outside(row.id)).length;
    const popularOrders = 2 * Math.min(witnesses, Math.ceil(limit / 2)) >= population;
    return [...candidates].filter((candidate) => outside(candidate.id)).map((candidate) => {
        const alsoBoughtBuyers = source.coBuyers.get(candidate.id) ?? 0;
        const collections = source.collections.filter((link) => link.products.has(candidate.id)
            || (candidate.categoryId !== null && link.categories.has(candidate.categoryId))).length;
        const attributes = [...candidate.values].filter(([attribute, value]) => source.values.get(attribute)?.has(value)).length;
        const relatedScore = (candidate.categoryId !== null && source.categories.has(candidate.categoryId) ? 40 : 0)
            + 25 * Math.min(collections, 2) + 10 * Math.min(attributes, 5) + (alsoBoughtBuyers === 1 ? 20 : 0);
        const inBand = source.band !== null && candidate.fromMinor !== null
            && candidate.fromMinor * 100 >= source.band.min * 60 && candidate.fromMinor * 100 <= source.band.max * 140;
        const popularBuyers = popularity.buyers.get(candidate.id) ?? 0;
        return {
            candidate,
            alsoBought: alsoBoughtBuyers >= MIN_ALSO_BOUGHT_BUYERS ? alsoBoughtBuyers : 0,
            affinity: relatedScore + (inBand && (relatedScore > 0 || alsoBoughtBuyers > 0) ? 15 : 0),
            row: {
                id: candidate.id, alsoBoughtBuyers, relatedScore, popularBuyers,
                popularOrdering: popularOrders && popularBuyers >= MIN_POPULAR_BUYERS ? popularBuyers : 0,
            },
        };
    }).sort((a, b) => b.alsoBought - a.alsoBought || b.affinity - a.affinity || b.row.popularOrdering - a.row.popularOrdering
        || b.candidate.createdAt - a.candidate.createdAt || binaryOrder(a.candidate.id, b.candidate.id))
        .slice(0, limit).map((entry) => entry.row);
}

/**
 * The ranking for up to `limit` rows (the request path caps it at 12; the
 * refresh job stores 24). It scores only a bounded candidate pool: the most
 * co-bought peers of the source's latest orders, the newest public products
 * of the source and collection-rule categories, manual collection members
 * and the first products sharing each source attribute value
 * (RELATED_CANDIDATES_PER_SIGNAL each, ties cut by id), plus the `limit`
 * most popular and newest eligible products. The unrelated tail orders by
 * popularity, then newest, so those last two parts make it exact. Card
 * columns are read afterwards for the few rows kept
 * (`loadRecommendationCards`). Internal to the catalog domain.
 */
export async function rankRecommendationRows(
    db: Database,
    sourceIds: readonly string[],
    limit: number,
): Promise<RankedRecommendationRow[]> {
    const [ranking] = await rankRecommendationLists(db, [sourceIds], limit);
    if (ranking!.validUntil !== null) deps.validUntil(ranking!.validUntil);
    return ranking!.rows;
}

/**
 * Several rankings (the refresh's products), RANKINGS_PER_READ at a time in
 * three round trips: what the sources are, their peers, and each distinct
 * candidate's facts once. Rows are scored here, not in SQL, so rankings that
 * share candidates (a category's products do) share their reads, and the
 * store-wide popularity is read once per call. Only the background refresh
 * ranks, after the response.
 */
export async function rankRecommendationLists(
    db: Database,
    sourceSets: readonly (readonly string[])[],
    limit: number,
): Promise<Array<{ rows: RankedRecommendationRow[]; validUntil: number | null }>> {
    deps.listMembership("all");
    // Any candidate may enter the result when its price score or buyability changes.
    deps.listOrder("price", "all");
    deps.listOrder("band", "all");
    declareRequestedProducts(sourceSets.flat());
    deps.anyCategory();
    deps.anyCollection();
    deps.anyAttribute();
    const rankings: Array<{ rows: RankedRecommendationRow[]; validUntil: number | null }> = [];
    const widest = Math.max(0, ...sourceSets.map((ids) => new Set(ids).size));
    const read = async (statements: unknown[]) => await db.batch(statements as never) as unknown as Row[][];
    let popularity: Popularity | undefined;
    for (let start = 0; start < sourceSets.length; start += RANKINGS_PER_READ) {
        const sets = sourceSets.slice(start, start + RANKINGS_PER_READ).map((ids) => new Set(ids));
        const all = new Set(sets.flatMap((ids) => [...ids]));
        // Round trip 1: the sources, and the call's popularity with the first of them.
        const shared = popularity ? [] : popularityReads(db, limit + widest);
        const first = await read([...shared, ...sourceReads(db, all), ...sets.map((ids) => coPurchaseRead(db, ids))]);
        popularity ??= popularityFrom(first.slice(0, shared.length));
        const [productRows, bandRows, valueRows, collectionRows, ...coRows] = first.slice(shared.length) as [Row[], Row[], Row[], Row[], ...Row[][]];
        const links = collectionRows.map((row): CollectionLink => ({
            id: String(row.id),
            products: new Set(parsedJson<string | null>(row.product_ids).filter((id) => id !== null)),
            categories: new Set(parsedJson<string | null>(row.category_ids).filter((id) => id !== null)),
        }));
        const sources = sets.map((ids, index): RankingSource => {
            const own = (rows: Row[]) => rows.filter((row) => ids.has(String(row.id)));
            const categoryIds = new Set(own(productRows).flatMap((row) => row.category_id === null ? [] : [String(row.category_id)]));
            const bands = own(bandRows).filter((row) => row.min_price !== null);
            const values = new Map<string, Set<string>>();
            for (const row of own(valueRows)) {
                const attribute = String(row.attribute_id);
                values.set(attribute, (values.get(attribute) ?? new Set()).add(String(row.value)));
            }
            const co = coRows[index]![0] ?? {};
            return {
                sources: ids,
                categories: categoryIds,
                collections: links.filter((link) => [...ids].some((id) => link.products.has(id)) || [...categoryIds].some((id) => link.categories.has(id))),
                values,
                band: bands.length === 0 ? null : {
                    min: Math.min(...bands.map((row) => count(row.min_price))), max: Math.max(...bands.map((row) => count(row.max_price))),
                },
                coBuyers: new Map(parsedJson<{ id: string; buyers: number }>(co.peers)
                    .filter((row) => !ids.has(row.id)).map((row) => [row.id, count(row.buyers)])),
                exitsAt: co.exits_at ?? null,
            };
        });
        // Round trip 2: the peers of every distinct category and attribute value.
        const peerCategories = new Set(sources.flatMap((source) => [...source.categories, ...source.collections.flatMap((link) => [...link.categories])]));
        const peerValues = [...new Set(sources.flatMap((source) => [...source.values].flatMap(([attribute, values]) =>
            [...values].map((value) => JSON.stringify([attribute, value])))))];
        const [categoryRows, valuePeerRows] = peerCategories.size + peerValues.length === 0 ? [[], []] : await read(peerReads(db, peerCategories,
            peerValues.map((key) => { const [attribute, value] = JSON.parse(key) as [string, string]; return { attribute, value }; }),
            RELATED_CANDIDATES_PER_SIGNAL + widest));
        const categoryPeers = new Map(categoryRows!.map((row) => [String(row.id), parsedJson<{ id: string; at: number }>(row.peers)
            .sort((a, b) => count(b.at) - count(a.at) || binaryOrder(a.id, b.id)).map((peer) => peer.id)]));
        const valuePeers = new Map(valuePeerRows!.map((row) => [JSON.stringify([row.attribute_id, row.value]), parsedJson<string>(row.peers)]));
        const pools = sources.map((source) => new Set([
            ...relatedPool(source, categoryPeers, valuePeers),
            ...popularity!.popular.filter((row) => !source.sources.has(row.id)).slice(0, limit).map((row) => row.id),
            ...popularity!.newest.filter((id) => !source.sources.has(id)).slice(0, limit),
        ]));
        // Round trip 3: every distinct candidate's facts, once.
        const ids = [...new Set(pools.flatMap((pool) => [...pool]))];
        const attributeIds = new Set(sources.flatMap((source) => [...source.values.keys()]));
        const statements = Array.from({ length: Math.ceil(ids.length / CANDIDATES_PER_STATEMENT) }, (_, index) =>
            candidateReads(db, ids.slice(index * CANDIDATES_PER_STATEMENT, (index + 1) * CANDIDATES_PER_STATEMENT), attributeIds));
        const facts = statements.length === 0 ? [] : await read(statements.flat());
        const candidates = new Map<string, Candidate>();
        const perStatement = attributeIds.size > 0 ? 2 : 1;
        for (const rows of facts.filter((_, index) => index % perStatement === 0)) for (const row of rows) {
            candidates.set(String(row.id), {
                id: String(row.id), categoryId: text(row.category_id), createdAt: count(row.created_at), values: new Map(),
                fromMinor: row.from_minor === null ? null : count(row.from_minor),
            });
        }
        if (perStatement === 2) for (const rows of facts.filter((_, index) => index % 2 === 1)) for (const row of rows) {
            candidates.get(String(row.id))?.values.set(String(row.attribute_id), String(row.value));
        }
        sources.forEach((source, index) => {
            // Inclusive windows stop including an order one second after its boundary.
            // An empty, quiet store has no deadline, never a routine TTL.
            const exits = [popularity!.exitsAt, source.exitsAt].filter((at) => at !== null).map(Number);
            rankings.push({
                rows: rankCandidates(source, [...pools[index]!].flatMap((id) => candidates.get(id) ?? []), popularity!, limit),
                validUntil: exits.length > 0 ? Math.min(...exits) * 1000 : null,
            });
        });
    }
    return rankings;
}

/** Card columns of the given public products (at most 24 ids, one JSON parameter). */
async function loadRecommendationCards(
    db: Database,
    ids: readonly string[],
    translation: TranslationScope | null,
): Promise<Map<string, RecommendationCardRow>> {
    if (ids.length === 0) return new Map();
    const cardSku = buyerStateCardSku();
    const rows = await db
        .select({
            id: products.id,
            name: products.name,
            slug: products.slug,
            ...translationColumns(translation, "product", products.id, { fields: PRODUCT_CARD_FIELDS }),
            ...buyerStatePricingSelection(cardSku),
            freeDelivery: products.freeDelivery,
            categoryId: products.categoryId,
            hasCustomerOptions: buyerState.hasCustomerOptions,
            availableForSale: buyerState.availableForSale,
            quickAddEligible: quickAddEligibleSql({
                availableForSale: buyerState.availableForSale,
                hasCustomerOptions: buyerState.hasCustomerOptions,
                effectivePriceMinor: buyerState.fromMinor,
            }).as("recommendation_quick_add_eligible"),
            createdAt: sql<number>`CAST(${products.createdAt} AS INTEGER)`.as("rec_created_at"),
            storeCurrencyCode: storeCurrencyCodeSql().as("rec_store_currency_code"),
            ratingAvgCenti: reviewStats.ratingAvgCenti,
            reviewCount: reviewStats.reviewCount,
        })
        .from(buyerState)
        .innerJoin(products, eq(products.id, buyerState.productId))
        .leftJoin(cardSku, buyerStateCardSkuJoin(cardSku))
        .leftJoin(reviewStats, reviewStatsJoin(products.id))
        .where(sql`${buyerState.productId} IN (SELECT CAST(value AS TEXT) FROM json_each(${JSON.stringify(ids)}))`)
        .all() as RecommendationCardRow[];
    return new Map(rows.map((row) => [row.id, row]));
}

/** Why one ranked row is on the list, as stored in `product_recommendations.reason`. */
export function recommendationRowReason(row: {
    alsoBoughtBuyers: number;
    relatedScore: number;
    popularOrdering: number;
}): ProductRecommendationReason {
    if (Number(row.alsoBoughtBuyers) >= MIN_ALSO_BOUGHT_BUYERS) return "also_bought";
    if (Number(row.relatedScore) > 0) return "similar";
    if (Number(row.popularOrdering) > 0) return "popular";
    return "new_arrivals";
}

/** The list reason of ranked rows ("at least half" rules). Internal to the catalog domain. */
export function recommendationReason(
    rows: readonly RankedRecommendationRow[],
    hasSources: boolean,
): ProductRecommendationReason {
    const atLeastHalf = (count: number) => count > 0 && count * 2 >= rows.length;
    const alsoBought = rows.filter((row) => Number(row.alsoBoughtBuyers) >= MIN_ALSO_BOUGHT_BUYERS).length;
    if (hasSources && atLeastHalf(alsoBought)) return "also_bought";
    const related = rows.filter((row) => Number(row.relatedScore) > 0).length;
    if (hasSources && atLeastHalf(alsoBought + related)) return "similar";
    if (atLeastHalf(rows.filter((row) => Number(row.popularOrdering) > 0).length)) return "popular";
    // A source product with nothing related falls back to the store's newest
    // products; saying "You might also like" would still be honest there.
    return hasSources ? "similar" : "new_arrivals";
}

/**
 * The list reason from stored per-row reasons, by the same "at least half"
 * rules as a live ranking (a stored list always has its source product).
 */
function storedRecommendationReason(reasons: readonly ProductRecommendationReason[]): ProductRecommendationReason {
    const atLeastHalf = (count: number) => count > 0 && count * 2 >= reasons.length;
    const alsoBought = reasons.filter((reason) => reason === "also_bought").length;
    if (atLeastHalf(alsoBought)) return "also_bought";
    return "similar";
}

type StoredRecommendationRow = RecommendationCardRow & {
    reason: ProductRecommendationReason;
    isPublic: number | boolean | null;
};

/**
 * One product's stored rows (at most 24, by primary key), with each
 * recommended product's current buyer state; null when never computed.
 */
async function readStoredRecommendations(
    db: Database,
    productId: string,
    limit: number,
    translation: TranslationScope | null,
): Promise<{ reason: ProductRecommendationReason; rows: RecommendationCardRow[] } | null> {
    deps.recommendations(productId);
    const cardSku = buyerStateCardSku();
    const stored = await db
        .select({
            id: products.id,
            name: products.name,
            slug: products.slug,
            ...translationColumns(translation, "product", products.id, { fields: PRODUCT_CARD_FIELDS }),
            ...buyerStatePricingSelection(cardSku),
            freeDelivery: products.freeDelivery,
            categoryId: products.categoryId,
            hasCustomerOptions: buyerState.hasCustomerOptions,
            availableForSale: buyerState.availableForSale,
            quickAddEligible: quickAddEligibleSql({
                availableForSale: buyerState.availableForSale,
                hasCustomerOptions: buyerState.hasCustomerOptions,
                effectivePriceMinor: buyerState.fromMinor,
            }).as("stored_recommendation_quick_add_eligible"),
            isPublic: buyerState.isPublic,
            createdAt: sql<number>`CAST(${products.createdAt} AS INTEGER)`.as("rec_created_at"),
            reason: productRecommendations.reason,
            storeCurrencyCode: storeCurrencyCodeSql().as("rec_store_currency_code"),
            ratingAvgCenti: reviewStats.ratingAvgCenti,
            reviewCount: reviewStats.reviewCount,
        })
        .from(productRecommendations)
        .leftJoin(buyerState, eq(buyerState.productId, productRecommendations.recommendedProductId))
        .leftJoin(products, eq(products.id, productRecommendations.recommendedProductId))
        .leftJoin(cardSku, buyerStateCardSkuJoin(cardSku))
        .leftJoin(reviewStats, reviewStatsJoin(productRecommendations.recommendedProductId))
        .where(eq(productRecommendations.productId, productId))
        .orderBy(asc(productRecommendations.position))
        .all() as StoredRecommendationRow[];
    if (stored.length === 0) return null;
    // A stored product hidden now (not public, sold out) shows again when its
    // own buyer state changes; rec:<source> covers the stored order.
    deps.products(stored.map((row) => row.id));
    const shown = stored
        .filter((row) => Boolean(row.isPublic) && Boolean(row.availableForSale) && row.id !== null)
        .slice(0, limit);
    return {
        reason: storedRecommendationReason(shown.map((row) => row.reason)),
        rows: shown.map(({ reason: _reason, isPublic: _isPublic, ...row }) => row),
    };
}

/**
 * Source categories the fallback reads (D1 allows five terms in a compound
 * SELECT: three category windows, the best sellers and the newest), and the
 * newest products it reads from each.
 */
const FALLBACK_CATEGORY_LIMIT = 3;
const FALLBACK_CATEGORY_WINDOW = 48;

type FallbackRow = {
    kind: "source" | "category" | "candidate";
    productId: string;
    inCategory: number;
    soldUnits: number;
    createdAt: number;
    available: number;
};

/**
 * The fallback ranking, one statement of fixed-size index ranges: the newest
 * public products of up to three source categories (48 each), the public best
 * sellers and the newest public products (`window` each). It never reads
 * orders, so an order never changes it; ranked same category, then units sold
 * in 30 days, then newest, then id. `publicSources` are the sources that are
 * public products (the ones worth queueing for a stored list).
 */
async function rankFallbackRows(
    db: Database,
    sourceIds: readonly string[],
    exclude: ReadonlySet<string>,
    limit: number,
): Promise<{ rows: RankedRecommendationRow[]; publicSources: string[] }> {
    declareRequestedProducts(sourceIds);
    const n = (value: number) => sql.raw(String(value));
    const window = n(limit + exclude.size + sourceIds.length);
    const categoryWindow = (slot: number) => sql`SELECT product_id FROM (
            SELECT peer.product_id FROM product_buyer_state AS peer
            WHERE peer.is_public = 1
              AND peer.category_id = (SELECT id FROM fb_categories ORDER BY id LIMIT 1 OFFSET ${n(slot)})
            ORDER BY peer.product_created_at DESC, peer.product_id LIMIT ${n(FALLBACK_CATEGORY_WINDOW)}
        ) AS category_${n(slot)}`;
    const rows = await db.all<FallbackRow>(sql`
        WITH fb_source AS MATERIALIZED (
            SELECT DISTINCT CAST(value AS TEXT) AS product_id FROM json_each(${JSON.stringify(sourceIds)})
        ),
        fb_source_state AS MATERIALIZED (
            SELECT source_state.product_id, source_state.category_id, source_state.is_public
            FROM product_buyer_state AS source_state
            WHERE source_state.product_id IN (SELECT product_id FROM fb_source)
        ),
        fb_categories AS MATERIALIZED (
            SELECT DISTINCT category_id AS id FROM fb_source_state WHERE category_id IS NOT NULL
            ORDER BY category_id LIMIT ${n(FALLBACK_CATEGORY_LIMIT)}
        ),
        fb_window AS (
            ${sql.join(Array.from({ length: FALLBACK_CATEGORY_LIMIT }, (_, slot) => categoryWindow(slot)), sql` UNION `)}
            -- The popularity index drives; the public flag stays a filter (home-lists.ts).
            UNION SELECT product_id FROM (
                SELECT stats.product_id FROM product_sales_stats AS stats
                INNER JOIN product_buyer_state AS popular_state ON popular_state.product_id = stats.product_id
                WHERE stats.sold_30d >= ${n(MIN_POPULAR_UNITS)} AND +popular_state.is_public = 1
                ORDER BY stats.sold_30d DESC, stats.product_id LIMIT ${window}
            ) AS best_sellers
            UNION SELECT product_id FROM (
                SELECT newest.product_id FROM product_buyer_state AS newest WHERE newest.is_public = 1
                ORDER BY newest.product_created_at DESC, newest.product_id LIMIT ${window}
            ) AS newest_window
        )
        SELECT 'category' AS "kind", id AS "productId", 0 AS "inCategory", 0 AS "soldUnits",
            0 AS "createdAt", 0 AS "available"
        FROM fb_categories
        UNION ALL
        SELECT 'source', product_id, 0, 0, 0, 0 FROM fb_source_state WHERE is_public = 1
        UNION ALL
        SELECT 'candidate', candidate.product_id,
            CASE WHEN candidate.category_id IN (SELECT id FROM fb_categories) THEN 1 ELSE 0 END,
            CASE WHEN stats.sold_30d >= ${n(MIN_POPULAR_UNITS)} THEN stats.sold_30d ELSE 0 END,
            CAST(candidate.product_created_at AS INTEGER),
            CASE WHEN candidate.is_public = 1 AND candidate.available_for_sale = 1 THEN 1 ELSE 0 END
        FROM fb_window AS pool
        INNER JOIN product_buyer_state AS candidate ON candidate.product_id = pool.product_id
        LEFT JOIN product_sales_stats AS stats ON stats.product_id = pool.product_id
    `);
    // Which products each window holds (the source categories', the public
    // newest) and their order by units sold; every product read, shown or
    // not, since a change to it alone can show it.
    for (const row of rows) if (row.kind === "category") deps.listMembership(categoryScope(row.productId));
    deps.listMembership("all");
    deps.popular();
    const candidates = rows.filter((row) => row.kind === "candidate");
    deps.products(candidates.map((row) => row.productId));
    const publicSources = rows.filter((row) => row.kind === "source").map((row) => row.productId);
    const ranked = candidates
        .filter((row) => Number(row.available) === 1 && !exclude.has(row.productId))
        .sort((a, b) => Number(b.inCategory) - Number(a.inCategory)
            || Number(b.soldUnits) - Number(a.soldUnits)
            || Number(b.createdAt) - Number(a.createdAt)
            || (a.productId < b.productId ? -1 : a.productId > b.productId ? 1 : 0))
        .slice(0, limit)
        .map((row) => ({
            id: row.productId,
            alsoBoughtBuyers: 0,
            relatedScore: Number(row.inCategory) === 1 ? 40 : 0,
            popularBuyers: Number(row.soldUnits),
            popularOrdering: Number(row.soldUnits),
        }));
    return { rows: ranked, publicSources };
}

type PickedRecommendation = { id: string; reason: ProductRecommendationReason };

/**
 * The sources' stored lists merged by position (each source's first row,
 * then each one's second...), without the sources themselves, to products
 * still public and buyable. One statement by primary key, at most 24 rows a
 * source; `missing` are sources without a stored list.
 */
async function readStoredRecommendationIds(
    db: Database,
    sourceIds: readonly string[],
    limit: number,
): Promise<{ picked: PickedRecommendation[]; missing: string[] }> {
    for (const id of sourceIds) deps.recommendations(id);
    const stored = await db
        .select({
            source: productRecommendations.productId,
            position: productRecommendations.position,
            id: productRecommendations.recommendedProductId,
            reason: productRecommendations.reason,
            isPublic: buyerState.isPublic,
            availableForSale: buyerState.availableForSale,
        })
        .from(productRecommendations)
        .leftJoin(buyerState, eq(buyerState.productId, productRecommendations.recommendedProductId))
        .where(sql`${productRecommendations.productId} IN (SELECT CAST(value AS TEXT) FROM json_each(${JSON.stringify(sourceIds)}))`)
        .all();
    // A stored product hidden now shows again when its own buyer state changes.
    deps.products(stored.map((row) => row.id));
    const order = new Map(sourceIds.map((id, index) => [id, index]));
    const sources = new Set(sourceIds);
    const seen = new Set<string>();
    const picked: PickedRecommendation[] = [];
    for (const row of [...stored].sort((a, b) => a.position - b.position
        || (order.get(a.source) ?? 0) - (order.get(b.source) ?? 0))) {
        if (picked.length >= limit) break;
        if (sources.has(row.id) || seen.has(row.id) || !row.isPublic || !row.availableForSale) continue;
        seen.add(row.id);
        picked.push({ id: row.id, reason: row.reason as ProductRecommendationReason });
    }
    const withRows = new Set(stored.map((row) => row.source));
    return { picked, missing: sourceIds.filter((id) => !withRows.has(id)) };
}

/**
 * Fills a list short of `limit` from the fallback (a source without a list,
 * a cart of its own peers, or no sources), and queues the `missing` sources
 * that are public products for the stored refresh.
 */
async function withFallback(
    db: Database,
    sourceIds: readonly string[],
    picked: PickedRecommendation[],
    limit: number,
    missing: readonly string[],
): Promise<PickedRecommendation[]> {
    const exclude = new Set([...sourceIds, ...picked.map((row) => row.id)]);
    const fill = await rankFallbackRows(db, sourceIds, exclude, limit - picked.length);
    const publicSources = new Set(fill.publicSources);
    requestRecommendationRefresh(missing.filter((id) => publicSources.has(id)));
    return [...picked, ...fill.rows.map((row) => ({ id: row.id, reason: recommendationRowReason(row) }))];
}

/** The list reason of picked rows, by the live ranking's "at least half" rules. */
function pickedReason(picked: readonly PickedRecommendation[], hasSources: boolean): ProductRecommendationReason {
    return recommendationReason(picked.map((row) => ({
        id: row.id,
        alsoBoughtBuyers: row.reason === "also_bought" ? MIN_ALSO_BOUGHT_BUYERS : 0,
        relatedScore: row.reason === "similar" ? 1 : 0,
        popularBuyers: 0,
        popularOrdering: row.reason === "popular" ? 1 : 0,
    })), hasSources);
}

/**
 * Which products to recommend (ids and reason, no cards): stored lists, then
 * the fallback for sources without one (queued for the refresh) or for no
 * sources. Never the live ranking.
 */
export async function recommendedProductIds(
    db: Database,
    input: ProductRecommendationInput,
): Promise<{ reason: ProductRecommendationReason; ids: string[] }> {
    const sourceIds = normalizeRecommendationSourceIds(input.productIds);
    const limit = normalizeLimit(input.limit);
    let picked: PickedRecommendation[] = [];
    let missing: string[] = [];
    if (sourceIds.length > 0) {
        const stored = await readStoredRecommendationIds(db, sourceIds, limit);
        picked = stored.picked;
        missing = stored.missing;
        // The stored lists fill it: the fallback is not read (nor declared).
        if (picked.length >= limit) {
            // Sources without a list are queued (the queue keeps only public products).
            requestRecommendationRefresh(missing);
            return { reason: pickedReason(picked, true), ids: picked.map((row) => row.id) };
        }
    }
    picked = await withFallback(db, sourceIds, picked, limit, missing);
    return { reason: pickedReason(picked, sourceIds.length > 0), ids: picked.map((row) => row.id) };
}

/**
 * Recommendations as product cards. One source product reads its stored
 * list and then its card media (two statements, two waves). Several sources
 * read their stored ids; a source without a list, or no source, adds the
 * fallback; then the kept rows' cards and media are read together.
 */
export async function getStorefrontProductRecommendations(
    db: Database,
    input: ProductRecommendationInput,
): Promise<ProductRecommendations> {
    const sourceIds = normalizeRecommendationSourceIds(input.productIds);
    const limit = normalizeLimit(input.limit);
    // A presence page's cards in its language (MARKETS-DESIGN D9).
    const translation = translationScopeOf(input.pricing);
    const stored = sourceIds.length === 1
        ? await readStoredRecommendations(db, sourceIds[0]!, limit, translation)
        : null;
    let reason: ProductRecommendationReason;
    let rows: RecommendationCardRow[];
    let mediaMap: Awaited<ReturnType<typeof loadProductMediaProjections>>;
    if (stored) {
        ({ reason, rows } = stored);
        if (rows.length === 0) return { reason, products: [] };
        const storedRows = rows;
        // A market's list prices (only when one is live) ride beside the media.
        [mediaMap, rows] = await Promise.all([
            loadProductMediaProjections(db, storedRows.map((row) => row.id)),
            marketPriceContextOf(input.pricing).then((market) => priceProductCards(db, market, storedRows)),
        ]);
    } else {
        let ids: string[];
        if (sourceIds.length === 1) {
            // Never computed: serve the fallback until its list is stored
            // (rec:<id>), and queue it when it is a public product.
            const picked = await withFallback(db, sourceIds, [], limit, sourceIds);
            reason = pickedReason(picked, true);
            ids = picked.map((row) => row.id);
        } else {
            ({ reason, ids } = await recommendedProductIds(db, { productIds: sourceIds, limit }));
        }
        if (ids.length === 0) return { reason, products: [] };
        const [cards, media] = await Promise.all([
            loadRecommendationCards(db, ids, translation),
            loadProductMediaProjections(db, ids),
        ]);
        rows = await priceProductCards(db, await marketPriceContextOf(input.pricing), ids.flatMap((id) => cards.get(id) ?? []));
        mediaMap = media;
    }
    if (rows.length === 0) return { reason, products: [] };
    declareProductCards(rows.map((row) => row.id), mediaMap);
    const decimalPlaces = storeDecimalPlacesFromCode(rows[0]?.storeCurrencyCode);
    return {
        reason,
        products: translateRows(translation, "product", rows as Array<RecommendationCardRow & TranslatedRowColumns>, PRODUCT_CARD_FIELDS).map(({
            hasCustomerOptions,
            availableForSale,
            quickAddEligible,
            createdAt,
            storeCurrencyCode: _storeCurrencyCode,
            ratingAvgCenti,
            reviewCount,
            ...row
        }) => ({
            ...presentBuyerPricing(row, decimalPlaces),
            rating: presentCardRating(ratingAvgCenti, reviewCount),
            freeDelivery: Boolean(row.freeDelivery),
            hasVariants: Boolean(hasCustomerOptions),
            availableForSale: Boolean(availableForSale),
            quickAddEligible: Boolean(quickAddEligible),
            ...resolveProductCardImages(mediaMap.get(row.id) ?? []),
            createdAt: unixToDate(createdAt)?.toISOString() ?? null,
        })),
    };
}
