import {
  buildProductListHref,
  type ProductListFilterState,
} from "./product-list-query";
import { noteListingFocus } from "./listing-focus";
import { normalizeSearchQuery } from "./search-query";

function readCanonicalFilters(
  select: HTMLSelectElement,
): ProductListFilterState {
  try {
    const parsed = JSON.parse(select.dataset.currentFilters || "{}");
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    return Object.fromEntries(
      Object.entries(parsed).filter(
        ([, value]) =>
          typeof value === "string" ||
          (Array.isArray(value) &&
            value.every((item) => typeof item === "string")),
      ),
    ) as ProductListFilterState;
  } catch {
    return {};
  }
}

/**
 * Whether the buyer chose before this script was there to hear it. The markup
 * keeps browsers from putting an old choice back (`autocomplete="off"`); one
 * that does so on the way back through history is not a choice.
 */
function chosenBeforeScript(select: HTMLSelectElement): boolean {
  const drawn = [...select.options].find((option) => option.hasAttribute("selected"));
  const [navigation] = performance.getEntriesByType("navigation") as PerformanceNavigationTiming[];
  return Boolean(drawn && !drawn.selected && navigation?.type !== "back_forward");
}

/**
 * Listing view selects (the sort, and the page size when the select's name
 * is `limit`): a change reloads the listing with that choice on page one,
 * keeping the buyer's filters. A choice made while the script was still on its
 * way counts too.
 */
export function setupCatalogSorts(): void {
  document
    .querySelectorAll<HTMLSelectElement>("[data-catalog-sort]")
    .forEach((sortSelect) => {
      if (sortSelect.dataset.sortBound === "true") return;
      sortSelect.dataset.sortBound = "true";

      const openChoice = () => {
        const currentFilters = readCanonicalFilters(sortSelect);
        const rawQuery = currentFilters.q;
        const query = normalizeSearchQuery(
          Array.isArray(rawQuery) ? rawQuery.at(-1) : rawQuery,
        );
        if (query) currentFilters.q = query;
        else delete currentFilters.q;

        noteListingFocus();
        window.location.href = buildProductListHref({
          pathname: sortSelect.dataset.listPathname || window.location.pathname,
          currentFilters,
          overrides: {
            [sortSelect.name === "limit" ? "limit" : "sortBy"]: sortSelect.value,
            page: 1,
          },
        });
      };
      sortSelect.addEventListener("change", openChoice);
      if (chosenBeforeScript(sortSelect)) openChoice();
    });
}
