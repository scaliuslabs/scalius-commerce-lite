import type { ProductOptionDefinition, ProductVariant } from "@/lib/api";
import { isVariantAvailable } from "@/lib/product-sellable-variants";

export type Variant = ProductVariant & {
  discountedPrice?: number;
  discount?: number;
};

export type VariantOptionAvailability = "available" | "incompatible" | "sold_out";
export type VariantSelection = Record<string, string>;

function isVariantPurchasable(variant: Pick<Variant, "trackInventory" | "stock" | "reservedStock" | "availabilityBand">): boolean {
  return isVariantAvailable(variant);
}

function selectedValueMap(variant: Pick<Variant, "selectedOptions">): VariantSelection {
  return Object.fromEntries(
    variant.selectedOptions.map((option) => [option.optionDefinitionId, option.optionValueId]),
  );
}

function variantMatchesSelection(
  variant: Pick<Variant, "selectedOptions">,
  selection: VariantSelection,
): boolean {
  const values = selectedValueMap(variant);
  return Object.entries(selection).every(([definitionId, valueId]) => values[definitionId] === valueId);
}

export function filterVariantsBySelection(
  variants: Variant[],
  selection: VariantSelection,
): Variant[] {
  return variants.filter((variant) => variantMatchesSelection(variant, selection));
}

export function resolveVariantImageForSelection(
  variants: Variant[],
  selection: VariantSelection,
): string | null {
  if (Object.keys(selection).length === 0) return null;
  const candidates = filterVariantsBySelection(variants, selection);
  if (candidates.length === 0) return null;
  const imageIds = new Set(candidates.map((variant) => variant.imageId ?? null));
  return imageIds.size === 1 ? (candidates[0]?.imageId ?? null) : null;
}

export function resolveExactVariantSelection(
  variants: Variant[],
  selection: VariantSelection | { variantId?: string | null },
): { variant: Variant; selection: VariantSelection } | null {
  if (Object.prototype.hasOwnProperty.call(selection, "variantId")) {
    const variantSelection = selection as { variantId?: string | null };
    const variant = variants.find((candidate) => candidate.id === variantSelection.variantId);
    return variant ? { variant, selection: selectedValueMap(variant) } : null;
  }
  const valueSelection = selection as VariantSelection;
  const selectionCount = Object.keys(valueSelection).length;
  const variant = variants.find((candidate) =>
    candidate.selectedOptions.length === selectionCount && variantMatchesSelection(candidate, valueSelection),
  );
  return variant ? { variant, selection: selectedValueMap(variant) } : null;
}

export function getVariantOptionAvailabilityMap(
  variants: Variant[],
  definitionId: string,
  valueIds: string[],
  selection: VariantSelection,
): Map<string, VariantOptionAvailability> {
  const withoutCurrent = { ...selection };
  delete withoutCurrent[definitionId];
  const result = new Map<string, VariantOptionAvailability>();
  for (const valueId of valueIds) {
    const globalCandidates = variants.filter((variant) => variantMatchesSelection(variant, { [definitionId]: valueId }));
    const contextualCandidates = variants.filter((variant) =>
      variantMatchesSelection(variant, { ...withoutCurrent, [definitionId]: valueId }),
    );
    if (contextualCandidates.some(isVariantPurchasable)) result.set(valueId, "available");
    else if (contextualCandidates.length > 0 || globalCandidates.every((variant) => !isVariantPurchasable(variant))) result.set(valueId, "sold_out");
    else result.set(valueId, "incompatible");
  }
  return result;
}

/**
 * Whether a buyer chooses an option by looking at it: a colour, or an option
 * whose values each have a swatch or a photo of their own.
 */
export function isLookOption(option: ProductOptionDefinition, variants: readonly Variant[]): boolean {
  return option.standardMapping === "color"
    || option.values.some((value) => value.swatch?.color || value.swatch?.imageUrl)
    || valuePhotos(option, variants).size > 0;
}

/** Each value's own photo, where every value has one and they differ; else none. */
export function valuePhotos(option: ProductOptionDefinition, variants: readonly Variant[]): Map<string, { id: string; url: string }> {
  const photos = new Map<string, { id: string; url: string }>();
  for (const variant of variants) {
    const value = variant.selectedOptions.find((each) => each.optionDefinitionId === option.id)?.optionValueId;
    if (!value) continue;
    const seen = photos.get(value);
    if (!variant.imageId || !variant.imageUrl || (seen && seen.id !== variant.imageId)) return new Map();
    photos.set(value, { id: variant.imageId, url: variant.imageUrl });
  }
  return new Set([...photos.values()].map(({ id }) => id)).size === photos.size && photos.size > 1 ? photos : new Map();
}

/**
 * The choice a page opens with: what is
 * chosen by looking (the first one that can be bought: the photo needs one),
 * and an option with one value, which is no choice. Every other question, a
 * size above all, stays open: a size nobody looked at comes back at the shop's
 * cost. Nothing is chosen when every SKU is sold out.
 */
export function createInitialSelection(
  options: ProductOptionDefinition[],
  variants: Variant[],
): VariantSelection {
  const first = variantsInOptionOrder(options, variants.filter(isVariantPurchasable))[0];
  if (!first) return {};
  const values = selectedValueMap(first);
  const selection: VariantSelection = {};
  for (const option of options) {
    const made = new Set(variants.map((variant) => selectedValueMap(variant)[option.id]));
    if (values[option.id] && (made.size === 1 || isLookOption(option, variants))) selection[option.id] = values[option.id]!;
  }
  return selection;
}

/** The query key of a link that names values to open on: `/products/bag?choose=Brown`. */
export const CHOOSE_PARAM = "choose";

/** The opening choice with the values a link names, found by their words whatever the case; a word no option has is ignored. */
export function selectionWithNamedValues(options: readonly Pick<ProductOptionDefinition, "id">[], variants: Variant[], selection: VariantSelection, named: readonly string[]): VariantSelection {
  const same = (a: string, b: string) => a.trim().toLocaleLowerCase() === b.trim().toLocaleLowerCase();
  const order = options.map(({ id }) => id);
  return named.reduce((chosen, word) => {
    const value = variants.flatMap(({ selectedOptions }) => selectedOptions).find((option) => same(option.value, word));
    return value ? reconcileSelectionForValue(variants, value.optionDefinitionId, value.optionValueId, chosen, order) : chosen;
  }, selection);
}

/**
 * The SKU whose own parts (a set's contents, its prices by quantity) stand on
 * the page: the chosen one, else the first the choice still allows, so
 * choosing it adds nothing and pushes nothing.
 */
export function variantInView<TVariant extends Variant>(variants: TVariant[], selection: VariantSelection): TVariant | null {
  const allowed = variants.filter((variant) => variantMatchesSelection(variant, selection));
  return allowed.find(isVariantPurchasable) ?? allowed[0] ?? null;
}

/**
 * SKUs in the merchant's option order (the first option's values first, then
 * the next option's), as the option buttons list them: Red / S, Red / M,
 * Red / L, Blue / S. Equal ranks keep their order.
 */
export function variantsInOptionOrder<TVariant extends Variant>(
  options: ProductOptionDefinition[],
  variants: readonly TVariant[],
): TVariant[] {
  const rank = (variant: Variant) => {
    const values = selectedValueMap(variant);
    return options.map((option) => option.values.findIndex((value) => value.id === values[option.id]));
  };
  return variants
    .map((variant) => ({ variant, rank: rank(variant) }))
    .sort((a, b) => {
      for (let i = 0; i < a.rank.length; i += 1) if (a.rank[i] !== b.rank[i]) return a.rank[i]! - b.rank[i]!;
      return 0;
    })
    .map(({ variant }) => variant);
}

/** A SKU's choices in the merchant's option order ("Red / L"), whatever order the SKU lists them in. */
export function variantChoiceLabel(options: ProductOptionDefinition[], variant: Variant): string {
  const values = selectedValueMap(variant);
  return options
    .map((option) => option.values.find((value) => value.id === values[option.id])?.value)
    .filter((value): value is string => Boolean(value))
    .join(" / ");
}

export function reconcileSelectionForValue(
  variants: Variant[],
  definitionId: string,
  valueId: string,
  current: VariantSelection,
  optionOrder: string[],
): VariantSelection {
  const next = { ...current, [definitionId]: valueId };
  if (filterVariantsBySelection(variants, next).length > 0) return next;
  for (const otherId of [...optionOrder].reverse()) {
    if (otherId === definitionId || next[otherId] === undefined) continue;
    delete next[otherId];
    if (filterVariantsBySelection(variants, next).length > 0) break;
  }
  return next;
}

export function validateSelection(
  selection: VariantSelection,
  options: ProductOptionDefinition[],
  variants: Variant[],
): { valid: boolean; reason?: "missing_option" | "unavailable" | "sold_out"; variant?: Variant; missingOption?: ProductOptionDefinition } {
  const missing = options.find((option) => !selection[option.id]);
  if (missing) return { valid: false, reason: "missing_option", missingOption: missing };
  const resolved = resolveExactVariantSelection(variants, selection)?.variant;
  if (!resolved) return { valid: false, reason: "unavailable" };
  if (!isVariantPurchasable(resolved)) return { valid: false, reason: "sold_out" };
  return { valid: true, variant: resolved };
}

/**
 * The buy form's container, found by its host-only marker (the sanitizer
 * strips `data-sx-*` from app markup): app markup never feeds the SKUs.
 */
function buyFormContainer(): ParentNode | null {
  return document.querySelector("[data-sx-product-summary]");
}

/** The SKUs the buy form drew (`root`: its container). */
export function loadVariantsFromDOM(root: ParentNode | null = buyFormContainer()): Variant[] {
  const element = root?.querySelector('[data-sx-buy="variants"]');
  if (!element?.textContent) return [];
  try {
    const value = JSON.parse(element.textContent);
    return Array.isArray(value) ? value : [];
  } catch {
    return [];
  }
}

export function loadOptionsFromDOM(root: ParentNode | null = buyFormContainer()): ProductOptionDefinition[] {
  const element = root?.querySelector('[data-sx-buy="options"]');
  if (!element?.textContent) return [];
  try {
    const value = JSON.parse(element.textContent);
    return Array.isArray(value) ? value : [];
  } catch {
    return [];
  }
}

export function shouldShowStartingVariantPrice(
  hasCustomerOptions: boolean,
  exactVariant?: Variant | null,
): boolean {
  return hasCustomerOptions && !exactVariant;
}

/**
 * The choice the product page opens on and the SKUs its first price is read
 * from. One answer for the buy box and for the page's metadata (Open Graph,
 * Product JSON-LD, analytics), so they always state the price the buyer sees.
 * A link to a sold-out combination still shows that combination.
 */
export function initialVariantPresentation<TVariant extends Variant>(
  options: ProductOptionDefinition[],
  variants: TVariant[],
  initialVariant: TVariant | null = null,
  initialUnavailableVariant: TVariant | null = null,
): {
  selection: VariantSelection;
  selectedVariant: TVariant | null;
  stockVariant: TVariant | null;
  pricingVariants: TVariant[];
} {
  const selection = initialUnavailableVariant
    ? selectedValueMap(initialUnavailableVariant)
    : initialVariant
      ? selectedValueMap(initialVariant)
      : createInitialSelection(options, variants);
  const selectedVariant = initialVariant
    ?? (resolveExactVariantSelection(variants, selection)?.variant as TVariant | undefined)
    ?? null;
  const stockVariant = initialUnavailableVariant ?? selectedVariant;
  const pricingVariants = stockVariant
    ? [stockVariant]
    : Object.keys(selection).length
      ? (filterVariantsBySelection(variants, selection) as TVariant[])
      : variants;
  return { selection, selectedVariant, stockVariant, pricingVariants };
}
