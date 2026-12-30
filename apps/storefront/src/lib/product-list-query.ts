import type { ProductFacet, ProductListOptions } from "@/lib/api";
import {
  isStorefrontIgnoredQueryParam,
  buildCanonicalQueryString,
} from "./canonical-query";
import { normalizeSearchQuery } from "./search-query";
import { toLatinDigits } from "@scalius/shared/phone-input";
import { formatList } from "@scalius/shared/locale-words";
import { FACET_FILTER_KEY_PATTERN, FACET_RANGE_KEY_PATTERN, RANKING_ID_PATTERN } from "@scalius/shared/catalog-filter-keys";
import { DEFAULT_LISTING_SORT, STOREFRONT_SEARCH_SORTS } from "@scalius/shared/listing-sorts";
import { catalogCopy } from "./catalog-copy";
import { storefrontLanguage } from "./storefront-language";
import { pageLanguage } from "./store-time-zone";

/** `limit` is the API's, never a filter's name: a URL that has it opens without it. */
/**
 * `rankingId`: the order a search began with (the answer's own), kept by every
 * link and form of the same words, so that a later page never mixes two
 * orders. No filter, and never in a canonical address.
 */
export const PRODUCT_LIST_RANKING_PARAM = "rankingId";
const PRODUCT_LIST_NAVIGATION_PARAMS = ["q", "page", "sortBy", "limit", "showAll", PRODUCT_LIST_RANKING_PARAM] as const;

/**
 * `showAll=<facet slug>`: the filter form lists every value of that facet
 * (the "See more" link without JavaScript; with it the values are fetched in
 * place). A view of the listing, never a filter, so it is `noindex,follow`
 * and the canonical stays the plain listing. camelCase, so no attribute slug
 * (lowercase) can collide with it.
 */
export const PRODUCT_LIST_SHOW_ALL_PARAM = "showAll";

/** Products per page, on every listing: no URL chooses another number. */
const PRODUCT_LIST_PAGE_SIZE = 24;
/** Keys of the listing URL that choose a view (page, sort), not a filter. */
const PRODUCT_LIST_VIEW_KEYS = new Set(["page", "sortBy", PRODUCT_LIST_SHOW_ALL_PARAM, PRODUCT_LIST_RANKING_PARAM]);

const PRODUCT_LIST_SORT_VALUES = STOREFRONT_SEARCH_SORTS satisfies readonly NonNullable<ProductListOptions["sort"]>[];

const PRODUCT_LIST_BOOLEAN_FILTERS = ["freeDelivery", "hasDiscount", "inStock"] as const;
const PRODUCT_LIST_PRICE_FILTERS = ["minPrice", "maxPrice"] as const;
/**
 * "N★ & up" (`minRating=1..4`): a filter like any facet value, so a rated
 * view is `noindex,follow` and its canonical is the plain listing.
 */
export const PRODUCT_LIST_MIN_RATING_PARAM = "minRating";
const MIN_RATING_VALUE = /^[1-4]$/;

const NAVIGATION_PARAM_SET = new Set<string>(PRODUCT_LIST_NAVIGATION_PARAMS);
const SORT_VALUE_SET = new Set<string>(PRODUCT_LIST_SORT_VALUES);
const BOOLEAN_FILTER_SET = new Set<string>(PRODUCT_LIST_BOOLEAN_FILTERS);
const PRICE_FILTER_SET = new Set<string>(PRODUCT_LIST_PRICE_FILTERS);

export type ProductListSort = NonNullable<ProductListOptions["sort"]>;
// Attribute slugs, or merchant option axes as `option.<axis>` (option.size).
const FACET_KEY_PATTERN = FACET_FILTER_KEY_PATTERN;
// A range facet's bounds: `<attribute slug>.min` and `<attribute slug>.max`.
const RANGE_KEY_PATTERN = FACET_RANGE_KEY_PATTERN;

export type ProductListRangeBound = "min" | "max";

/**
 * Whether a listing reads this URL key: navigation, a boolean or price filter,
 * the rating filter, or a filter key's shape (an attribute slug, its range
 * bound, `option.<axis>`). Anything else on the page URL (an ad-click or
 * campaign tag, a newsletter token) is the browser's, never the API's.
 */
export function isProductListQueryKey(key: string): boolean {
  if (isStorefrontIgnoredQueryParam(key)) return false;
  return NAVIGATION_PARAM_SET.has(key)
    || BOOLEAN_FILTER_SET.has(key)
    || PRICE_FILTER_SET.has(key)
    || key === PRODUCT_LIST_MIN_RATING_PARAM
    || FACET_KEY_PATTERN.test(key)
    || RANGE_KEY_PATTERN.test(key);
}

/** The URL key of one bound of a range facet (`display-size.min`). */
export function productListRangeKey(slug: string, bound: ProductListRangeBound): string {
  return `${slug}.${bound}`;
}

/** The facet slug and bound a range key names, or null for any other key. */
export function parseProductListRangeKey(key: string): { slug: string; bound: ProductListRangeBound } | null {
  const match = RANGE_KEY_PATTERN.exec(key);
  return match ? { slug: match[1]!, bound: match[2] as ProductListRangeBound } : null;
}

export interface ProductListQueryState {
  page: number;
  /** Products per page. */
  limit: number;
  sortBy: ProductListSort;
  /**
   * The order the listing opens in when its URL names none: "relevance" for
   * search results that rank by it, else the order its read reported
   * (`readSort`: the store's default, or a collection's own order).
   */
  defaultSort: ProductListSort;
  query: string;
  options: ProductListOptions;
  currentFilters: ProductListFilterState;
  redirectPath: string | null;
}

export type ProductListFilterState = Record<string, string | string[]>;

/** Filters the buyer applied (search, price, switches, facet values), not page or sort; the two ends of a price or a range are one, as their chip is. */
export function countActiveProductListFilters(currentFilters: ProductListFilterState): number {
  const applied = Object.entries(currentFilters)
    .filter(([key, value]) => !PRODUCT_LIST_VIEW_KEYS.has(key) && value)
    .flatMap(([key, value]) => PRICE_FILTER_SET.has(key) ? ["minPrice"]
      : (Array.isArray(value) ? value : [value]).map((each) => parseProductListRangeKey(key)?.slug ?? `${key}=${each}`));
  return new Set(applied).size;
}

/**
 * Listing views worth indexing: the plain listing and its paginated pages.
 * Sorted, filtered and searched views are `noindex,follow` (Google: paginated
 * pages are indexable and self-canonical; facet/sort permutations are not).
 */
export function isIndexableProductListView(currentFilters: ProductListFilterState): boolean {
  return Object.keys(currentFilters).every((key) => key === "page");
}

/**
 * A page number past the last page does not exist: the listing answers 404
 * instead of an indexable empty page (Google: soft 404s waste crawl budget).
 * Page 1 always exists, so a genuinely empty listing keeps its empty state.
 */
export function isMissingProductListPage(pagination: { page: number; totalPages: number }): boolean {
  return pagination.page > Math.max(1, pagination.totalPages);
}

/**
 * Meta description for a listing the merchant has not described, built from
 * its own products in the page's language: "Shop Home Refresh: Press Glass
 * Storage Set, Loop Silicone Utensil Set, Echo Mini Speaker and more." Up to
 * three names while it stays within `maxLength` characters.
 */
export function productListMetaDescription(
  name: string,
  productNames: readonly string[],
  maxLength = 155,
  language: string = pageLanguage(),
): string {
  const words = catalogCopy(language).listing;
  const names = [...new Set(productNames.map((productName) => productName.trim()).filter(Boolean))];
  const sentence = (shown: readonly string[]) => {
    if (shown.length === 0) return words.metaShop(name, null);
    const list = shown.length < names.length
      ? words.metaAndMore(shown.join(", "))
      : formatList(shown, storefrontLanguage(language));
    return words.metaShop(name, list);
  };
  let shown: string[] = [];
  for (const productName of names.slice(0, 3)) {
    if (sentence([...shown, productName]).length > maxLength) break;
    shown = [...shown, productName];
  }
  return sentence(shown);
}

/** A listing page's self-canonical URL: the resource URL plus `?page=N` after page 1. */
export function productListCanonicalUrl(resourceUrl: string | null, page: number): string | null {
  if (!resourceUrl) return null;
  if (page <= 1) return resourceUrl;
  const url = new URL(resourceUrl);
  url.search = `page=${page}`;
  return url.toString();
}

/**
 * A listing link from the canonical filters. A sort the filters name stays in
 * the link, even one equal to today's default: the default is the store's
 * setting, so a buyer's choice (and a bookmark of it) keeps its meaning when
 * the merchant changes it. Only best match on a search with words, which no
 * setting moves, is left out.
 */
export function buildProductListHref({
  pathname,
  currentFilters,
  overrides = {},
}: {
  pathname: string;
  currentFilters: ProductListFilterState;
  overrides?: Record<string, string | number | string[] | null | undefined>;
}): string {
  const nextFilters: Record<string, string | number | string[]> = {
    ...currentFilters,
  };
  for (const [key, value] of Object.entries(overrides)) {
    if (value === null || value === undefined || value === "") {
      delete nextFilters[key];
    } else {
      nextFilters[key] = value;
    }
  }

  if (Number(nextFilters.page ?? 1) <= 1) {
    delete nextFilters.page;
  }
  // Other words begin an order of their own.
  if (nextFilters.q !== currentFilters.q) delete nextFilters[PRODUCT_LIST_RANKING_PARAM];
  // Best match is a search's fixed first order (no store setting moves it), so it stays out.
  if (nextFilters.sortBy === "relevance" && nextFilters.q) {
    delete nextFilters.sortBy;
  }

  const queryString = buildCanonicalQueryString(nextFilters, {
    defaultParams: { page: 1 },
  });
  return queryString ? `${pathname}?${queryString}` : pathname;
}

function normalizePage(value: string | null): {
  page: number;
  changed: boolean;
} {
  if (!value) return { page: 1, changed: false };

  const page = Number.parseInt(value, 10);
  if (!Number.isFinite(page) || page < 1 || String(page) !== value) {
    return { page: 1, changed: true };
  }
  return { page, changed: false };
}

/** The sort the URL names, when it is one this listing takes ("relevance" only for search results). */
function normalizeSort(
  value: string | null,
  ranksByRelevance: boolean,
): {
  sort: ProductListSort | null;
  changed: boolean;
} {
  if (!value) return { sort: null, changed: false };
  if (SORT_VALUE_SET.has(value) && (value !== "relevance" || ranksByRelevance)) {
    return { sort: value as ProductListSort, changed: false };
  }
  return { sort: null, changed: true };
}

/** Bangla and Arabic digits typed into price inputs become Latin digits. */
function latinDigits(value: string | null): string | null {
  return value === null ? null : toLatinDigits(value);
}

function getLastParam(params: URLSearchParams, key: string): string | null {
  const values = params.getAll(key);
  return values.length > 0 ? values[values.length - 1] : null;
}

function collectRenderableParams(
  params: URLSearchParams,
): Map<string, string[]> {
  const valuesByKey = new Map<string, string[]>();
  for (const [key, value] of params.entries()) {
    if (isStorefrontIgnoredQueryParam(key)) continue;
    const values = valuesByKey.get(key) ?? [];
    values.push(value);
    valuesByKey.set(key, values);
  }
  return valuesByKey;
}

function hasRepeatedSingletonParams(params: URLSearchParams): boolean {
  const seen = new Set<string>();
  for (const [key] of params.entries()) {
    if (isStorefrontIgnoredQueryParam(key)) continue;
    if (
      !NAVIGATION_PARAM_SET.has(key) &&
      !BOOLEAN_FILTER_SET.has(key) &&
      !PRICE_FILTER_SET.has(key) &&
      key !== PRODUCT_LIST_MIN_RATING_PARAM
    )
      continue;
    if (seen.has(key)) return true;
    seen.add(key);
  }
  return false;
}

function buildAttributeValueMap(
  facets: readonly ProductFacet[],
): Map<string, Set<string>> {
  return new Map(
    facets
      // Category-tree values are links to sub-listings, never a filter.
      .filter((facet) => facet.display !== "range" && facet.kind !== "category")
      .map((facet) => [
        facet.slug,
        new Set(facet.values.map(({ value }) => value).filter(Boolean)),
      ]),
  );
}

/**
 * A facet value from the URL as the facet names it. Values are normalised
 * lowercase, so `?brand=Samsung` finds `samsung` (and redirects to it).
 */
function knownFacetValue(allowed: ReadonlySet<string>, candidate: string): string | null {
  if (allowed.has(candidate)) return candidate;
  const lower = candidate.toLowerCase();
  return allowed.has(lower) ? lower : null;
}

/**
 * Validates a listing URL into API options and canonical filter state.
 * `rankByRelevance` (the search page, a collection) opens results with a
 * query in "relevance". Otherwise a URL that names no order sends no `sort`:
 * the read applies the store's default (or a collection's own order) and
 * says which (`readSort`, from the response), so the page shows what it read.
 *
 * A sort the URL names is kept as named, in the API options, the filters,
 * any redirect and every link, whatever the default: `?sortBy=newest` is a
 * real choice where the store opens on another order, and a redirect decided
 * before any read (the middleware's) gives the same answer.
 */
export function resolveProductListQueryState({
  url,
  facets = [],
  allowUnknownAttributes = false,
  rankByRelevance = false,
  readSort,
  readRanking,
}: {
  url: URL;
  facets?: readonly ProductFacet[];
  allowUnknownAttributes?: boolean;
  rankByRelevance?: boolean;
  /** The order the listing's read reported (its response's `sort`). */
  readSort?: ProductListSort | null;
  /** The order a search began with, from its answer, where the address names none yet. */
  readRanking?: string | null;
}): ProductListQueryState {
  const params = url.searchParams;
  const rawQuery = getLastParam(params, "q");
  const query = normalizeSearchQuery(rawQuery);
  const ranksByRelevance = rankByRelevance && Boolean(query);
  const { sort: namedSort, changed: sortChanged } = normalizeSort(
    getLastParam(params, "sortBy"),
    ranksByRelevance,
  );
  const defaultSort: ProductListSort = ranksByRelevance
    ? "relevance"
    : (!namedSort && readSort) || DEFAULT_LISTING_SORT;
  const sortBy = namedSort ?? readSort ?? defaultSort;
  const { page, changed: pageChanged } = normalizePage(
    getLastParam(params, "page"),
  );
  const limit = PRODUCT_LIST_PAGE_SIZE;
  const renderParams = collectRenderableParams(params);
  const attributeValues = buildAttributeValueMap(facets);
  const rangeFacetSlugs = new Set(facets.filter((facet) => facet.display === "range").map((facet) => facet.slug));
  const ranges = new Map<string, Partial<Record<ProductListRangeBound, number>>>();
  const options: ProductListOptions = {
    page,
    limit,
    ...(namedSort ? { sort: namedSort } : {}),
  };
  const currentFilters: ProductListFilterState = {};
  let shouldRedirect =
    pageChanged || sortChanged || params.has("limit") || hasRepeatedSingletonParams(params);

  if (query) {
    options.search = query;
    currentFilters.q = query;
  } else if (params.has("q")) {
    shouldRedirect = true;
  }
  const namedRanking = getLastParam(params, PRODUCT_LIST_RANKING_PARAM);
  const ranking = namedRanking && RANKING_ID_PATTERN.test(namedRanking) ? namedRanking : null;
  if (query && ranking) options.rankingId = ranking;
  if (query && (ranking ?? readRanking)) currentFilters[PRODUCT_LIST_RANKING_PARAM] = (ranking ?? readRanking)!;
  if (namedRanking !== null && !(query && ranking)) shouldRedirect = true;
  if (page > 1) {
    currentFilters.page = String(page);
  }
  if (namedSort) {
    currentFilters.sortBy = namedSort;
  }
  const showAll = getLastParam(params, PRODUCT_LIST_SHOW_ALL_PARAM)?.trim() ?? "";
  if (showAll && (FACET_KEY_PATTERN.test(showAll) || showAll === "category")) {
    currentFilters[PRODUCT_LIST_SHOW_ALL_PARAM] = showAll;
  } else if (params.has(PRODUCT_LIST_SHOW_ALL_PARAM)) {
    shouldRedirect = true;
  }

  const minPriceParam = latinDigits(getLastParam(params, "minPrice"));
  const maxPriceParam = latinDigits(getLastParam(params, "maxPrice"));
  if (
    minPriceParam !== getLastParam(params, "minPrice") ||
    maxPriceParam !== getLastParam(params, "maxPrice")
  ) {
    shouldRedirect = true;
  }
  let minPrice = minPriceParam === null ? undefined : Number(minPriceParam);
  let maxPrice = maxPriceParam === null ? undefined : Number(maxPriceParam);
  if (
    minPrice !== undefined &&
    (!minPriceParam ||
      !Number.isFinite(minPrice) ||
      minPrice <= 0)
  ) {
    minPrice = undefined;
    shouldRedirect = true;
  }
  if (
    maxPrice !== undefined &&
    (!maxPriceParam ||
      !Number.isFinite(maxPrice) ||
      maxPrice < 0)
  ) {
    maxPrice = undefined;
    shouldRedirect = true;
  }
  if (minPrice !== undefined && maxPrice !== undefined && minPrice > maxPrice) {
    [minPrice, maxPrice] = [maxPrice, minPrice];
    shouldRedirect = true;
  }
  if (minPrice !== undefined) {
    options.minPrice = minPrice;
    currentFilters.minPrice = String(minPrice);
  }

  // "N★ & up": one whole star from 1 to 4 (Bangla digits read as Latin);
  // anything else, including the empty "Any rating" choice, redirects to the
  // URL without it.
  if (params.has(PRODUCT_LIST_MIN_RATING_PARAM)) {
    const raw = getLastParam(params, PRODUCT_LIST_MIN_RATING_PARAM)!.trim();
    const latin = latinDigits(raw)!;
    if (MIN_RATING_VALUE.test(latin)) {
      options.minRating = Number(latin);
      currentFilters[PRODUCT_LIST_MIN_RATING_PARAM] = latin;
      if (latin !== raw) shouldRedirect = true;
    } else {
      shouldRedirect = true;
    }
  }
  if (maxPrice !== undefined) {
    options.maxPrice = maxPrice;
    currentFilters.maxPrice = String(maxPrice);
  }

  for (const [key, rawValues] of renderParams.entries()) {
    // One bound of a range facet: a single plain number (Bangla digits read
    // as Latin). Anything else, including the empty fields a form without
    // JavaScript submits, redirects to the clean URL.
    const range = parseProductListRangeKey(key);
    if (range && (rangeFacetSlugs.has(range.slug) || allowUnknownAttributes)) {
      const raw = rawValues.at(-1)!.trim();
      const latin = latinDigits(raw)!;
      const number = latin ? Number(latin) : Number.NaN;
      if (rawValues.length !== 1 || !Number.isFinite(number) || String(number) !== raw) {
        shouldRedirect = true;
      }
      if (Number.isFinite(number)) ranges.set(range.slug, { ...ranges.get(range.slug), [range.bound]: number });
      continue;
    }

    const values = Array.from(
      new Set(rawValues.map((value) => value.trim()).filter(Boolean)),
    );
    const value = values.at(-1);
    if (!value) continue;
    if (NAVIGATION_PARAM_SET.has(key) || PRICE_FILTER_SET.has(key) || key === PRODUCT_LIST_MIN_RATING_PARAM) continue;

    if (BOOLEAN_FILTER_SET.has(key)) {
      if (value === "true") {
        options[key] = true;
        currentFilters[key] = "true";
      } else {
        shouldRedirect = true;
      }
      continue;
    }

    const allowedValues = attributeValues.get(key);
    const knownValues = allowedValues
      ? values.map((candidate) => knownFacetValue(allowedValues, candidate))
      : [];
    const validValues = Array.from(
      new Set(knownValues.filter((candidate): candidate is string => candidate !== null)),
    );
    if (validValues.length > 0) {
      if (validValues.length !== values.length || knownValues.some((known, index) => known !== values[index])) {
        shouldRedirect = true;
      }
      options[key] = validValues;
      currentFilters[key] = validValues;
      continue;
    }

    if (allowUnknownAttributes && FACET_KEY_PATTERN.test(key) && values.length > 0) {
      options[key] = values;
      currentFilters[key] = values;
      continue;
    }

    shouldRedirect = true;
  }

  for (const [slug, bounds] of ranges) {
    let { min, max } = bounds;
    if (min !== undefined && max !== undefined && min > max) {
      [min, max] = [max, min];
      shouldRedirect = true;
    }
    for (const [bound, number] of [["min", min], ["max", max]] as const) {
      if (number === undefined) continue;
      const key = productListRangeKey(slug, bound);
      options[key] = number;
      currentFilters[key] = String(number);
    }
  }

  if (!shouldRedirect) {
    return { page, limit, sortBy, defaultSort, query, options, currentFilters, redirectPath: null };
  }

  return {
    page,
    limit,
    sortBy,
    defaultSort,
    query,
    options,
    currentFilters,
    redirectPath: buildProductListHref({ pathname: url.pathname, currentFilters }),
  };
}
