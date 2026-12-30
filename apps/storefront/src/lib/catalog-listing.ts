// What a listing shows and how (category, search, collection and brand pages
// share it), from the theme's listing block, the listing's own layout and the
// goods in it: rows or pictures, which filters stand first, which values one
// press picks, the prices to choose from, the order to sort by. Data only: the
// components of components/catalog draw it.
import {
  STOREFRONT_FILTER_MIN_RESULTS,
  STOREFRONT_LISTING_VARIANTS,
  storefrontListingFiltersShown,
  type ResolvedStorefrontTheme,
  type StorefrontGridId,
  type StorefrontListingFilters,
} from "@scalius/shared/storefront-theme";
import { CARD_KEY_SPECS_MAX } from "@scalius/shared/card-facts";
import type { BuyerPriceRange, Product, ProductFacet } from "@/lib/api";
import { FILTER_COLUMN_PX, type ProductGridContext } from "@/lib/product-card-layout";
import {
  buildProductListHref,
  type ProductListFilterState,
  type ProductListSort,
} from "./product-list-query";
import type { CatalogFacetGroup } from "./catalog-filters";
import { catalogSwatchPaint, type FacetDisplayValue } from "./catalog-swatch";
import { catalogCopy, type CatalogCopy } from "./catalog-copy";
import { pageLanguage } from "./store-time-zone";

type CatalogListingLayout = keyof typeof STOREFRONT_LISTING_VARIANTS;

export interface CatalogListingPresentation {
  layout: CatalogListingLayout;
  /** One a row with its facts, or the theme's grid. */
  show: "rows" | "pictures";
  /** The buyer may change it: the shop left it to the goods. */
  switch: boolean;
  filters: StorefrontListingFilters;
}

/** Goods are read by facts once this many of them have their three. */
const ROWS_SHARE = 0.6;

/** The resolved listing block for the goods of one listing. */
export function catalogListingPresentation(resolved: Pick<ResolvedStorefrontTheme["blocks"], "listing">, grid: StorefrontGridId, products: readonly Pick<Product, "cardFacts">[], total: number): CatalogListingPresentation {
  const layout = resolved.listing.layout.variant as CatalogListingLayout;
  const byFacts = products.length > 0 && products.filter(({ cardFacts }) => (cardFacts?.keySpecRows.length ?? 0) >= CARD_KEY_SPECS_MAX).length >= products.length * ROWS_SHARE;
  return {
    layout,
    show: layout === "rows" || (layout === "auto" && byFacts) ? "rows" : "pictures",
    // A theme whose goods stand one a row everywhere has no pictures to change to.
    switch: layout === "auto" && grid !== "rows" && grid !== "menu" && products.length > 1 && total >= STOREFRONT_FILTER_MIN_RESULTS,
    filters: resolved.listing.filters.placement,
  };
}

/**
 * Which listing controls help: none for goods that are read at a glance
 * (`STOREFRONT_FILTER_MIN_RESULTS`), unless the buyer already refined and may
 * want to undo it. Filters also need something to tell the goods apart by
 * (`storefrontListingFiltersShown`) and a shop that is large enough
 * (`storeShown`, the resolved listing's `filters.shown`).
 */
export function catalogListingControls({
  total,
  refinementCount,
  facetValueCounts,
  storeShown = true,
}: {
  total: number;
  refinementCount: number;
  /** One entry per facet worth showing (its values with products; a range or the price counts 2 when it spans). */
  facetValueCounts: readonly number[];
  storeShown?: boolean;
}): { sort: boolean; filters: boolean } {
  const refined = refinementCount > 0;
  return {
    sort: total >= STOREFRONT_FILTER_MIN_RESULTS || refined,
    filters: refined || (storeShown && storefrontListingFiltersShown({ total, refinementCount, facetValueCounts })),
  };
}

/**
 * The order of the list, five at most: what fits the search best (or the
 * shop's own order, or what sells most), new, both ways by price, and by
 * stars once there are reviews.
 */
export function catalogSortOptions(input: {
  defaultSort: ProductListSort;
  sortBy: ProductListSort;
  newestLabel: string;
  hasReviews: boolean;
  /** The words, in the store's language (the page's by default). */
  copy?: CatalogCopy["sort"];
}): Array<{ value: string; label: string }> {
  const copy = input.copy ?? catalogCopy(pageLanguage()).sort;
  const options = [
    input.defaultSort === "relevance" ? { value: "relevance", label: copy.bestMatch } : { value: "popular", label: copy.bestSelling },
    { value: "newest", label: input.newestLabel },
    { value: "price-asc", label: copy.priceLowHigh },
    { value: "price-desc", label: copy.priceHighLow },
    ...(input.hasReviews || input.sortBy === "rating" ? [{ value: "rating", label: copy.topRated }] : []),
  ];
  // An order a link or the shop's own setting names, which the list does not offer, is said while it holds.
  const others: Partial<Record<ProductListSort, string>> = { popular: copy.bestSelling, discount: copy.biggestDiscount, "name-asc": copy.nameAZ, "name-desc": copy.nameZA };
  const other = others[input.sortBy];
  return options.some(({ value }) => value === input.sortBy) || !other ? options : [{ value: input.sortBy, label: other }, ...options];
}

// ─── Facet display types ────────────────────────────────────────────────

/**
 * How a facet renders: checkboxes; colour swatches; checkboxes with a search
 * field for long value lists (Apple Gadgets); or a min/max pair for a number
 * attribute. A typed attribute names it (the merchant's choice); option axes
 * and the brand are read from their values.
 */
export type CatalogFacetDisplay = "checkbox" | "swatch" | "search-list" | "range";
/** Value lists longer than this get a search field (Apple Gadgets: brand lists). */
export const CATALOG_FACET_SEARCH_MIN_VALUES = 12;

/**
 * The facet's display and, for swatches, each value's paint keyed by the
 * submitted value (a typed swatch value with no known colour has none).
 */
export function catalogFacetDisplay(
  facet: Pick<ProductFacet, "kind" | "display"> & { values: readonly FacetDisplayValue[] },
): { display: CatalogFacetDisplay; swatches: ReadonlyMap<string, string> } {
  const swatches = new Map<string, string>();
  const paint = () => {
    for (const value of facet.values) {
      const colour = catalogSwatchPaint(value);
      if (colour) swatches.set(value.value, colour);
    }
  };
  if (facet.kind === "attribute" || facet.display === "range") {
    if (facet.display === "swatch") paint();
    return { display: facet.display === "search_list" ? "search-list" : facet.display, swatches };
  }
  paint();
  if (facet.values.length > 0 && swatches.size === facet.values.length) return { display: "swatch", swatches };
  swatches.clear();
  return {
    display: facet.values.length > CATALOG_FACET_SEARCH_MIN_VALUES ? "search-list" : "checkbox",
    swatches,
  };
}

// ─── What stands first ──────────────────────────────────────────────────

/** The id of a facet's group in the filter form. */
export function catalogFacetAnchor(slug: string): string {
  // Letters of any script stay (Bangla option axes); anything else becomes
  // `_` plus its code point, so two slugs never share an id.
  return `catalog-facet-${slug.replace(/[^\p{L}\p{M}\p{N}-]/gu, (character) => `_${character.codePointAt(0)!.toString(16)}`)}`;
}

/** A filter that says something about fewer of the goods than this is no help in choosing among them. */
const FILTER_SHARE = 0.3;
const SIZE_NAMES = ["size", "সাইজ", "মাপ"];
const COLOUR_NAMES = ["colour", "color", "রং", "রঙ"];

/** What a group of filters is, for its place in the order: size and colour by the shop's own mapping or their names. */
function groupKind(group: Pick<CatalogFacetGroup, "kind" | "name" | "facets">): "category" | "size" | "colour" | "brand" | "other" {
  if (group.kind === "category") return "category";
  if (group.facets.some((facet) => facet.kind === "brand")) return "brand";
  const name = group.name.trim().toLowerCase();
  const named = (names: readonly string[], slug: string) => names.some((each) => name === each) || group.facets.some((facet) => facet.slug === `option.${slug}`);
  if (named(SIZE_NAMES, "size")) return "size";
  if (named(COLOUR_NAMES, "color")) return "colour";
  return "other";
}

/**
 * The value groups in the order a buyer meets them: the categories, size,
 * colour and brand, then the others by how many of the goods they tell apart.
 * A group that says something about under a third of them is left out while
 * nothing in it is chosen.
 */
export function catalogFilterOrder<Group extends CatalogFacetGroup>(groups: readonly Group[], total: number): Group[] {
  const first = ["category", "size", "colour", "brand", "other"];
  const share = (group: Group) => group.kind === "range" ? 1 : group.facets.reduce((sum, facet) => sum + facet.values.reduce((all, value) => all + value.count, 0), 0) / Math.max(1, total);
  return groups
    .map((group) => ({ group, rank: first.indexOf(groupKind(group)), share: Math.min(1, share(group)) }))
    .filter(({ group, share: told }) => group.selectedCount > 0 || told >= FILTER_SHARE)
    .sort((left, right) => left.rank - right.rank || (left.rank === first.length - 1 ? right.share - left.share : 0))
    .map(({ group }) => group);
}

export interface CatalogFilterLink {
  label: string;
  href: string;
}

const selectedOf = (filters: ProductListFilterState, slug: string): string[] => {
  const value = filters[slug];
  return value === undefined ? [] : Array.isArray(value) ? value : [value];
};

/**
 * The most used cuts as links, one press each: the best value of each filter
 * in turn, never a filter's name alone (a name costs three presses). Those of
 * one filter stand together, so that "M, L" and "Red, Blue" are read as what
 * they are; a bare number says of what ("Size 42"). A value every product has
 * cuts nothing; one already chosen stands above the goods.
 */
export function catalogValueChips({ groups, currentFilters, pathname, total, max = 5 }: {
  groups: readonly CatalogFacetGroup[];
  currentFilters: ProductListFilterState;
  pathname: string;
  total: number;
  max?: number;
}): CatalogFilterLink[] {
  const byGroup = groups.filter((group) => group.kind === "values").map((group) => ({
    name: group.name,
    rows: group.rows.filter((row) => !row.selected && row.count > 0 && row.count < total).sort((left, right) => right.count - left.count).slice(0, 2),
  }));
  const chips: Array<CatalogFilterLink & { of: number }> = [];
  for (let rank = 0; rank < 2; rank += 1) {
    for (const [of, { name, rows }] of byGroup.entries()) {
      const row = rows[rank];
      if (!row || chips.length >= max) continue;
      chips.push({ of, label: /^[\p{N}.,/ -]+$/u.test(row.label) ? `${name} ${row.label}` : row.label, href: buildProductListHref({ pathname, currentFilters, overrides: { [row.slug]: [...selectedOf(currentFilters, row.slug), row.value], page: null } }) });
    }
  }
  return chips.sort((left, right) => left.of - right.of).map(({ of: _of, ...chip }) => chip);
}

export interface CatalogPriceChoice {
  min: number | null;
  max: number | null;
}

/**
 * Four prices to choose from, made of these goods' own: "under" three round
 * amounts between the cheapest and the dearest, and "over" the last. Each
 * holds the cheapest or the dearest of them, so none leads to an empty list.
 */
export function catalogPriceChoices(range: BuyerPriceRange | undefined): CatalogPriceChoice[] {
  if (!range || !(range.min > 0) || range.max < range.min * 1.5) return [];
  const round = (amount: number) => {
    const step = 10 ** Math.floor(Math.log10(amount));
    return [1, 1.5, 2, 3, 5, 7.5, 10].map((each) => each * step).reduce((best, each) => (Math.abs(Math.log(each / amount)) < Math.abs(Math.log(best / amount)) ? each : best));
  };
  const cuts = [...new Set([1, 2, 3].map((at) => round(range.min * (range.max / range.min) ** (at / 4))))].filter((cut) => cut > range.min && cut < range.max);
  return cuts.length === 0 ? [] : [...cuts.map((max) => ({ min: null, max })), { min: cuts.at(-1)!, max: null }];
}

// ─── Shelves and sub-category links ─────────────────────────────────────

export interface CatalogListingLink {
  id: string;
  label: string;
  href: string;
  image?: string | null;
}

export interface CatalogShelf<Item> {
  id: string;
  title: string;
  /** The shelf's own indexable listing; null for the catch-all shelf. */
  href: string | null;
  items: Item[];
}

/** A shelf needs two products; a lone product joins the last shelf. */
const CATALOG_SHELF_MIN_ITEMS = 2;

/**
 * Shelves from the listing's groups (a category's sub-categories once the
 * tree exists; a dynamic collection's categories today) over the products
 * already read for the page: no extra read. Products outside every group
 * (or alone in theirs) share a last shelf, and every product of the page
 * stays on a shelf, since the next page starts after them. Fewer than two
 * shelves is no shelf layout at all.
 */
export function catalogShelves<Item extends { categoryId?: string | null; subcategoryId?: string | null }>({
  groups,
  items,
  maxShelves,
  restTitle,
}: {
  groups: readonly CatalogListingLink[];
  items: readonly Item[];
  maxShelves: number;
  restTitle: string;
}): CatalogShelf<Item>[] {
  const byGroup = new Map(groups.map((group) => [group.id, [] as Item[]]));
  const rest: Item[] = [];
  for (const item of items) {
    // A subtree listing names the child each product sits under (a
    // grandchild's product joins its child's shelf); else its own category.
    const groupId = item.subcategoryId ?? item.categoryId;
    const shelf = groupId ? byGroup.get(groupId) : undefined;
    (shelf ?? rest).push(item);
  }
  const shelves: CatalogShelf<Item>[] = [];
  for (const group of groups) {
    const grouped = byGroup.get(group.id)!;
    if (grouped.length >= CATALOG_SHELF_MIN_ITEMS) shelves.push({ id: group.id, title: group.label, href: group.href, items: grouped });
    else rest.push(...grouped);
  }
  // Shelves past the cap join the catch-all shelf, so no product is dropped.
  const kept = rest.length > 0 || shelves.length > maxShelves ? maxShelves - 1 : maxShelves;
  for (const extra of shelves.splice(Math.max(1, kept))) rest.push(...extra.items);
  if (rest.length > 0) shelves.push({ id: "more", title: restTitle, href: null, items: rest });
  return shelves.length < 2 ? [] : shelves;
}

/** Category summaries (a collection's categories) as sub-listing links. */
export function catalogCategoryLinks(
  categories: ReadonlyArray<{ id: string; name: string; slug: string; imageUrl?: string | null }> | undefined,
): CatalogListingLink[] {
  return (categories ?? []).map((category) => ({
    id: category.id,
    label: category.name,
    href: `/categories/${encodeURIComponent(category.slug)}`,
    image: category.imageUrl ?? null,
  }));
}

/** A category's published sub-categories (the category payload's `children`): pills and shelves. */
export function catalogChildLinks(category: unknown): CatalogListingLink[] {
  const children = category && typeof category === "object" ? (category as { children?: unknown }).children : undefined;
  if (!Array.isArray(children)) return [];
  return catalogCategoryLinks(children.filter((child): child is { id: string; name: string; slug: string; imageUrl?: string | null } =>
    Boolean(child) &&
    typeof child === "object" &&
    typeof (child as { id?: unknown }).id === "string" &&
    typeof (child as { name?: unknown }).name === "string" &&
    typeof (child as { slug?: unknown }).slug === "string"));
}

/** Where a listing's card stands, for the size of its photo. */
export function catalogCardSlot(presentation: Pick<CatalogListingPresentation, "filters">, filtersShown: boolean): { context: ProductGridContext; filterColumnPx: number } {
  return presentation.filters === "left" && filtersShown ? { context: "beside-filters", filterColumnPx: FILTER_COLUMN_PX } : { context: "grid", filterColumnPx: 0 };
}

// ─── Category-tree facet ────────────────────────────────────────────────

interface CatalogCategoryLink {
  label: string;
  /** The sub-listing with the buyer's filters and search (not their page or sort). */
  href: string;
  count: number;
}

/**
 * The category-tree facet's values as links (Daraz's category list, Star
 * Tech's search pills): each opens the category page with the buyer's
 * filters and search, so the count shown is what the link lists.
 */
export function catalogCategoryFacetLinks(
  facet: Pick<ProductFacet, "values">,
  currentFilters: ProductListFilterState,
): CatalogCategoryLink[] {
  const carried = Object.fromEntries(
    Object.entries(currentFilters).filter(([key]) => !["page", "sortBy", "showAll"].includes(key)),
  );
  return facet.values.map(({ value, label, count }) => ({
    label,
    count,
    href: buildProductListHref({ pathname: `/categories/${encodeURIComponent(value)}`, currentFilters: carried }),
  }));
}
