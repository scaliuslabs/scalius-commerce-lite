import { STOREFRONT_PHOTO_FRAMES, type StorefrontPhotoFrame } from "./photo-frame";
import type { StorefrontDensitySpec } from "./tokens";

/**
 * The fluid product grid (theme-foundation.css `.product-grid`), modelled in
 * px so image `sizes`, eager-loading and tests use the same numbers as CSS, and
 * the theme editor can lay the grid out anew without asking the storefront.
 *
 * Columns are `repeat(auto-fill, minmax(min(var(--card-min), 100%), 1fr))`
 * inside a `.product-grid-frame` inline-size container. The density's
 * minimum card width steps phone -> tablet -> desktop with the container
 * width. Hard steps would drop a column at each step (a wider minimum fits
 * fewer cards), so between the steps the minimum and the gap grow linearly
 * with the container (`cqi`): it equals the phone value up to 36rem, the
 * tablet value at 48rem and the desktop value from 60rem. Any minimum of the
 * form `a + b * width` with a >= 0 and b < 1 keeps the column count
 * monotonic with width (tested from 320px to 2560px).
 */
export const PX_PER_REM = 16;

/**
 * Portrait photos make tall cards: their grid keeps wider minimum cards from
 * the tablet step, so a dense density never packs six portrait cards across
 * a laptop (mix rule 7). Phones keep the density's two columns.
 */
const PORTRAIT_CARD_MIN = { tablet: "12rem", desktop: "15rem" } as const;

/** The grid a store's cards use: the density's, widened for portrait photos. */
export function productGridSpec<Grid extends StorefrontDensitySpec>(grid: Grid, imageRatio: StorefrontPhotoFrame): Grid {
  if (STOREFRONT_PHOTO_FRAMES[imageRatio] >= 1) return grid;
  const wider = (value: string, min: string) => (remToPx(value) >= remToPx(min) ? value : min);
  return {
    ...grid,
    cardMin: {
      phone: grid.cardMin.phone,
      tablet: wider(grid.cardMin.tablet, PORTRAIT_CARD_MIN.tablet),
      desktop: wider(grid.cardMin.desktop, PORTRAIT_CARD_MIN.desktop),
    },
  };
}

/** Container widths (rem) where the grid's minimum card width steps. */
export const PRODUCT_GRID_STEPS_REM = { tablet: 36, tabletFull: 48, desktop: 60 } as const;

function remToPx(value: string): number {
  const match = /^(\d+(?:\.\d+)?)rem$/.exec(value);
  if (!match) throw new Error(`Expected a rem length, got ${value}`);
  return Number(match[1]) * PX_PER_REM;
}

interface Line {
  /** px at container width 0. */
  intercept: number;
  /** px per px of container width. */
  slope: number;
}

function lineThrough(x1: number, y1: number, x2: number, y2: number): Line {
  const slope = (y2 - y1) / (x2 - x1);
  return { intercept: y1 - slope * x1, slope };
}

function gridLines(grid: StorefrontDensitySpec) {
  const steps = {
    tablet: PRODUCT_GRID_STEPS_REM.tablet * PX_PER_REM,
    tabletFull: PRODUCT_GRID_STEPS_REM.tabletFull * PX_PER_REM,
    desktop: PRODUCT_GRID_STEPS_REM.desktop * PX_PER_REM,
  };
  const card = {
    phone: remToPx(grid.cardMin.phone),
    tablet: remToPx(grid.cardMin.tablet),
    desktop: remToPx(grid.cardMin.desktop),
  };
  const gap = { phone: remToPx(grid.gap.phone), desktop: remToPx(grid.gap.desktop) };
  const cardLow = lineThrough(steps.tablet, card.phone, steps.tabletFull, card.tablet);
  const cardHigh = lineThrough(steps.tabletFull, card.tablet, steps.desktop, card.desktop);
  return {
    card,
    gap,
    cardLow,
    cardHigh,
    // Concave (slope falls): the lower line wins; convex: the higher one.
    concave: cardLow.slope >= cardHigh.slope,
    gapLine: lineThrough(steps.tablet, gap.phone, steps.desktop, gap.desktop),
  };
}

const at = (line: Line, width: number) => line.intercept + line.slope * width;
const clamp = (min: number, value: number, max: number) => Math.min(Math.max(value, min), max);

/** The minimum card width (px) in a grid container `width` px wide. */
export function productGridCardMin(grid: StorefrontDensitySpec, width: number): number {
  const lines = gridLines(grid);
  const between = lines.concave
    ? Math.min(at(lines.cardLow, width), at(lines.cardHigh, width))
    : Math.max(at(lines.cardLow, width), at(lines.cardHigh, width));
  return clamp(lines.card.phone, between, lines.card.desktop);
}

/** The grid gap (px) in a grid container `width` px wide. */
export function productGridGap(grid: StorefrontDensitySpec, width: number): number {
  const lines = gridLines(grid);
  return clamp(lines.gap.phone, at(lines.gapLine, width), lines.gap.desktop);
}

const rem = (px: number) => `${Number((px / PX_PER_REM).toFixed(4))}rem`;
const cqi = (slope: number) => `${Number((slope * 100).toFixed(4))}cqi`;
const linear = (line: Line) => `${rem(line.intercept)} + ${cqi(line.slope)}`;

/**
 * The CSS for the fluid minimum card width and gap between the steps
 * (`--grid-card-min-fluid` and `--grid-gap-fluid`, paint.ts).
 * Built only from the density constants.
 */
export function productGridFluidCss(grid: StorefrontDensitySpec): { cardMin: string; gap: string } {
  const lines = gridLines(grid);
  const pick = lines.concave ? "min" : "max";
  return {
    cardMin: `clamp(${grid.cardMin.phone}, ${pick}(${linear(lines.cardLow)}, ${linear(lines.cardHigh)}), ${grid.cardMin.desktop})`,
    gap: `clamp(${grid.gap.phone}, ${linear(lines.gapLine)}, ${grid.gap.desktop})`,
  };
}
