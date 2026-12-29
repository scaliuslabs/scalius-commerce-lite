// How cards lay out in the fluid product grid (its widths: `@scalius/shared/storefront-theme` product-grid.ts).
import {
  PX_PER_REM,
  PRODUCT_GRID_STEPS_REM,
  STOREFRONT_LISTING_FILTER_SPECS,
  productGridCardMin,
  productGridGap,
  type StorefrontDensitySpec,
  type StorefrontListingFilterStyle,
} from "@scalius/shared/storefront-theme";

type ThemeGrid = StorefrontDensitySpec;

/** The Tailwind page gutters around grids: px-4, sm:px-6, lg:px-8. */
const PAGE_GUTTER_PX = [
  { from: 0, px: 16 },
  { from: 640, px: 24 },
  { from: 1024, px: 32 },
] as const;
/** The gap between the filter column and the grid (gap-6), from 1024px. */
export const FILTER_COLUMN_GAP_PX = 24;

/**
 * The listing's filters as far as the grid needs them: the style, and the
 * template's own column width when it overrides the style's measured one
 * (`resolved.blocks.listing.filters`).
 */
export interface ListingFilterColumnSource {
  style: StorefrontListingFilterStyle;
  /** The resolved spec, the template's own override included. */
  spec?: { column?: number | null } | null;
  column?: number | null;
}

const positive = (value: unknown): value is number => typeof value === "number" && value > 0;

/**
 * The filter column beside a listing grid, in px: the resolved spec's
 * column (`filters.spec.column`, which carries a template's override), else
 * the style's measured column (`STOREFRONT_LISTING_FILTER_SPECS[style]`:
 * 240 dense, 270 comfortable); 0 when the facets live in a bar or a drawer.
 * Pass it to the sizes helper so card images follow the grid the sidebar
 * leaves.
 */
export function listingFilterColumnPx(filters: ListingFilterColumnSource | null | undefined): number {
  if (!filters) return 0;
  const style = STOREFRONT_LISTING_FILTER_SPECS[filters.style];
  if (!style || style.placement !== "sidebar") return 0;
  return [filters.spec?.column, filters.column, style.column].find(positive) ?? 0;
}

/**
 * Columns `auto-fill` creates in a grid container `width` px wide. A grid
 * capped at `maxColumns` (a homepage grid section's `columns`: each column
 * is at least 1/N of the row, components/homepage/ProductGridSection.astro)
 * makes the fewer of the two.
 */
export function productGridColumnCount(grid: ThemeGrid, width: number, maxColumns = Infinity): number {
  const cardMin = productGridCardMin(grid, width);
  const gap = productGridGap(grid, width);
  return Math.max(1, Math.min(maxColumns, Math.floor((width + gap) / (cardMin + gap))));
}

/**
 * `rail` is a homepage collection carousel (72% of a phone, then 3, 4 and 5
 * across); `shelf` a homepage product rail (2.2 on a phone, then 3.3, 4.4
 * and 5.3 across: the next card always peeks in).
 */
export type ProductGridContext = "grid" | "beside-filters" | "rail" | "shelf";

/** Shelf card widths (components/homepage/ProductRail.astro) as image `sizes`. */
export const SHELF_CARD_SIZES = "(max-width: 639px) 44vw, (max-width: 1023px) 30vw, (max-width: 1279px) 23vw, min(19vw, 256px)";
/**
 * How a listing grid lays cards out in a container narrower than the tablet
 * step: the density's columns, or one card per row with the photo beside
 * the text (Amazon, Target, Star Tech phone listings).
 */
export type ProductGridPhoneLayout = "grid" | "list-row";
/** The photo column of a list row (theme-foundation.css `--card-row-media`). */
export const LIST_ROW_MEDIA_PX = 120;

function pageGutter(viewport: number): number {
  return [...PAGE_GUTTER_PX].reverse().find((gutter) => viewport >= gutter.from)!.px;
}

/**
 * The page's width (STOREFRONT_PAGE_WIDTH, `clamp(80rem, 90vw, 90rem)`) in px:
 * the whole viewport up to 1280, 1280 up to where nine tenths of the viewport
 * pass it, those nine tenths, and 1440 from 1600 on.
 */
export const PAGE_WIDTH_PX = { min: 1280, share: 0.9, max: 1440 } as const;
const PAGE_CAPPED_FROM_PX = PAGE_WIDTH_PX.max / PAGE_WIDTH_PX.share;

function pageWidth(viewport: number): { px: number; slope: number } {
  if (viewport <= PAGE_WIDTH_PX.min) return { px: viewport, slope: 1 };
  const share = viewport * PAGE_WIDTH_PX.share;
  if (share <= PAGE_WIDTH_PX.min) return { px: PAGE_WIDTH_PX.min, slope: 0 };
  return share < PAGE_WIDTH_PX.max ? { px: share, slope: PAGE_WIDTH_PX.share } : { px: PAGE_WIDTH_PX.max, slope: 0 };
}

/**
 * The grid container width (px) at a viewport width: the page's width minus
 * the gutters, minus the filter column (`filterColumnPx`, see
 * listingFilterColumnPx) and its gap beside it from 1024px.
 */
export function productGridWidth(
  viewport: number,
  context: Exclude<ProductGridContext, "rail" | "shelf">,
  filterColumnPx = 0,
): number {
  const content = pageWidth(viewport).px - 2 * pageGutter(viewport);
  return context === "beside-filters" && viewport >= 1024 && filterColumnPx > 0
    ? content - filterColumnPx - FILTER_COLUMN_GAP_PX
    : content;
}

const sizesCache = new Map<string, { sizes: string; maxCssWidth: number }>();

const RAIL_MAX_WIDTH = 256; // ProductRail's max-w-7xl container, five cards across.

function railImagePlan(context: "rail" | "shelf") {
  if (context === "rail") return {
    sizes: `(max-width: 639px) 72vw, (max-width: 1023px) 33vw, (max-width: 1279px) 25vw, min(20vw, ${RAIL_MAX_WIDTH}px)`,
    maxCssWidth: Math.max(639 * 0.72, 1023 * 0.33, 1279 * 0.25, RAIL_MAX_WIDTH),
  };
  return {
    sizes: SHELF_CARD_SIZES,
    maxCssWidth: Math.max(639 * 0.44, 1023 * 0.3, 1279 * 0.23, RAIL_MAX_WIDTH),
  };
}

/**
 * `sizes` for a product card image. For grids it follows the fluid columns:
 * one media condition per viewport range with the same column count and
 * gutter, each the page's share of the viewport by columns minus the gutters
 * and gaps (the widest card of the range), a fixed width while the page's
 * width stands still.
 * `rail` and `shelf` are the homepage rails (ProductRail.astro). With the
 * `list-row` phone layout, a grid narrower than the tablet step shows one
 * card per row with a fixed-width photo.
 */
function cardImagePlan(
  grid: ThemeGrid,
  context: ProductGridContext = "grid",
  phoneLayout: ProductGridPhoneLayout = "grid",
  maxColumns = Infinity,
  filterColumnPx = 0,
): { sizes: string; maxCssWidth: number } {
  if (context === "rail" || context === "shelf") return railImagePlan(context);
  const key = `${JSON.stringify(grid)}|${context}|${phoneLayout}|${maxColumns}|${filterColumnPx}`;
  const cached = sizesCache.get(key);
  if (cached) return cached;

  const ranges: Array<{ signature: string; until: number; size: string; slope: number; offset: number }> = [];
  for (let viewport = 320; viewport <= PAGE_CAPPED_FROM_PX; viewport += 1) {
    const { slope } = pageWidth(viewport);
    const width = productGridWidth(viewport, context, filterColumnPx);
    const rows = phoneLayout === "list-row" && width < PRODUCT_GRID_STEPS_REM.tablet * PX_PER_REM;
    const columns = productGridColumnCount(grid, width, maxColumns);
    const fixed = viewport * slope - width;
    const signature = rows ? "rows" : slope === 0 ? `held|${width}` : `${columns}|${slope}|${Math.round(fixed)}`;
    const last = ranges.at(-1);
    if (last?.signature === signature) {
      last.until = viewport;
      continue;
    }
    const gap = productGridGap(grid, width);
    // The first viewport of a range has the smallest gap, so the card width
    // below is the range's widest: an image is never undersized.
    const share = Number(((slope * 100) / columns).toFixed(2));
    const offset = rows ? LIST_ROW_MEDIA_PX : slope === 0
      ? Math.ceil((width - gap * (columns - 1)) / columns)
      : -Math.floor((fixed + gap * (columns - 1)) / columns);
    ranges.push({
      signature,
      until: viewport,
      size: rows || slope === 0 ? `${offset}px` : `calc(${share}vw - ${-offset}px)`,
      slope: rows ? 0 : share / 100,
      offset,
    });
  }
  const sizes = ranges
    .map((range, index) => (index === ranges.length - 1 ? range.size : `(max-width: ${range.until}px) ${range.size}`))
    .join(", ");
  const plan = { sizes, maxCssWidth: Math.max(...ranges.map((range) => range.slope * range.until + range.offset)) };
  sizesCache.set(key, plan);
  return plan;
}

export function productCardImageSizes(
  grid: ThemeGrid,
  context: ProductGridContext = "grid",
  phoneLayout: ProductGridPhoneLayout = "grid",
  maxColumns = Infinity,
  filterColumnPx = 0,
): string {
  return cardImagePlan(grid, context, phoneLayout, maxColumns, filterColumnPx).sizes;
}

/** Largest CSS source width the card's `sizes` can request at any viewport. */
export function productCardImageMaxCssWidth(
  grid: ThemeGrid,
  context: ProductGridContext = "grid",
  phoneLayout: ProductGridPhoneLayout = "grid",
  maxColumns = Infinity,
  filterColumnPx = 0,
): number {
  return cardImagePlan(grid, context, phoneLayout, maxColumns, filterColumnPx).maxCssWidth;
}

export interface ProductCardImageLoading {
  loading: "eager" | "lazy";
  fetchpriority: "high" | "auto";
  decoding: "sync" | "async";
}

/** Cards in a first row on a common laptop (1024px), loaded eagerly. */
export function productGridFirstRow(grid: ThemeGrid, maxColumns = Infinity): number {
  return productGridColumnCount(grid, productGridWidth(1024, "grid"), maxColumns);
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
