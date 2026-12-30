import type { Database } from "@scalius/database/client";
import { categories, products, productVariants } from "@scalius/database/schema";
import { and, eq, isNull, min, or, sql, type SQL } from "drizzle-orm";

import { publicCategoryConditions } from "../categories";
import { searchTerms } from "@scalius/shared/search-text";
import { storeLimits } from "@scalius/shared/capacity";
import { searchBestFirst, searchMatch, searchRank } from "../../search";
import { allOf } from "../../utils/all-of";
import type { SearchRanking } from "../products";
import { buyerState } from "./buyer-state";
import { deps } from "./declare-deps";

/** The most products a SKU search lists: one page of a parts list. */
const SKU_SEARCH_LIMIT = 50;

const MAX_CATEGORY_SLUG_SEARCH_LENGTH = 160;

/**
 * Matches products whose published category name (or exact slug) matches the
 * query, so "bags" finds products filed under a "Bags" category even when the
 * product title omits the word. On a page in another language (`locale`) its
 * name there counts too: that name sits in the category's own search text, so
 * the index finds the few categories to look at.
 */
export function productCategoryNameMatch(db: Database, query: string, locale?: string): SQL | undefined {
  const categoryIds = matchingCategoryIds(db, query, locale);
  return categoryIds && sql`${products.categoryId} IN (${categoryIds})`;
}

function matchingCategoryIds(db: Database, query: string, locale?: string): SQL | undefined {
  const normalizedSlug = query.trim().toLowerCase();
  const categoryMatch = or(
    searchMatch(db, "categories", query, { column: "name" }),
    normalizedSlug.length <= MAX_CATEGORY_SLUG_SEARCH_LENGTH
      ? eq(categories.slug, normalizedSlug)
      : undefined,
    locale ? translatedCategoryNameMatch(db, query, locale) : undefined,
  );
  if (!categoryMatch) return undefined;

  // A set of matching category ids, not a per-product EXISTS: OR-ed with the
  // products_fts rowid set, both sides stay index lookups instead of forcing
  // a scan of every product (1.4M rows read per search at 30k products).
  return sql`
    SELECT "categories"."id"
    FROM "categories"
    WHERE ${and(...publicCategoryConditions())}
      AND ${categoryMatch}`;
}

/** Every word of the query starts a word of the category's name in `locale`. */
function translatedCategoryNameMatch(db: Database, query: string, locale: string): SQL | undefined {
  const text = searchMatch(db, "categories", query);
  return text && sql`(${text} AND EXISTS (
    SELECT 1 FROM translations AS category_name
    WHERE category_name.resource_type = 'category' AND category_name.resource_id = ${categories.id} AND category_name.locale = ${locale}
      AND ${sql.join(searchTerms(query).map((word) => sql`instr(' ' || category_name.search_name, ${` ${word}`}) > 0`), sql` AND `)}
  ))`;
}

/**
 * Relevance order for product search (Baymard: title and product-type matches
 * first). Tier 0 = every term in the product title, tier 1 = the category name
 * matches, tier 2 = description-only. Inside a tier, FTS5's bm25 with the
 * title weighted 10x the description (`productSearchRank`, on every
 * provider), then the title.
 */
export function productSearchRelevanceOrder(db: Database, query: string, locale?: string): SQL[] {
  const titleMatch = searchMatch(db, "products", query, { column: "name" });
  const categoryMatch = productCategoryNameMatch(db, query, locale);
  const tier = sql`CASE
    WHEN ${titleMatch ?? sql`0 = 1`} THEN 0
    WHEN ${categoryMatch ?? sql`0 = 1`} THEN 1
    ELSE 2
  END`;
  const title = sql`${products.name}`;
  const rank = productSearchRank(db, query);
  return rank ? [tier, rank.score, title] : [tier, title];
}

/**
 * The bm25 score of each product for the query. On D1 it is one set
 * (`search_rank`) the caller LEFT JOINs (`join`) to `products` whenever it
 * orders by productSearchRelevanceOrder: a correlated per-row MATCH re-ran
 * the search for every candidate, 3 s of D1 time for a query such as
 * "gaming" whose category match brings in thousands of products.
 */
export function productSearchRank(db: Database, query: string) {
  return searchRank(db, "products", query, { alias: "search_rank", weights: PRODUCT_WEIGHTS });
}

/** A product's title against its description. */
const PRODUCT_WEIGHTS = [10, 1];

/** The most products a best-match search without a filter ranks: a hundred pages of twenty. */
export function searchBestMatchLimit(): number {
  return Math.min(2_000, storeLimits().lists.facetLiveProducts);
}

/**
 * What a best-match search without a filter lists: the public products whose
 * words match best and those filed under a matching category, at most
 * `searchBestMatchLimit` of each. A word half the catalogue holds ("shirt")
 * is then as cheap as one on a thousand products; a search with fewer matches
 * lists exactly what `searchMatch` finds, in the order of
 * `productSearchRelevanceOrder`. A search with a filter still reads every
 * match, or the filter would miss the weaker ones. Undefined where the
 * provider's index cannot hand its matches over best first (`searchBestFirst`).
 */
export function productSearchBestMatches(db: Database, query: string, locale?: string): { productIds: SQL; page: (window: SQL) => SQL } | undefined {
  const words = searchBestFirst(db, "products", query, { weights: PRODUCT_WEIGHTS });
  const title = searchBestFirst(db, "products", query, { weights: PRODUCT_WEIGHTS, column: "name" });
  if (!words || !title) return undefined;
  const limit = sql.raw(String(searchBestMatchLimit()));
  const categoryIds = matchingCategoryIds(db, query, locale);
  // CROSS JOIN keeps the index outer: it is read best first, until enough public products are found.
  const found = sql`
    SELECT by_words.product_id, by_words.score FROM (
      SELECT best_state.product_id AS product_id, best_match.rank AS score
      FROM ${words.from}
      CROSS JOIN products AS best_product
      CROSS JOIN product_buyer_state AS best_state
      WHERE ${words.where} AND best_product.rowid = best_match.rowid
        AND best_state.product_id = best_product.id AND +best_state.is_public = 1
      ORDER BY best_match.rank LIMIT ${limit}
    ) AS by_words${categoryIds ? sql`
    UNION ALL
    SELECT by_category.product_id, 0 FROM (
      SELECT filed_state.product_id AS product_id FROM product_buyer_state AS filed_state
      WHERE filed_state.is_public = 1 AND filed_state.category_id IN (${categoryIds}) LIMIT ${limit}
    ) AS by_category` : sql``}`;
  return {
    productIds: sql`SELECT found.product_id FROM (${found}) AS found`,
    page: (window) => sql`
      SELECT page_state.product_id AS page_product_id,
        CASE WHEN page_product.rowid IN (SELECT best_match.rowid FROM ${title.from} WHERE ${title.where} ORDER BY best_match.rank LIMIT ${limit}) THEN 0
          ${categoryIds ? sql`WHEN page_product.category_id IN (${categoryIds}) THEN 1` : sql``}
          ELSE 2 END AS relevance_tier,
        MIN(found.score) AS relevance_score
      FROM (${found}) AS found
      CROSS JOIN product_buyer_state AS page_state
      CROSS JOIN products AS page_product
      WHERE page_state.product_id = found.product_id AND page_product.id = found.product_id
      GROUP BY page_state.product_id
      ORDER BY relevance_tier, relevance_score, page_product.name, page_state.product_created_at DESC, page_state.product_id
      ${window}`,
  };
}

/** The products a search app ranked, as a set (`SearchRanking`): one JSON value however many they are. */
export function rankedProductIds(ranking: SearchRanking): SQL {
  return sql`SELECT CAST(ranked.value AS TEXT) FROM json_each(${JSON.stringify(ranking.productIds)}) AS ranked`;
}

/** The same products with their place in the ranking, as a source to join: columns `product_id` and `position`, from 0. */
export function rankedProducts(ranking: Pick<SearchRanking, "productIds">): SQL {
  return sql`(SELECT CAST(value AS TEXT) AS product_id, CAST(key AS INTEGER) AS position FROM json_each(${JSON.stringify(ranking.productIds)})) AS ranked`;
}

/**
 * A page of a search app's ranking: its products in its order, those the
 * page's `conditions` (on the buyer state, and on `products` with
 * `needsProducts`) leave. The app's list is the outer loop, so the page reads
 * at most the list by primary key, whatever the catalogue's size.
 */
export function rankedPageIds(ranking: SearchRanking, input: { conditions: SQL[]; needsProducts: boolean; window: SQL }): SQL {
  return sql`
    SELECT ${buyerState.productId} AS page_product_id, 0 AS relevance_tier, ranked.position AS relevance_score
    FROM ${rankedProducts(ranking)}
    CROSS JOIN ${buyerState}
    ${input.needsProducts ? sql`CROSS JOIN ${products}` : sql``}
    WHERE ${buyerState.productId} = ranked.product_id
      ${input.needsProducts ? sql`AND ${products.id} = ${buyerState.productId}` : sql``}
      AND ${allOf(input.conditions)}
    ORDER BY relevance_score ${input.window}`;
}

/**
 * The products with a live SKU the query names ("EW-1842", or its start), in
 * SKU order: a buyer reads the code off a box, an advert or an old invoice.
 * Callers run it only after the words found nothing, and only a query that
 * looks like a code reads it (a digit, or a mark joining two parts): the
 * answer then depends on every SKU of the store.
 */
export async function productIdsBySku(db: Database, query: string): Promise<string[]> {
  if (!/\p{Nd}|[\p{L}\p{N}][-_./][\p{L}\p{N}]/u.test(query)) return [];
  const match = searchMatch(db, "product_variants", query);
  if (!match) return [];
  deps.table("product_variants");
  const rows = await db
    .select({ id: productVariants.productId })
    .from(productVariants)
    .where(and(match, isNull(productVariants.deletedAt)))
    .groupBy(productVariants.productId)
    .orderBy(min(productVariants.sku), productVariants.productId)
    .limit(SKU_SEARCH_LIMIT);
  return rows.map((row) => row.id);
}
