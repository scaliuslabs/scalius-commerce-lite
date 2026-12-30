import type { BuyerPriceRange, ProductFacet, RatingFacetValue } from "@/lib/api";
import { marketApiUrl } from "@/lib/api/browser-url";
import { readInBackground } from "@/lib/background-read";
import { isProductListQueryKey } from "./product-list-query";
import { closeSheet, leaveFromSheet, openSheet, sheetIsOpen } from "./sheet";
import { noteListingFocus } from "./listing-focus";
import { catalogSwatchPaint } from "./catalog-swatch";
import {
  PRODUCT_LIST_MIN_RATING_PARAM,
  parseProductListRangeKey,
  productListRangeKey,
  type ProductListFilterState,
  type ProductListRangeBound,
} from "./product-list-query";
import { pagePath } from "@/lib/presence-url";
import { formatCount } from "@/lib/store-time-zone";
import { onTextEdit } from "@/lib/text-edits";

function selectedValues(currentFilters: ProductListFilterState, key: string): string[] {
  const value = currentFilters[key];
  return value === undefined ? [] : Array.isArray(value) ? value : [value];
}

/** A range facet's applied bounds, as the URL holds them. */
interface CatalogRangeSelection {
  min: string | null;
  max: string | null;
}

/** The facets with the store's own two (brand, category) named in the page's language; the rest carry the merchant's names. */
export function namedCatalogFacets(facets: readonly ProductFacet[], names: { brand: string; category: string }): ProductFacet[] {
  return facets.map((facet) => facet.kind === "brand" || facet.kind === "category" ? { ...facet, name: names[facet.kind] } : facet);
}

/**
 * Facets worth showing: at least two values, one of which still matches
 * products (a single-value facet filters nothing), a range whose products
 * differ, or any facet the buyer already uses so the selection can be
 * undone. Values the other selections rule out stay listed with a zero count
 * (rendered disabled) so the list does not jump. A value is selected by its
 * URL value, not its label.
 */
export function visibleCatalogFacets(
  facets: readonly ProductFacet[],
  currentFilters: ProductListFilterState,
) {
  return facets
    .map((facet) => {
      if (facet.display === "range") {
        const bound = (name: ProductListRangeBound) =>
          selectedValues(currentFilters, productListRangeKey(facet.slug, name)).at(-1) ?? null;
        const applied: CatalogRangeSelection = { min: bound("min"), max: bound("max") };
        return {
          ...facet,
          values: [] as CatalogFacetValue[],
          applied,
          selectedCount: applied.min !== null || applied.max !== null ? 1 : 0,
        };
      }
      const selected = new Set(selectedValues(currentFilters, facet.slug));
      const values: CatalogFacetValue[] = facet.values.map((value) => ({ ...value, selected: selected.has(value.value) }));
      return { ...facet, values, applied: null, selectedCount: selected.size };
    })
    .filter((facet) =>
      facet.selectedCount > 0 ||
      (facet.display === "range"
        ? Boolean(facet.range && facet.range.max > facet.range.min)
        : facet.values.length >= 2 && facet.values.some(({ count }) => count > 0)),
    );
}

type CatalogFacetValue = ProductFacet["values"][number] & { selected: boolean };
export type VisibleCatalogFacet = ReturnType<typeof visibleCatalogFacets>[number];

/**
 * For the small-catalogue rule: per facet worth showing, the values that
 * still match products (a range, and the price, count 2 when they span).
 */
export function catalogFacetValueCounts(
  facets: readonly VisibleCatalogFacet[],
  priceRange: BuyerPriceRange | undefined,
): number[] {
  const counts = facets.map((facet) => facet.display === "range"
    ? (facet.range && facet.range.max > facet.range.min ? 2 : 1)
    : facet.values.filter(({ count }) => count > 0).length);
  if (priceRange) counts.push(priceRange.max > priceRange.min ? 2 : 1);
  return counts;
}

/** One value row of a facet group: its own facet's input name and URL value. */
interface CatalogFacetRow extends CatalogFacetValue {
  /** The input name: the facet slug this value filters (merged groups hold two). */
  slug: string;
}

/**
 * One group of the filter form. Facets that share a name ("RAM" as an
 * option axis and as an attribute) are one group: its rows keep their own
 * facet's input name, and a label both carry shows once (the first facet's
 * row, the option axis, unless the buyer ticked the other one).
 */
export interface CatalogFacetGroup {
  /** The first facet's slug: the group's id, anchor and `showAll` value. */
  key: string;
  name: string;
  kind: "values" | "range" | "category";
  facets: VisibleCatalogFacet[];
  /** Values in the HTML: every selected one, then the most common, in the facet's own order. */
  rows: CatalogFacetRow[];
  /** Values left out of the HTML ("See more" fetches them, or `?showAll=` renders them). */
  more: number;
  /** `showAll` names this group: every value is in the HTML. */
  expanded: boolean;
  selectedCount: number;
}

const labelKey = (label: string) => label.trim().toLocaleLowerCase().replace(/\s+/g, " ");

/**
 * The filter form's groups: category links, then the facets in the API's
 * order (brand, option axes, then attributes in the category's spec order),
 * same-name value facets merged. At most `valuesInHtml` values per group are
 * sent in the HTML (the Slice 3 budget: 10), every selected value always.
 */
export function catalogFacetGroups(
  facets: readonly VisibleCatalogFacet[],
  { valuesInHtml, showAll }: { valuesInHtml: number; showAll?: string | null },
): CatalogFacetGroup[] {
  const groups: CatalogFacetGroup[] = [];
  const byName = new Map<string, CatalogFacetGroup>();
  for (const facet of facets) {
    const kind = facet.kind === "category" ? "category" : facet.display === "range" ? "range" : "values";
    const nameKey = labelKey(facet.name);
    const existing = kind === "values" ? byName.get(nameKey) : undefined;
    if (existing) {
      existing.facets.push(facet);
      existing.selectedCount += facet.selectedCount;
      continue;
    }
    const group: CatalogFacetGroup = {
      key: facet.slug,
      name: facet.name,
      kind,
      facets: [facet],
      rows: [],
      more: 0,
      expanded: false,
      selectedCount: facet.selectedCount,
    };
    if (kind === "values") byName.set(nameKey, group);
    groups.push(group);
  }
  for (const group of groups) {
    if (group.kind === "range") continue;
    group.expanded = Boolean(showAll) && group.facets.some((facet) => facet.slug === showAll);
    const rows: CatalogFacetRow[] = [];
    const shownLabels = new Map<string, number>();
    for (const facet of group.facets) {
      for (const value of facet.values) {
        // A category is a way on, not a choice: one with nothing left under the filters leads nowhere.
        if (group.kind === "category" && value.count === 0) continue;
        const row = { ...value, slug: facet.slug };
        const at = shownLabels.get(labelKey(value.label));
        if (at === undefined) {
          shownLabels.set(labelKey(value.label), rows.length);
          rows.push(row);
        } else if (row.selected && !rows[at]!.selected) {
          rows[at] = row;
        }
      }
    }
    const limit = group.expanded ? rows.length : Math.max(valuesInHtml, rows.filter((row) => row.selected).length);
    const kept = new Set(
      rows
        .map((row, index) => ({ row, index }))
        .sort((left, right) => Number(right.row.selected) - Number(left.row.selected) || right.row.count - left.row.count || left.index - right.index)
        .slice(0, limit)
        .map(({ index }) => index),
    );
    group.rows = rows.filter((_, index) => kept.has(index));
    group.more = rows.length - group.rows.length;
  }
  return groups;
}

/** One "N★ & up" row of the Customer rating group. */
export interface CatalogRatingRow {
  min: number;
  count: number;
  selected: boolean;
}

/**
 * The Customer rating group (Amazon's "Customer Reviews", Daraz's "Rating"):
 * "4★ & up", "3★ & up", "2★ & up" with their counts in the listing's scope,
 * highest first, plus the buyer's own choice. Nothing while the store has no
 * published review (`hasReviews`) or nothing in scope has one (the API sends
 * no rows), unless the buyer chose a rating and needs to undo it.
 */
export function catalogRatingRows(
  ratingFacet: readonly RatingFacetValue[] | undefined,
  currentFilters: ProductListFilterState,
  hasReviews: boolean,
): CatalogRatingRow[] {
  const chosen = Number(selectedValues(currentFilters, PRODUCT_LIST_MIN_RATING_PARAM).at(-1) ?? 0) || null;
  if (!hasReviews && chosen === null) return [];
  const rows = new Map((ratingFacet ?? []).map(({ min, count }) => [min, count]));
  if (chosen !== null && !rows.has(chosen)) rows.set(chosen, 0);
  if (chosen === null && ![...rows.values()].some((count) => count > 0)) return [];
  return [...rows]
    // One star and up is every product that has a review: it cuts nothing down.
    .filter(([min]) => min > 1 || min === chosen)
    .sort(([left], [right]) => right - left)
    .map(([min, count]) => ({ min, count, selected: min === chosen }));
}

/** A price filter only helps when products differ in price (or one is applied). */
export function showsCatalogPriceFilter(
  priceRange: BuyerPriceRange | undefined,
  currentFilters: ProductListFilterState,
): boolean {
  return Boolean(currentFilters.minPrice || currentFilters.maxPrice) ||
    Boolean(priceRange && priceRange.max > priceRange.min);
}

/**
 * The apply button's words in the store's language: `{count}` stands for the
 * count. The server writes them on the button (`data-show-one`,
 * `data-show-many`, `data-show-none`, `data-show-plain`) so the live count
 * speaks the page's language without shipping the catalogs.
 */
export interface CatalogApplyWords {
  one: string;
  many: string;
  none: string;
}

const ENGLISH_APPLY_WORDS: CatalogApplyWords = {
  one: "Show {count} product",
  many: "Show {count} products",
  none: "No matching products",
};

/** The words a server-rendered apply button carries; English when it carries none. */
function catalogApplyWords(button: HTMLElement): CatalogApplyWords {
  return {
    one: button.dataset.showOne || ENGLISH_APPLY_WORDS.one,
    many: button.dataset.showMany || ENGLISH_APPLY_WORDS.many,
    none: button.dataset.showNone || ENGLISH_APPLY_WORDS.none,
  };
}

/** The phone sheet's apply button for a selection matching `total` products. */
export function catalogApplyButton(
  total: number,
  capped = false,
  words: CatalogApplyWords = ENGLISH_APPLY_WORDS,
): { label: string; disabled: boolean } {
  return total === 0
    ? { label: words.none, disabled: true }
    : { label: (total === 1 && !capped ? words.one : words.many).replace("{count}", `${formatCount(total)}${capped ? "+" : ""}`), disabled: false };
}

/**
 * Shows the counts for the pending selection: every facet value's count (the
 * API counts each facet against the other facets' selections), unticked
 * zero-count values disabled so no combination leads to an empty list, each
 * range's bounds as its placeholders, and the apply button. Values missing
 * from the facets match nothing; without facets only the button changes.
 */
export function applyCatalogFilterCounts(
  form: HTMLFormElement,
  facets: readonly ProductFacet[] | null,
  total: number,
  ratingFacet: readonly RatingFacetValue[] | null = null,
  totalIsCapped = false,
): void {
  // "N★ & up" rows count against every other selection, like a facet value.
  if (ratingFacet) {
    const ratingCounts = new Map(ratingFacet.map(({ min, count }) => [String(min), count]));
    for (const input of form.querySelectorAll<HTMLInputElement>("input[data-catalog-rating]")) {
      if (!input.value) continue;
      const count = ratingCounts.get(input.value) ?? 0;
      input.disabled = count === 0 && !input.checked;
      const countLabel = input.closest("label")?.querySelector("[data-catalog-facet-count]");
      if (countLabel) countLabel.textContent = formatCount(count);
    }
  }
  const counts = new Map(facets?.map((facet) => [
    facet.slug,
    new Map((Array.isArray(facet.values) ? facet.values : []).map(({ value, count }) => [value, count])),
  ]));
  const inputs = facets ? form.querySelectorAll<HTMLInputElement>("input[data-catalog-facet]") : [];
  for (const input of inputs) {
    const count = counts.get(input.name)?.get(input.value) ?? 0;
    input.disabled = count === 0 && !input.checked;
    const countLabel = input.closest("label")?.querySelector("[data-catalog-facet-count]");
    if (countLabel) countLabel.textContent = formatCount(count);
  }
  const ranges = new Map(facets?.map((facet) => [facet.slug, facet.range]));
  const rangeInputs = facets ? form.querySelectorAll<HTMLInputElement>("input[data-catalog-range]") : [];
  for (const input of rangeInputs) {
    const key = parseProductListRangeKey(input.name);
    const bound = key ? ranges.get(key.slug)?.[key.bound] : undefined;
    if (typeof bound === "number" && Number.isFinite(bound)) input.placeholder = String(bound);
  }
  const apply = form.querySelector<HTMLButtonElement>("[data-catalog-filter-apply]");
  if (apply) {
    const { label, disabled } = catalogApplyButton(total, totalIsCapped, catalogApplyWords(apply));
    apply.textContent = label;
    apply.disabled = disabled;
  }
}

/** The filter form as listing URL params, without empty fields. */
export function catalogFilterSearchParams(form: HTMLFormElement): URLSearchParams {
  const params = new URLSearchParams();
  for (const [key, value] of new FormData(form)) {
    const text = String(value).trim().replace(/\s+/g, " ");
    if (text) params.append(key, text);
  }
  return params;
}

/** Listing URL params → the product-list API query that returns only the count. */
export function catalogCountQuery(params: URLSearchParams): URLSearchParams {
  const query = new URLSearchParams();
  for (const [key, value] of params) {
    if (key === "sortBy" || key === "page" || key === "limit" || key === "showAll") continue;
    // Only the keys a listing reads: ad-click, campaign, newsletter and freshness
    // tags are the browser URL's, never the API's (an undeclared key is refused there).
    if (!isProductListQueryKey(key)) continue;
    query.append(key === "q" ? "search" : key, value);
  }
  query.set("limit", "1");
  return query;
}

/** What the buyer reads for a value row (its label, not its count). */
const facetValueText = (row: Element) =>
  row.querySelector("[data-catalog-facet-label]")?.textContent ??
  row.textContent ??
  "";

/**
 * The listing's facets with every value (up to the API's cap: 100, 500
 * brands), for "See more": the same product-list request as the live count,
 * for the page's own URL, read once per page. The public API caches it,
 * validated by its dependencies.
 */
let listingFacetsRequest: { key: string; facets: Promise<ProductFacet[] | null> } | null = null;
function readListingFacets(endpoint: string): Promise<ProductFacet[] | null> {
  const params = new URLSearchParams(window.location.search);
  params.delete("showAll");
  const key = `${endpoint}?${catalogCountQuery(params)}`;
  if (listingFacetsRequest?.key !== key) {
    listingFacetsRequest = {
      key,
      // A throttled read waits and tries again; still throttled, the list stays as it is.
      facets: readInBackground(() => fetch(marketApiUrl(key)))
        .then((response) => (response?.ok ? response.json() : null))
        .then((body: { data?: { facets?: unknown } } | null) => {
          const facets = body?.data?.facets;
          return Array.isArray(facets) ? (facets as ProductFacet[]) : null;
        })
        .catch(() => null),
    };
  }
  const request = listingFacetsRequest;
  // A read that came back empty-handed is not kept: the next "See more" asks again.
  void request.facets.then((facets) => {
    if (!facets && listingFacetsRequest === request) listingFacetsRequest = null;
  });
  return request.facets;
}

/** The query a category link carries: the buyer's filters and search, not their page, sort or `showAll`. */
function carriedListingQuery(): string {
  const params = new URLSearchParams(window.location.search);
  for (const key of ["page", "sortBy", "showAll"]) params.delete(key);
  const query = params.toString();
  return query ? `?${query}` : "";
}

/**
 * Adds a group's values that are not in the HTML, cloned from its first row
 * (so they look, submit and count like the server's), after the last row.
 * Returns the rows it added.
 */
function appendFacetRows(group: HTMLElement, facets: readonly ProductFacet[]): HTMLElement[] {
  const slugs = (group.dataset.facetSlugs ?? "").split(" ").filter(Boolean);
  const category = group.dataset.facetKind === "category";
  const rows = [...group.querySelectorAll<HTMLElement>("[data-catalog-facet-row]")];
  const template = rows.find((row) => (category ? row instanceof HTMLAnchorElement : row.querySelector("input")));
  const anchor = rows.at(-1);
  if (!template || !anchor) return [];
  const seenValues = new Set(rows.map((row) => {
    const input = row.querySelector<HTMLInputElement>("input[data-catalog-facet]");
    return input ? `${input.name}\u0000${input.value}` : facetValueText(row).trim().toLocaleLowerCase();
  }));
  const seenLabels = new Set(rows.map((row) => facetValueText(row).trim().toLocaleLowerCase()));
  const added: HTMLElement[] = [];
  let after: Element = anchor;
  for (const slug of slugs) {
    const facet = facets.find((candidate) => candidate.slug === slug);
    for (const value of facet?.values ?? []) {
      const labelKey = value.label.trim().toLocaleLowerCase();
      if (seenLabels.has(labelKey) || seenValues.has(`${slug}\u0000${value.value}`)) continue;
      if (category && value.count === 0) continue;
      seenLabels.add(labelKey);
      const row = template.cloneNode(true) as HTMLElement;
      row.dataset.catalogFacetAdded = "";
      const text = row.querySelector("[data-catalog-facet-label]");
      const count = row.querySelector("[data-catalog-facet-count]");
      if (text) text.textContent = value.label;
      if (count) count.textContent = formatCount(value.count);
      if (category) {
        (row as HTMLAnchorElement).href = pagePath(`/categories/${encodeURIComponent(value.value)}${carriedListingQuery()}`);
      } else {
        const input = row.querySelector<HTMLInputElement>("input[data-catalog-facet]")!;
        input.name = slug;
        input.value = value.value;
        input.checked = false;
        input.defaultChecked = false;
        input.disabled = value.count === 0;
        const swatch = row.querySelector<HTMLElement>("[data-catalog-swatch]");
        if (swatch) {
          const paint = catalogSwatchPaint(value);
          swatch.style.background = paint ?? "";
        }
      }
      after.after(row);
      after = row;
      added.push(row);
    }
  }
  return added;
}

/**
 * "See more" in place (Amazon, Daraz): the first click fetches the group's
 * other values and adds them; later clicks fold and unfold them. Without
 * JavaScript the link renders the page with every value (`?showAll=`).
 * Resolves once the group holds every value (the facet search waits on it).
 */
function setupFacetMore(form: HTMLFormElement): Map<HTMLElement, () => Promise<void>> {
  const expanders = new Map<HTMLElement, () => Promise<void>>();
  const endpoint = form.dataset.countEndpoint;
  form.querySelectorAll<HTMLAnchorElement>("a[data-catalog-facet-more]").forEach((link) => {
    const group = link.closest<HTMLElement>("[data-catalog-facet-group]");
    // An expanded group (`?showAll=`) already holds every value: its link folds back by navigating.
    if (!group || !endpoint || link.getAttribute("aria-expanded") === "true") return;
    let added: HTMLElement[] | null = null;
    let loading: Promise<void> | null = null;
    const load = () => {
      loading ??= readListingFacets(endpoint).then((facets) => {
        if (!facets) {
          loading = null;
          return;
        }
        added = appendFacetRows(group, facets);
      });
      return loading;
    };
    const show = (open: boolean) => {
      for (const row of added ?? []) row.hidden = !open;
      link.setAttribute("aria-expanded", String(open));
      link.textContent = open ? link.dataset.lessLabel ?? "See less" : link.dataset.moreLabel ?? "See more";
    };
    link.addEventListener("click", (event) => void (async () => {
      event.preventDefault();
      if (added) {
        show(link.getAttribute("aria-expanded") !== "true");
        return;
      }
      link.setAttribute("aria-busy", "true");
      await load();
      link.removeAttribute("aria-busy");
      // The request failed: follow the link (the page with every value).
      if (!added) {
        window.location.href = link.href;
        return;
      }
      show(true);
    })());
    // What the press will ask for is asked for as the pointer or the keyboard comes near, and when the sheet opens.
    for (const near of ["pointerenter", "focusin"]) group.addEventListener(near, () => void load(), { once: true });
    document.querySelectorAll("[data-catalog-filter-open]").forEach((button) => button.addEventListener("click", () => void load(), { once: true }));
    expanders.set(group, async () => {
      await load();
      if (added) show(true);
    });
  });
  return expanders;
}

/**
 * A search field over a long facet list (Apple Gadgets, brand lists): the
 * first keystroke loads the group's other values, then typing hides the
 * values that do not contain the text. Enter never submits the form from it.
 */
function setupCatalogFacetSearch(root: ParentNode, expanders?: Map<HTMLElement, () => Promise<void>>): void {
  root.querySelectorAll<HTMLElement>("[data-catalog-facet-search]").forEach((box) => {
    const input = box.querySelector<HTMLInputElement>("input[data-catalog-facet-query]");
    const list = box.closest<HTMLElement>("fieldset");
    if (!input || !list || box.dataset.bound === "true") return;
    box.dataset.bound = "true";
    box.hidden = false;
    const empty = box.querySelector<HTMLElement>("[data-catalog-facet-search-empty]");
    const more = list.querySelector<HTMLElement>("[data-catalog-facet-more]");
    input.addEventListener("keydown", (event) => {
      if (event.key === "Enter") event.preventDefault();
    });
    onTextEdit(input, () => void (async () => {
      const needle = input.value.trim().toLocaleLowerCase();
      if (needle) await expanders?.get(list)?.();
      let shown = 0;
      list.querySelectorAll<HTMLElement>("[data-catalog-facet-row]").forEach((row) => {
        const match = !needle || facetValueText(row).toLocaleLowerCase().includes(needle);
        row.hidden = !match;
        if (match) shown += 1;
      });
      if (more) more.hidden = Boolean(needle);
      if (empty) empty.hidden = shown > 0;
    })(), undefined, { live: true });
  });
}

/** The listing with what the form holds; from an open sheet the page takes its place, so Back leads out of the list. */
function openFiltered(params: URLSearchParams): void {
  const search = params.toString();
  noteListingFocus();
  leaveFromSheet(`${window.location.pathname}${search ? `?${search}` : ""}`);
}

/** The four prices to choose from write the two fields: another one of them, or none, is one press away. */
function setupPriceChoices(form: HTMLFormElement): void {
  const fields = (["min", "max"] as const).map((bound) => form.querySelector<HTMLInputElement>(`input[name="${bound}Price"]`));
  form.querySelectorAll<HTMLAnchorElement>("a[data-price-min]").forEach((choice, _at, all) => choice.addEventListener("click", (event) => {
    event.preventDefault();
    const chosen = choice.getAttribute("aria-current") !== "true";
    all.forEach((each) => (each === choice && chosen ? each.setAttribute("aria-current", "true") : each.removeAttribute("aria-current")));
    fields.forEach((field, bound) => { if (field) field.value = chosen ? (bound === 0 ? choice.dataset.priceMin : choice.dataset.priceMax) ?? "" : ""; });
    form.dispatchEvent(new CustomEvent("filters:price"));
  }));
}

/**
 * The sheet on a phone, and "All filters" of a computer's row of buttons: the
 * same form, opened modally with its first groups open. In the row one list
 * is open at a time; a press beside it and Escape close it.
 */
function setupFilterPlaces(form: HTMLFormElement): () => boolean {
  const dialog = form.closest<HTMLDialogElement>("dialog");
  const groups = [...form.querySelectorAll<HTMLDetailsElement>(".flt-group")];
  const wide = window.matchMedia("(min-width: 64rem)");
  const inSheet = () => dialog !== null && sheetIsOpen(dialog);
  const inRow = () => wide.matches && form.dataset.placement === "above" && !inSheet();
  document.querySelectorAll<HTMLButtonElement>("[data-catalog-filter-open]").forEach((button) => button.addEventListener("click", () => {
    if (!dialog) return;
    const before = groups.map((group) => group.open);
    groups.forEach((group, at) => { group.open = group.open || at < 4 || group.dataset.chosen !== undefined; });
    dialog.setAttribute("role", "dialog");
    openSheet(dialog, { onClose: () => {
      dialog.setAttribute("role", "group");
      groups.forEach((group, at) => { group.open = before[at]!; });
      button.focus({ preventScroll: true });
    } });
  }));
  const more = form.querySelector<HTMLButtonElement>("[data-catalog-bar-more]");
  more?.addEventListener("click", () => {
    const open = more.getAttribute("aria-expanded") !== "true";
    more.setAttribute("aria-expanded", String(open));
    form.toggleAttribute("data-all", open);
  });
  groups.forEach((group) => group.addEventListener("toggle", () => {
    if (group.open && inRow()) groups.forEach((other) => { if (other !== group) other.open = false; });
  }));
  document.addEventListener("click", (event) => {
    if (!inRow() || !(event.target instanceof Element)) return;
    groups.forEach((group) => { if (group.open && !group.contains(event.target as Element)) group.open = false; });
  });
  form.addEventListener("keydown", (event) => {
    const open = event.key === "Escape" && inRow() ? groups.find((group) => group.open) : undefined;
    if (!open) return;
    event.preventDefault();
    open.open = false;
    open.querySelector("summary")?.focus();
  });
  wide.addEventListener("change", () => { if (dialog && inSheet()) closeSheet(dialog); });
  return () => wide.matches && !inSheet();
}

/**
 * Progressive enhancement for the server-rendered filter form. Without
 * JavaScript it is a plain GET form. With it, desktop applies each change
 * immediately and the phone sheet keeps a live "Show N products" count.
 */
export function setupCatalogFilters(): void {
  const form = document.querySelector<HTMLFormElement>("form[data-catalog-filters]");
  if (!form || form.dataset.filtersBound === "true") return;
  form.dataset.filtersBound = "true";

  // In the page a choice is applied at once; a sheet waits for its "Show 34 products".
  const atOnce = setupFilterPlaces(form);
  const apply = form.querySelector<HTMLButtonElement>("[data-catalog-filter-apply]");
  setupCatalogFacetSearch(form, setupFacetMore(form));
  setupPriceChoices(form);
  const endpoint = form.dataset.countEndpoint;
  let countTimer: ReturnType<typeof setTimeout> | undefined;
  let countRequest: AbortController | undefined;

  const refreshCount = () => {
    if (!apply || !endpoint) return;
    clearTimeout(countTimer);
    countRequest?.abort();
    apply.textContent = apply.dataset.showPlain || "Show products";
    apply.disabled = false;
    countTimer = setTimeout(() => void (async () => {
      const request = new AbortController();
      countRequest = request;
      try {
        // Throttled: the neutral label stays while the read waits its turn; still throttled, it stays.
        const response = await readInBackground(() => fetch(
          marketApiUrl(`${endpoint}?${catalogCountQuery(catalogFilterSearchParams(form))}`),
          { signal: request.signal },
        ), { signal: request.signal });
        if (!response) return;
        const body = (await response.json()) as {
          data?: { pagination?: { total?: unknown; totalIsCapped?: unknown }; facets?: unknown; ratingFacet?: unknown };
        };
        const total = body.data?.pagination?.total;
        const facets = body.data?.facets;
        const ratingFacet = body.data?.ratingFacet;
        if (response.ok && typeof total === "number") {
          applyCatalogFilterCounts(
            form,
            Array.isArray(facets) ? facets as ProductFacet[] : null,
            total,
            Array.isArray(ratingFacet) ? ratingFacet as RatingFacetValue[] : null,
            body.data?.pagination?.totalIsCapped === true,
          );
        }
      } catch {
        // Keep the neutral label; applying still works.
      }
    })(), 250);
  };

  form.addEventListener("submit", (event) => {
    event.preventDefault();
    openFiltered(catalogFilterSearchParams(form));
  });
  form.addEventListener("filters:price", () => (atOnce() ? form.requestSubmit() : refreshCount()));
  form.addEventListener("change", (event) => {
    const target = event.target;
    // A facet's own search narrows its list; it is not a filter.
    if (target instanceof HTMLElement && target.hasAttribute("data-catalog-facet-query")) return;
    // A typed price is applied when its field is left, or on Enter; a chosen range is then no longer it.
    if (target instanceof HTMLInputElement && target.name.endsWith("Price")) form.querySelector("a[data-price-min][aria-current]")?.removeAttribute("aria-current");
    if (atOnce()) form.requestSubmit();
    else refreshCount();
  });

  // A checkbox tapped before this script loaded (slow networks) already holds
  // its new state; apply it now instead of leaving it silently unapplied.
  const tappedEarly = [...form.querySelectorAll<HTMLInputElement>("input[type=checkbox], input[type=radio]")]
    .some((input) => input.checked !== input.defaultChecked);
  if (tappedEarly) {
    if (atOnce()) form.requestSubmit();
    else refreshCount();
  }
}
