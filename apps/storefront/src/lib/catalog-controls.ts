// Which controls one listing draws, from its goods: one answer for the
// listing (CatalogListing.astro), the pieces a listing skin places
// (CatalogEmbed.astro) and that skin's projection (`filters.placement`, absent
// when no filters show), so a skin never lays out a column that stays empty.
import type { StorefrontListingFilters } from "@scalius/shared/storefront-theme";
import { STOREFRONT_FILTER_VALUES_IN_HTML } from "@scalius/shared/storefront-theme";
import type { BuyerPriceRange, ProductFacet, RatingFacetValue } from "@/lib/api";
import { catalogFacetGroups, catalogFacetValueCounts, catalogRatingRows, showsCatalogPriceFilter, visibleCatalogFacets } from "@/lib/catalog-filters";
import { catalogFilterOrder, catalogListingControls } from "@/lib/catalog-listing";
import { countActiveProductListFilters, PRODUCT_LIST_SHOW_ALL_PARAM, type ProductListFilterState } from "@/lib/product-list-query";

export interface CatalogControlsInput {
  facets: readonly ProductFacet[];
  ratingFacet: readonly RatingFacetValue[] | undefined;
  priceRange: BuyerPriceRange | undefined;
  currentFilters: ProductListFilterState;
  /** The search words, which count as no refinement. */
  query: string | null | undefined;
  total: number;
  hasReviews: boolean;
  /** The shop has goods enough to filter (`blocks.listing.filters.shown`). */
  storeShown: boolean;
}

export function catalogControls(input: CatalogControlsInput) {
  const { currentFilters, total } = input;
  const refinementCount = countActiveProductListFilters(currentFilters) - (input.query ? 1 : 0);
  const facets = visibleCatalogFacets(input.facets, currentFilters);
  const showsPrice = showsCatalogPriceFilter(input.priceRange, currentFilters);
  const ratingRows = catalogRatingRows(input.ratingFacet, currentFilters, input.hasReviews);
  const showAll = currentFilters[PRODUCT_LIST_SHOW_ALL_PARAM];
  const groups = catalogFilterOrder(catalogFacetGroups(facets, { valuesInHtml: STOREFRONT_FILTER_VALUES_IN_HTML, showAll: typeof showAll === "string" ? showAll : null }), total);
  const controls = catalogListingControls({
    total,
    refinementCount,
    facetValueCounts: [
      ...catalogFacetValueCounts(groups.flatMap((group) => group.facets), showsPrice ? input.priceRange : undefined),
      ratingRows.filter(({ count }) => count > 0).length,
    ],
    storeShown: input.storeShown,
  });
  return { ...controls, refinementCount, facets, groups, showsPrice, ratingRows };
}

/**
 * Where a listing skin finds the filters, in the words it was promised
 * (host-contract.ts `catalogFilters`): its data and the embed's wrapper say the
 * same, whatever the store's own markup calls its places.
 */
export const skinFilterPlacement = (placement: StorefrontListingFilters): "sidebar" | "bar" => (placement === "left" ? "sidebar" : "bar");
