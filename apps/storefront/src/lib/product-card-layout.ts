import {
  STOREFRONT_GRIDS,
  storefrontGridAcross,
  type StorefrontCardSize,
  type StorefrontGridId,
  type StorefrontGridSpec,
} from "@scalius/shared/storefront-theme";

/**
 * The product grid in px: the CSS the theme writes (`productGridCss`), image
 * `sizes` and eager loading all come from the theme's grid
 * (packages/shared/src/storefront-theme/tokens.ts `STOREFRONT_GRIDS`), so
 * none of them can say another number of columns than the page draws.
 *
 * How many stand across follows the width of the grid's own container
 * (`.product-grid-frame`), so a grid beside the filters has fewer.
 */

/** A theme's grid and the merchant's size for its cards (`layout.grid`, `layout.cardSize`). */
export interface ProductGridLayout {
  grid: StorefrontGridId;
  cardSize: StorefrontCardSize;
}

/** The filter column beside a listing and the space between the two, from 1024 wide. */
export const FILTER_COLUMN_PX = 256;
export const FILTER_COLUMN_GAP_PX = 24;
/** From these page widths the margins and gaps are the tablet's and the computer's. */
const PAGE_STEPS = [0, 640, 1024] as const;
/** The photo beside the words, by how wide the grid is: phone and from 912. */
export const ROW_PHOTO_PX = { rows: [112, 200], menu: [88, 88] } as const;
const WIDE_ROW_FROM = 912;

/** A list with fewer goods than fit across stands that many across; one or two are held to a readable width. */
export const FEW_PRODUCTS_MAX = 7;

const spec = (layout: ProductGridLayout): StorefrontGridSpec => STOREFRONT_GRIDS[layout.grid];
const step = (viewport: number) => (viewport >= PAGE_STEPS[2] ? 2 : viewport >= PAGE_STEPS[1] ? 1 : 0);

/** Columns in a grid container `width` px wide; `count` is how many goods the list holds. */
export function productGridAcross(layout: ProductGridLayout, width: number, count = Infinity): number {
  const across = [...storefrontGridAcross(layout.grid, layout.cardSize)].reverse().find(([from]) => width >= from)![1];
  return Math.min(across, Math.max(count, Math.min(2, across)));
}

const em = (px: number) => `${px / 16}rem`;

/**
 * The CSS of a theme's grid: how many stand across from each width on, a
 * short list as many across as it has goods, and (`data-whole-rows`) a last
 * row with a hole left out, unless it is the only one or the third of three
 * on a phone. Built only from constants.
 */
export function productGridCss(layout: ProductGridLayout): string {
  const steps = storefrontGridAcross(layout.grid, layout.cardSize);
  const css = [`.product-grid{--across:${steps[0]![1]}}`];
  const few = new Set<number>();
  steps.forEach(([from, across], at) => {
    const rules = at === 0 ? [] : [`.product-grid{--across:${across}}`];
    for (let count = 2; count < Math.min(across, FEW_PRODUCTS_MAX); count += 1) {
      if (few.has(count) || (at === 0 && count <= across)) continue;
      few.add(count);
      rules.push(`[data-few="${count}"]>.product-grid{--across:${count}}`);
    }
    if (rules.length > 0) css.push(from === 0 ? rules.join("") : `@container product-grid (width>=${em(from)}){${rules.join("")}}`);
    if (across > 1) {
      const until = steps[at + 1]?.[0];
      const range = [from > 0 ? `${em(from)}<=` : "", "width", until ? `<${em(until)}` : ""].join("");
      // A last row that starts a line and is not full; on two across the third of three stays.
      const start = `[data-whole-rows]>.product-grid>:nth-child(${across}n+${across === 2 ? 5 : across + 1}):nth-last-child(-n+${across - 1})`;
      const rule = `${start}${across > 2 ? `,${start}~*` : ""}{display:none}`;
      css.push(range === "width" ? rule : `@container product-grid (${range}){${rule}}`);
    }
  });
  return css.join("");
}

/** The grid container's width at a viewport width: the page less its margins, and less the filter column beside it. */
export function productGridWidth(layout: ProductGridLayout, viewport: number, filterColumnPx = 0): number {
  const grid = spec(layout);
  const beside = viewport >= PAGE_STEPS[2] && filterColumnPx > 0 ? filterColumnPx + FILTER_COLUMN_GAP_PX : 0;
  return (grid.bleed && beside === 0 ? viewport : Math.min(viewport, grid.page) - 2 * grid.margin[step(viewport)]!) - beside;
}

/**
 * `beside-filters`: the listing's grid beside its filter column. `rail`: a
 * homepage collection carousel (72% of a phone, then 3, 4 and 5 across).
 * `shelf`: a homepage product rail (2.2 on a phone, then 3.3, 4.4 and 5.3
 * across: the next card always peeks in).
 */
export type ProductGridContext = "grid" | "beside-filters" | "rail" | "shelf";

/** Shelf card widths (components/homepage/ProductRail.astro) as image `sizes`. */
export const SHELF_CARD_SIZES = "(max-width: 639px) 44vw, (max-width: 1023px) 30vw, (max-width: 1279px) 23vw, min(19vw, 256px)";
const RAIL_MAX_WIDTH = 256;

export interface ProductCardImageSlot {
  context?: ProductGridContext;
  /** The filter column beside the grid, in px (`beside-filters`). */
  filterColumnPx?: number;
  /** How many goods the list holds: fewer than fit across stand wider. */
  count?: number;
}

const plans = new Map<string, { sizes: string; maxCssWidth: number }>();

/**
 * `sizes` for a card's photo: one condition for each range of screens with
 * the same number across and the same margins, each a share of the screen
 * less what margins and gaps take, a fixed width once the page stands still.
 */
function cardImagePlan(layout: ProductGridLayout, { context = "grid", filterColumnPx = 0, count = Infinity }: ProductCardImageSlot): { sizes: string; maxCssWidth: number } {
  if (context === "rail") return {
    sizes: `(max-width: 639px) 72vw, (max-width: 1023px) 33vw, (max-width: 1279px) 25vw, min(20vw, ${RAIL_MAX_WIDTH}px)`,
    maxCssWidth: 639 * 0.72,
  };
  if (context === "shelf") return { sizes: SHELF_CARD_SIZES, maxCssWidth: 1279 * 0.23 };
  const key = `${layout.grid}|${layout.cardSize}|${filterColumnPx}|${count}`;
  const known = plans.get(key);
  if (known) return known;
  const grid = spec(layout);
  // The page stands still past its widest; a grid to the edges goes on to the last step.
  const last = grid.bleed ? 1920 : grid.page;
  const ranges: Array<{ signature: string; until: number; size: string; width: number }> = [];
  for (let viewport = 320; viewport <= last; viewport += 1) {
    const width = productGridWidth(layout, viewport, filterColumnPx);
    const photo = ROW_PHOTO_PX[layout.grid as keyof typeof ROW_PHOTO_PX] as readonly [number, number] | undefined;
    const across = productGridAcross(layout, width, count);
    const gap = grid.gap[step(viewport)]![0];
    const card = photo ? photo[width >= WIDE_ROW_FROM ? 1 : 0] : (width - gap * (across - 1)) / across;
    const taken = Math.floor((viewport - width + gap * (across - 1)) / across);
    const signature = photo ? `${card}` : viewport === last && !grid.bleed ? "held" : `${across}|${taken}`;
    const size = photo || signature === "held" ? `${Math.ceil(card)}px` : `calc(${Number((100 / across).toFixed(2))}vw - ${taken}px)`;
    const before = ranges.at(-1);
    if (before?.signature === signature) Object.assign(before, { until: viewport, width: card });
    else ranges.push({ signature, until: viewport, size, width: card });
  }
  const plan = {
    sizes: ranges.map((range, at) => (at === ranges.length - 1 ? range.size : `(max-width: ${range.until}px) ${range.size}`)).join(", ").replaceAll(" - 0px", ""),
    maxCssWidth: Math.max(...ranges.map((range) => range.width)),
  };
  plans.set(key, plan);
  return plan;
}

export function productCardImageSizes(layout: ProductGridLayout, slot: ProductCardImageSlot = {}): string {
  return cardImagePlan(layout, slot).sizes;
}

/** Largest CSS source width the card's `sizes` can request at any viewport. */
export function productCardImageMaxCssWidth(layout: ProductGridLayout, slot: ProductCardImageSlot = {}): number {
  return cardImagePlan(layout, slot).maxCssWidth;
}

export interface ProductCardImageLoading {
  loading: "eager" | "lazy";
  fetchpriority: "high" | "auto";
  decoding: "sync" | "async";
}

/** Cards in a first row on a common laptop (1024px), loaded eagerly. */
export function productGridFirstRow(layout: ProductGridLayout, count = Infinity): number {
  return productGridAcross(layout, productGridWidth(layout, 1024), count);
}

/** Cards that share a phone's first row; one of them is the likely LCP image. */
const HIGH_PRIORITY_CARDS = 2;

/**
 * How a card photo loads. In a list that starts above the fold the first row
 * loads eagerly, and the photos of a phone's first row (two cards, either of
 * which can be the LCP element when the other has no photo) get high
 * priority. Everything else is lazy.
 */
export function productCardImageLoading(
  firstRow: number,
  position: { index?: number; aboveFold?: boolean },
): ProductCardImageLoading {
  const { index, aboveFold = false } = position;
  if (!aboveFold || index === undefined || index >= firstRow) {
    return { loading: "lazy", fetchpriority: "auto", decoding: "async" };
  }
  return index < HIGH_PRIORITY_CARDS
    ? { loading: "eager", fetchpriority: "high", decoding: "sync" }
    : { loading: "eager", fetchpriority: "auto", decoding: "async" };
}
