/**
 * How each option of a product is drawn (BuyFormOptions.astro), decided on the
 * server from its values alone: a photo or a colour as itself, a word as a
 * word, a long list still in sight. Nothing is hidden by a script.
 */
import type { ProductOptionDefinition, ProductVariant } from "@/lib/api";
import type { StorefrontBuyFormOptionLayout } from "@scalius/shared/plugins/storefront-protocol";
import { mediaImageUrl } from "@/lib/media-url";
import { getVariantOptionAvailabilityMap, valuePhotos, type VariantOptionAvailability, type VariantSelection } from "./variant-state-machine";

export interface BuyFormOptionGroup {
  id: string;
  name: string;
  /**
   * `one`: a value that is no choice, one line of text; `looks`: photos and
   * colours; `words`: each as wide as its word; `grid`: seven and more in equal
   * columns; `list`: the phone's own list, for many long ones that are no size.
   */
  kind: "one" | "looks" | "words" | "grid" | "list";
  /** Grid: the least width of a value in px, by its longest. */
  least?: number;
  /** Colours, more than two rows hold: they stand in one row that slides, and the label says how many. */
  slides: boolean;
  /** They slide and every one is a very long word: all of one width, so that the edge cuts one. */
  even: boolean;
  values: Array<{
    id: string;
    value: string;
    selected: boolean;
    status: VariantOptionAvailability;
    ariaLabel: string;
    /** Its price, where the values of this option alone make the price. */
    price: string | null;
    /** The merchant's swatch or the value's own photo, else null: a word. */
    swatch: { color: string | null; imageUrl: string | null } | null;
    /** Past the first four rows: shown on a press on "Show all". */
    more: boolean;
  }>;
}

/** Up to so many colours stand in at most two rows of six. */
const TWO_ROWS = 12;
const GRID_FROM = 7;
/** Rows of a grid before "Show all". */
const ROWS = 4;
/** Letters of the longest value → its least width, and how many stand in a row of a phone. */
const COLUMNS: ReadonlyArray<readonly [letters: number, least: number, inRow: number]> = [[3, 46, 6], [6, 74, 4], [10, 100, 3], [17, 150, 2], [Infinity, 240, 1]];

/** A letter's width, what a button has around its word, and a phone's row (px): enough to say how many rows of words there will be. */
const [LETTER, AROUND, PHONE_ROW] = [7, 34, 328];

const segmenter = new Intl.Segmenter();
/** Letters as they are drawn: "ড়া" is one. */
const letters = (text: string) => [...segmenter.segment(text)].length;

export function optionGroups({ options, variants, selection, layout, price, label }: {
  options: ProductOptionDefinition[];
  variants: ProductVariant[];
  selection: VariantSelection;
  layout: StorefrontBuyFormOptionLayout;
  /** A SKU's price as the buyer pays it, and as he reads it. */
  price: { of: (variant: ProductVariant) => number; format: (amount: number) => string };
  label: (option: string, value: string, status: VariantOptionAvailability) => string;
}): BuyFormOptionGroup[] {
  return options.map((option) => {
    const availability = getVariantOptionAvailabilityMap(variants, option.id, option.values.map(({ id }) => id), selection);
    const photos = layout === "swatches" ? valuePhotos(option, variants) : new Map<string, { url: string }>();
    const prices = pricesOf(option, variants, price.of);
    const drawn = option.values.map((value) => {
      const own = layout !== "swatches" ? null : value.swatch?.imageUrl ?? photos.get(value.id)?.url ?? null;
      const color = layout === "swatches" ? value.swatch?.color ?? null : null;
      return { value, swatch: own || color ? { color, imageUrl: own ? mediaImageUrl(own, 144) || own : null } : null };
    });
    const longest = Math.max(0, ...option.values.map(({ value }) => letters(value)));
    // One value the merchant gave no swatch keeps its word among the others' colours.
    // Colours are looked through, not looked up: never folded nor in a list. As words they stand in up to three rows, more slide.
    const manyColours = option.standardMapping === "color" && option.values.length >= GRID_FROM;
    const rows = option.values.reduce((width, { value }) => width + letters(value) * LETTER + AROUND, 0) / PHONE_ROW;
    const looks = drawn.length > 1 && drawn.filter(({ swatch }) => swatch).length * 2 >= drawn.length;
    const isSize = option.standardMapping === "size";
    const kind: BuyFormOptionGroup["kind"] = option.values.length === 1 ? "one"
      : layout === "select" || (!looks && !isSize && !manyColours && option.values.length > (longest > 17 ? 12 : 24)) ? "list"
        : looks ? "looks" : option.values.length < GRID_FROM || (manyColours && rows <= 3.2) ? "words" : "grid";
    const [, least, inRow] = COLUMNS.find(([most]) => longest <= most)!;
    const slides = kind === "looks" ? option.values.length > TWO_ROWS : kind === "grid" && manyColours;
    const fold = kind === "grid" && !slides && option.values.length > ROWS * inRow;
    return {
      id: option.id,
      name: option.name,
      kind,
      ...(kind === "grid" && !slides ? { least } : {}),
      slides,
      even: slides && !looks && option.values.every(({ value }) => letters(value) > 17),
      values: drawn.map(({ value, swatch }, index) => {
        const status = availability.get(value.id) ?? "sold_out";
        return {
          id: value.id,
          value: value.value,
          selected: selection[option.id] === value.id,
          status,
          ariaLabel: label(option.name, value.value, status),
          price: looks || !prices ? null : price.format(prices.get(value.id)!),
          swatch: looks ? swatch : null,
          more: fold && index >= ROWS * inRow,
        };
      }),
    };
  });
}

/** Each value's price, where every SKU of a value costs the same and the values differ. */
function pricesOf(option: ProductOptionDefinition, variants: ProductVariant[], priceOf: (variant: ProductVariant) => number): Map<string, number> | null {
  const prices = new Map<string, number>();
  for (const variant of variants) {
    const value = variant.selectedOptions.find((each) => each.optionDefinitionId === option.id)?.optionValueId;
    if (!value) return null;
    const price = priceOf(variant);
    if (prices.has(value) && prices.get(value) !== price) return null;
    prices.set(value, price);
  }
  return new Set(prices.values()).size > 1 && prices.size === option.values.length ? prices : null;
}
