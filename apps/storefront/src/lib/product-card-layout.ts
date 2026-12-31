import {
  STOREFRONT_GAPS,
  STOREFRONT_PAGE_WIDTH_PX,
  STOREFRONT_ROOMS,
  productGridAcross,
  type ProductGridLayout,
  type StorefrontCardShape,
} from "@scalius/shared/storefront-theme";

/**
 * A card's photo in the theme's grid, in px: image `sizes` and what loads
 * eagerly, from the same numbers as the page's columns
 * (@scalius/shared/storefront-theme/product-grid.ts).
 */

/** The filter column beside a listing and the space between the two, from 1024 wide. */
export const FILTER_COLUMN_PX = 256;
export const FILTER_COLUMN_GAP_PX = 24;
/** From these page widths the margins and gaps are the tablet's and the computer's. */
const PAGE_STEPS = [0, 640, 1024] as const;
/** The photo beside the words, by how wide the grid is: phone and from 912. */
const ROW_PHOTO_PX = [112, 200] as const;
const WIDE_ROW_FROM = 912;

/** What the images' sizes need of a theme's grid. */
interface GridMeasures { page: number; margin: readonly number[]; gap: ReadonlyArray<readonly [number, number]>; bleed: boolean }
const spec = (layout: ProductGridLayout): GridMeasures => ({ page: STOREFRONT_PAGE_WIDTH_PX, margin: STOREFRONT_ROOMS[layout.room].margin, gap: STOREFRONT_GAPS[layout.gap], bleed: layout.gap === "touching" && !layout.rows });
const step = (viewport: number) => (viewport >= PAGE_STEPS[2] ? 2 : viewport >= PAGE_STEPS[1] ? 1 : 0);

/** The grid container's width at a viewport width: the page less its margins, and less the filter column beside it. */
export function productGridWidth(layout: ProductGridLayout, viewport: number, filterColumnPx = 0): number {
  return widthIn(spec(layout), viewport, filterColumnPx);
}

function widthIn(grid: GridMeasures, viewport: number, filterColumnPx: number): number {
  const beside = viewport >= PAGE_STEPS[2] && filterColumnPx > 0 ? filterColumnPx + FILTER_COLUMN_GAP_PX : 0;
  return (grid.bleed && beside === 0 ? viewport : Math.min(viewport, grid.page) - 2 * grid.margin[step(viewport)]!) - beside;
}

/** `beside-filters`: the listing's grid beside its filter column. `row`: a row that slides (components/cards/ProductRow.astro). */
export type ProductGridContext = "grid" | "beside-filters" | "row";

/**
 * How many cards of a row that slides are in sight, and what stands between
 * them, by the row's width (cards/product-card.css): on a phone and a tablet
 * the last is cut, one or two share a phone; on a computer it is cut where
 * there are more than fit, fewer share the row, and up to three have their
 * photo beside their words.
 */
export function productRowSeen(layout: ProductGridLayout, width: number, count = Infinity): { seen: number; gaps: number } {
  const gap = STOREFRONT_GAPS[layout.gap][width < 592 ? 0 : width < 912 ? 1 : 2]![0];
  if (width < 592) return layout.acrossPhone === 1 ? { seen: 1.25, gaps: gap } : count < 3 ? { seen: 2, gaps: gap } : { seen: 2.35, gaps: gap * 2 };
  if (width < 912) return { seen: 3.4, gaps: gap * 3 };
  const fits = width < 1184 ? Math.min(4, layout.across) : layout.across;
  return count > fits ? { seen: fits + 0.3, gaps: gap * fits } : { seen: Math.max(3, Math.min(fits, count)), gaps: gap * (Math.max(3, Math.min(fits, count)) - 1) };
}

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
function cardImagePlan(layout: ProductGridLayout, { context = "grid", filterColumnPx = 0, count = Infinity }: ProductCardImageSlot, shape: StorefrontCardShape): { sizes: string; maxCssWidth: number } {
  const key = `${JSON.stringify(layout)}|${shape}|${context === "row"}|${filterColumnPx}|${count}`;
  const known = plans.get(key);
  if (known) return known;
  // A row stands inside the page's margins, also where the theme's grid goes to the edges.
  const row = context === "row";
  const grid = row ? { ...spec(layout), bleed: false } : spec(layout);
  // The page stands still past its widest; a grid to the edges goes on to the last step.
  const last = grid.bleed ? 1920 : grid.page;
  const ranges: Array<{ signature: string; until: number; size: string; width: number }> = [];
  for (let viewport = 320; viewport <= last; viewport += 1) {
    const width = widthIn(grid, viewport, filterColumnPx);
    const { seen, gaps: rowGaps } = productRowSeen(layout, width, count);
    const photo = layout.rows ? ROW_PHOTO_PX[width >= WIDE_ROW_FROM ? 1 : 0] : undefined;
    const columns = productGridAcross(layout, width, count);
    const { seen: across, gaps } = row ? { seen, gaps: rowGaps } : { seen: columns, gaps: grid.gap[step(viewport)]![0] * (columns - 1) };
    const share = shape === "beside" ? 0.42 : 1;
    const card = photo ?? ((width - gaps) / across) * share;
    const taken = Math.floor(((viewport - width + gaps) / across) * share);
    const signature = photo ? `${card}` : viewport === last && !grid.bleed ? "held" : `${across}|${taken}`;
    const size = photo || signature === "held" ? `${Math.ceil(card)}px` : `calc(${Number(((100 / across) * share).toFixed(2))}vw - ${taken}px)`;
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

export function productCardImageSizes(layout: ProductGridLayout, slot: ProductCardImageSlot = {}, shape: StorefrontCardShape = "plain"): string {
  return cardImagePlan(layout, slot, shape).sizes;
}

/** Largest CSS source width the card's `sizes` can request at any viewport. */
export function productCardImageMaxCssWidth(layout: ProductGridLayout, slot: ProductCardImageSlot = {}, shape: StorefrontCardShape = "plain"): number {
  return cardImagePlan(layout, slot, shape).maxCssWidth;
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
