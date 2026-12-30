import {
    applyTranslation,
    foldedTranslationChain,
    localizedSlugSql,
    translationRowsSql,
    translationScopeOf,
    NAME_FIELDS,
    PRODUCT_CARD_FIELDS,
    translateRows,
    translationColumns,
    type TranslationScope,
    type TranslatedRowColumns,
} from "../translations";
import { declareNoProductRow, declareProductCards, deps } from "./declare-deps";
import type { Database } from "@scalius/database/client";
import { products, categories, pages } from "@scalius/database/schema";
import { desc, eq, sql, and, or, type SQL } from "drizzle-orm";
import {
  sanitizeFtsQuery,
  searchMatch,
  searchRank,
} from "../../search";
import {
  buyerCatalogHasSkuInPriceRange,
  quickAddEligibleSql,
  resolveProductCardImages,
} from "../products";
import { buyerState, publicBuyerStateCondition } from "./buyer-state";
import { publicCategoryConditions } from "../categories";
import { planNextPagePublication, publicPageVisibilityCondition } from "../pages";
import { storeCurrencyCodeSql, storeDecimalPlacesFromCode } from "../settings";
import { marketPriceContextOf, priceProductCards, type MarketPricing } from "../price-lists";
import { chosenColourSkus } from "./facets";
import { declareChosenPhotos, readCatalogCardRows } from "./card-facts";
import { priceFilterBoundsMinor } from "./shared";
import { fromMinor } from "@scalius/shared/money";
import { suggestSearchCorrection } from "./search-correction";
import { productCategoryNameMatch, productIdsBySku, productSearchBestMatches, productSearchRank, productSearchRelevanceOrder, rankedProducts } from "./search-relevance";

// Types for search results
export type ProductSearchResult = {
  id: string;
  name: string;
  price: number;
  discountedPrice: number;
  priceVaries: boolean;
  availableForSale: boolean;
  quickAddEligible: boolean;
  hasVariants: boolean;
  slug: string;
  imageUrl: string | null;
  imageMediaId: string | null;
  imageAlt: string | null;
  /** Only where the words name one of its colours: a SKU in it, whose photo the hit shows, and the colour. */
  chosenVariantId?: string;
  chosenValue?: string;
  categoryId: string | null;
  categoryName: string | null;
  type: "product";
};

export type PageSearchResult = {
  id: string;
  title: string;
  slug: string;
  /** An article's address is `/blog/<slug>`, a page's `/<slug>`. */
  contentType: "page" | "article";
  type: "page";
};

export type CategorySearchResult = {
  id: string;
  name: string;
  slug: string;
  type: "category";
};

type SearchOptions = {
  /** A presence page's market pricing (MARKETS-DESIGN D5); null at the root. */
  pricing?: MarketPricing | null;
  limit?: number;
  categoryId?: string;
  minPrice?: number;
  maxPrice?: number;
  searchPages?: boolean;
  searchCategories?: boolean;
  /** Buyer search: when no words match, look the query up as a SKU, then retry once with the closest catalog words. */
  correctTypos?: boolean;
  /**
   * The products a search app ranked for the words, or those a code names,
   * best first and each once: the product hits are these, in this order, still
   * only public, buyable and priced by core; pages and categories match the
   * words as usual.
   */
  productIds?: readonly string[];
};

type SearchResults = {
  products: ProductSearchResult[];
  pages: PageSearchResult[];
  categories: CategorySearchResult[];
};

export async function search(
  db: Database,
  query: string,
  options?: SearchOptions,
): Promise<SearchResults & { correctedQuery: string | null }> {
  const results = await runSearch(db, query, options);
  const empty = results.products.length + results.pages.length + results.categories.length === 0;
  if (!options?.correctTypos || !empty) return { ...results, correctedQuery: null };

  const productIds = await productIdsBySku(db, query);
  if (productIds.length > 0) {
    const bySku = await runSearch(db, query, { ...options, productIds });
    if (bySku.products.length > 0) return { ...bySku, correctedQuery: null };
  }

  const correctedQuery = await suggestSearchCorrection(db, query);
  if (!correctedQuery) return { ...results, correctedQuery: null };
  const corrected = await runSearch(db, correctedQuery, options);
  return corrected.products.length + corrected.pages.length + corrected.categories.length > 0
    ? { ...corrected, correctedQuery }
    : { ...results, correctedQuery: null };
}

async function runSearch(
  db: Database,
  query: string,
  options?: SearchOptions,
): Promise<SearchResults> {
  const limit = options?.limit || 10;
  const searchPages = options?.searchPages !== false;
  const searchCategories = options?.searchCategories !== false;
  const hasValidQuery = query && query.trim() !== "";
  if (hasValidQuery && !sanitizeFtsQuery(query)) {
    return { products: [], pages: [], categories: [] };
  }

  // A presence's hits in its language (MARKETS-DESIGN D9); matching reads the source text.
  const translation = translationScopeOf(options?.pricing);
  // Which products, categories and pages match: their search text, the
  // public product set and the published categories (names, slugs, the
  // category filter). Each hit's own facts are declared with its card.
  deps.search();
  deps.listMembership("all");
  deps.anyCategory();
  if (searchPages) deps.anyPage();
  try {
    // Build Product Query. The public set, the category filter and every
    // hit's price and availability are the stored buyer state's, as on a
    // listing, so `lm:all` and the hits' own `p:` keys cover exactly the rows
    // read. Public eligibility evaluated live (is_active, deleted_at, the
    // SKU topology) let a direct SQL write that leaves the buyer state as it
    // was bring in a product the answer had declared no key of.
    const productConditions: SQL[] = [publicBuyerStateCondition({ drivenByIdSet: true })];
    // Named products (a search app's ranking, a SKU's): their own order, read from the list by primary key.
    const ranked = options?.productIds
      ? rankedProducts({ productIds: options.productIds })
      : null;
    // Read as the buyer types, one letter matching half the catalogue: its best matches, as a listing's search.
    const best = hasValidQuery && !ranked && !options?.categoryId && typeof options?.minPrice !== "number" && typeof options?.maxPrice !== "number"
      ? productSearchBestMatches(db, query, translation?.locale)?.page(sql`LIMIT ${limit}`)
      : undefined;
    if (hasValidQuery && !ranked && !best) {
      const cond = or(searchMatch(db, "products", query), productCategoryNameMatch(db, query, translation?.locale));
      if (cond) productConditions.push(cond);
    }
    if (options?.categoryId) {
      productConditions.push(
        eq(buyerState.categoryId, options.categoryId),
        sql`EXISTS (
          SELECT 1 FROM ${categories}
          WHERE ${categories.id} = ${options.categoryId}
            AND ${and(...publicCategoryConditions())}
        )`,
      );
    }
    if (
      typeof options?.minPrice === "number" ||
      typeof options?.maxPrice === "number"
    ) {
      // A product discount its SKUs fall back to can move it across the bounds, as on a listing;
      // the filter declares the rest of what it reads.
      deps.listOrder("price", "all");
      // A market prices its bounds in the market first (FX).
      const bounds = priceFilterBoundsMinor(
        { minPrice: options?.minPrice, maxPrice: options?.maxPrice },
        options?.pricing ? await options.pricing.context : null,
      );
      productConditions.push(
        buyerCatalogHasSkuInPriceRange(bounds.minPriceMinor, bounds.maxPriceMinor, bounds.marketListPrices),
      );
    }

    const productQuery = db
      .select({
        // D1 batch rows are positionally decoded by Drizzle. Explicit aliases
        // are required for joined columns with the same database names; without
        // them, category.id can overwrite product.id and media enrichment then
        // looks up category IDs instead of products.
        id: sql<string>`${products.id}`.as("search_product_id"),
        name: sql<string>`${products.name}`.as("search_product_name"),
        basePriceMinor: sql<number>`${buyerState.baseMinor}`.as("search_base_minor"),
        effectivePriceMinor: sql<number>`${buyerState.fromMinor}`.as("search_from_minor"),
        maxBuyerPriceMinor: sql<number>`${buyerState.toMinor}`.as("search_to_minor"),
        availableForSale: sql<number>`${buyerState.availableForSale}`.as("search_available_for_sale"),
        quickAddEligible: quickAddEligibleSql({
          availableForSale: buyerState.availableForSale,
          hasCustomerOptions: buyerState.hasCustomerOptions,
          effectivePriceMinor: buyerState.fromMinor,
        }).as("search_quick_add_eligible"),
        hasVariants: sql<number>`${buyerState.hasCustomerOptions}`.as("search_has_customer_options"),
        slug: sql<string>`${products.slug}`.as("search_product_slug"),
        categoryId: sql<string | null>`${categories.id}`.as("search_category_id"),
        categoryName: sql<string | null>`${categories.name}`.as("search_category_name"),
        ...(translation ? {
          trRows: translationRowsSql(translation, "product", products.id, Object.values(PRODUCT_CARD_FIELDS)),
          trSlug: localizedSlugSql(translation, "product", products.id),
          categoryTrRows: translationRowsSql(translation, "category", categories.id, Object.values(NAME_FIELDS)),
        } : {}),
        storeCurrencyCode: storeCurrencyCodeSql().as("search_store_currency_code"),
      })
      .from(products)
      .innerJoin(buyerState, eq(buyerState.productId, products.id))
      .leftJoin(categories, and(
        eq(products.categoryId, categories.id),
        ...publicCategoryConditions(),
      ))
      .$dynamic();
    const rankJoin = hasValidQuery && !ranked && !best ? productSearchRank(db, query)?.join : undefined;
    if (rankJoin) productQuery.leftJoin(rankJoin.table, rankJoin.on);
    if (ranked) productQuery.innerJoin(ranked, sql`ranked.product_id = ${products.id}`);
    if (best) productQuery.innerJoin(sql`(${best}) AS best_page`, sql`best_page.page_product_id = ${products.id}`);
    productQuery
      .where(and(...productConditions))
      .orderBy(...(ranked
        ? [sql`ranked.position`]
        : best ? [sql`best_page.relevance_tier`, sql`best_page.relevance_score`, products.name]
        : hasValidQuery ? productSearchRelevanceOrder(db, query, translation?.locale) : [products.name]),
        // Equal ranks read newest first, then by id, as on a listing.
        desc(buyerState.productCreatedAt), buyerState.productId)
      .limit(limit);

    // Build Pages Query
    const pageMatch = hasValidQuery ? searchMatch(db, "pages", query) : undefined;
    // A page that matches but is scheduled for later appears at its time, so the answer ends there.
    const nextPage = searchPages ? planNextPagePublication(db, pageMatch) : null;
    // Best match first (FTS5 rank), then by title.
    const pageRank = hasValidQuery && searchPages ? searchRank(db, "pages", query, { alias: "page_rank" }) : undefined;
    const pageQuery = db
      .select({
        id: pages.id,
        title: pages.title,
        slug: pages.slug,
        contentType: pages.contentType,
        ...translationColumns(translation, "page", pages.id, { fields: { title: "title" } }),
      })
      .from(pages)
      .$dynamic();
    if (pageRank?.join) pageQuery.leftJoin(pageRank.join.table, pageRank.join.on);
    pageQuery
      .where(searchPages ? and(publicPageVisibilityCondition(), pageMatch) : sql`1 = 0`)
      .orderBy(...(pageRank ? [pageRank.score] : []), pages.title, pages.id)
      .limit(limit);

    // Build Categories Query
    const categoryConditions = publicCategoryConditions();
    if (hasValidQuery) {
      const catCond = searchMatch(db, "categories", query);
      if (catCond) categoryConditions.push(catCond);
    }
    const categoryRank = hasValidQuery && searchCategories ? searchRank(db, "categories", query, { alias: "category_rank" }) : undefined;
    const categoryQuery = db
      .select({
        id: categories.id,
        name: categories.name,
        slug: categories.slug,
        ...translationColumns(translation, "category", categories.id, { fields: NAME_FIELDS }),
      })
      .from(categories)
      .$dynamic();
    if (categoryRank?.join) categoryQuery.leftJoin(categoryRank.join.table, categoryRank.join.on);
    categoryQuery
      .where(searchCategories ? and(...categoryConditions) : sql`1 = 0`)
      .orderBy(...(categoryRank ? [categoryRank.score] : []), categories.name, categories.id)
      .limit(limit);

    // Execute searches in a single Turso batch
    const [productsResult, pagesResult, categoriesResult, ...nextPageResult] = await db.batch([
      productQuery,
      pageQuery,
      categoryQuery,
      ...(nextPage?.statements ?? []),
    ]);
    nextPage?.declare(nextPageResult, 0);
    // "brown bag" shows and opens the brown one here as in the results; a hit without options has no colour to choose.
    const hitIds = productsResult.map((row) => row.id);
    const cards = await readCatalogCardRows(db, hitIds, null, {
      facts: false, fields: [],
      chosen: productsResult.some((row) => Boolean(row.hasVariants)) ? chosenColourSkus(undefined, false, query) : undefined,
    });
    declareProductCards(hitIds, cards.media);
    declareChosenPhotos(cards);
    if (productsResult.length === 0) declareNoProductRow();
    // The hits in the page's market (as read at the root or in a neutral market).
    const pricedHits = await priceProductCards(db, await marketPriceContextOf(options?.pricing), translateSearchProducts(translation, productsResult).map((row) => ({
      ...row,
      discountType: null,
      discountBps: 0,
      discountAmountMinor: 0,
    })));
    const decimalPlaces = storeDecimalPlacesFromCode(pricedHits[0]?.storeCurrencyCode);

    const formattedProducts: ProductSearchResult[] = pricedHits.map(({
      discountType: _discountType,
      discountBps: _discountBps,
      discountAmountMinor: _discountAmountMinor,
      basePriceMinor,
      effectivePriceMinor,
      maxBuyerPriceMinor,
      availableForSale,
      quickAddEligible,
      hasVariants,
      storeCurrencyCode: _storeCurrencyCode,
      ...product
    }) => {
      const chosen = cards.chosen.get(product.id);
      const image = resolveProductCardImages(cards.media.get(product.id) ?? [], chosen?.imageId);
      return {
        ...product,
        price: fromMinor(basePriceMinor, decimalPlaces),
        discountedPrice: fromMinor(effectivePriceMinor, decimalPlaces),
        availableForSale: Boolean(availableForSale),
        quickAddEligible: Boolean(quickAddEligible),
        hasVariants: Boolean(hasVariants),
        priceVaries: maxBuyerPriceMinor > effectivePriceMinor,
        imageUrl: image.imageUrl,
        imageMediaId: image.imageMediaId,
        imageAlt: image.imageAlt,
        ...(chosen ? { chosenVariantId: chosen.skuId, chosenValue: chosen.value } : {}),
        type: "product" as const,
      };
    });

    // Format pages
    const formattedPages = translateRows(translation, "page", (searchPages ? pagesResult : []).filter(
      (p) => p.id !== null
    ) as Array<{ id: string; title: string; slug: string; contentType: "page" | "article" }>, { title: "title" }).map((page) => ({
      ...page,
      type: "page" as const,
    })) as PageSearchResult[];

    // Format categories
    const formattedCategories = translateRows(translation, "category", (searchCategories ? categoriesResult : []).filter(
      (c) => c.id !== null
    ) as Array<{ id: string; name: string; slug: string }>, NAME_FIELDS).map((category) => ({
      ...category,
      type: "category" as const,
    })) as CategorySearchResult[];

    return {
      products: formattedProducts,
      pages: formattedPages,
      categories: formattedCategories,
    };
  } catch (error: unknown) {
    console.error("Search error:", error);
    throw error;
  }
}

/** Product hits in the presence's language: the name, the handle and the category name. */
function translateSearchProducts<T extends { id: string; name: string; slug: string; categoryId: string | null; categoryName: string | null }>(
  translation: TranslationScope | null,
  rows: readonly T[],
): T[] {
  if (!translation) return rows as T[];
  deps.translations("category", rows.map((row) => row.categoryId));
  return translateRows(translation, "product", rows as Array<T & TranslatedRowColumns>, PRODUCT_CARD_FIELDS).map((row) => {
    const { categoryTrRows, ...hit } = row as typeof row & { categoryTrRows?: string | null };
    return hit.categoryId
      ? applyTranslation(hit, foldedTranslationChain(translation, categoryTrRows), { categoryName: "name" })
      : hit;
  }) as unknown as T[];
}
