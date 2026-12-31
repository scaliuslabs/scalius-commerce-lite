/**
 * How each option of a product is drawn (BuyFormOptions.astro), decided on the
 * server from its values alone: a photo or a colour as itself, a word as a
 * word, a long list still in sight. Nothing is hidden by a script.
 */
import type { ProductOptionDefinition, ProductVariant } from "@/lib/api";
import type { STOREFRONT_OPTION_COLOURS, STOREFRONT_OPTION_WORDS } from "@scalius/shared/storefront-theme";
import { mediaGroundOf, type MediaGround } from "@scalius/shared/media-variants";
import { mediaImageUrl } from "@/lib/media-url";
import { getVariantOptionAvailabilityMap, valuePhotos, type VariantOptionAvailability, type VariantSelection } from "./variant-state-machine";

/** How a theme draws options that are words, and those that are colours or have photos (product-layouts.ts). */
export type OptionWords = (typeof STOREFRONT_OPTION_WORDS)[number];
export type OptionColours = (typeof STOREFRONT_OPTION_COLOURS)[number];

export interface BuyFormOptionGroup {
  id: string;
  name: string;
  /**
   * `one`: a value that is no choice, one line of text; `looks`: colours or
   * photos as themselves; `named`: the photo or colour with its name under
   * it; `words`: words in boxes; `list`: the device's own list.
   */
  kind: "one" | "looks" | "named" | "words" | "list";
  /** Words: the least width of a value in px where they stand in equal columns; none where each is as wide as its word. */
  least?: number;
  values: Array<{
    id: string;
    value: string;
    selected: boolean;
    status: VariantOptionAvailability;
    ariaLabel: string;
    /** Its price, where the values of this option alone make the price. */
    price: string | null;
    /** The merchant's swatch or the value's own photo, else null: a word. */
    swatch: { color: string | null; imageUrl: string | null; ground: MediaGround | undefined } | null;
    /** Past the first rows: shown on a press on "Show all". Never a box that scrolls. */
    more: boolean;
  }>;
}

/** Words in equal columns from so many on; fewer are as wide as they are. */
const COLUMNS_FROM = 7;
/** Rows in sight before "Show all". */
const ROWS = 3;
/** Letters of the longest value or price → its least width, and how many stand in a row of a phone. */
const COLUMNS: ReadonlyArray<readonly [letters: number, least: number, inRow: number]> = [[3, 48, 6], [6, 74, 4], [10, 100, 3], [17, 150, 2], [Infinity, 240, 1]];
/** In a row of a phone. */
const LOOKS_IN_ROW = { dots: 7, photos: 4, named: 4 } as const;

const segmenter = new Intl.Segmenter();
/** Letters as they are drawn: "ড়া" is one. */
const letters = (text: string) => [...segmenter.segment(text)].length;

export function optionGroups({ options, variants, selection, words, colours, price, label }: {
  options: ProductOptionDefinition[];
  variants: ProductVariant[];
  selection: VariantSelection;
  words: OptionWords;
  colours: OptionColours;
  /** A SKU's price as the buyer pays it, and as he reads it. */
  price: { of: (variant: ProductVariant) => number; format: (amount: number) => string };
  label: (option: string, value: string, status: VariantOptionAvailability) => string;
}): BuyFormOptionGroup[] {
  return options.map((option) => {
    const availability = getVariantOptionAvailabilityMap(variants, option.id, option.values.map(({ id }) => id), selection);
    const photos = valuePhotos(option, variants);
    const prices = pricesOf(option, variants, price.of);
    const photoOf = (value: (typeof option.values)[number]) => value.swatch?.imageUrl ?? photos.get(value.id)?.url ?? null;
    // Dots are the merchant's colours (a pattern's photo among them), photos are photos: one kind in a row. Where the kind asked
    // for lacks some and the other has them all, the row is the other; where neither is whole, each value shows what it has.
    const whole = { dots: option.values.every(({ swatch }) => swatch?.color || swatch?.imageUrl), photos: option.values.every(photoOf) };
    const dots = colours === "dots" ? whole.dots || !whole.photos : !whole.photos && whole.dots;
    const drawn = option.values.map((value) => {
      const color = value.swatch?.color ?? null;
      const own = dots && color ? null : photoOf(value);
      return { value, swatch: own || color ? { color: own ? null : color, imageUrl: own ? mediaImageUrl(own, 144) || own : null, ground: mediaGroundOf(own) ?? undefined } : null };
    });
    // An option is a colour where at least half of its values can be seen as one.
    const seen = drawn.length > 1 && drawn.filter(({ swatch }) => swatch).length * 2 >= drawn.length;
    const kind: BuyFormOptionGroup["kind"] = option.values.length === 1 ? "one"
      : seen ? (colours === "words" ? "words" : colours === "list" ? "list" : colours === "named" ? "named" : "looks")
        : words === "list" ? "list" : "words";
    const looks = kind === "looks" || kind === "named";
    const longest = Math.max(0, ...option.values.flatMap(({ id, value }) => [letters(value), letters(prices ? price.format(prices.get(id)!) : "")]));
    const [, least, inRow] = COLUMNS.find(([most]) => longest <= most)!;
    const columns = kind === "words" && (words === "joined" || option.values.length >= COLUMNS_FROM);
    const shown = kind === "words" ? ROWS * inRow : looks ? ROWS * LOOKS_IN_ROW[kind === "named" ? "named" : drawn.some(({ swatch }) => swatch?.imageUrl) ? "photos" : "dots"] : Infinity;
    // One more is not worth a press.
    const fold = option.values.length > shown + 1;
    return {
      id: option.id,
      name: option.name,
      kind,
      ...(columns ? { least } : {}),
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
          more: fold && index >= shown,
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
