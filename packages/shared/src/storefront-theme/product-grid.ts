// How many goods stand across, from the theme's grid (tokens.ts
// `STOREFRONT_GRIDS`): the CSS the storefront writes and the theme editor's
// canvas sets anew, and the numbers image `sizes` are made from
// (apps/storefront/src/lib/product-card-layout.ts), so none of them can say
// another number of columns than the page draws.
//
// It follows the width of the grid's own container (`.product-grid-frame`),
// so a grid beside the filters has fewer.
import { STOREFRONT_BESIDE_ACROSS, type StorefrontCardShape } from "./blocks";
import { storefrontGridAcross, type StorefrontGridChoices, type StorefrontThemeTokens } from "./tokens";

/** What a theme chose for how goods stand. */
export type ProductGridLayout = StorefrontGridChoices;

/** A list with fewer goods than fit across stands that many across; from this many on it never does. */
export const FEW_PRODUCTS_MAX = 7;

/** Columns in a grid container `width` px wide; `count` is how many goods the list holds. */
export function productGridAcross(layout: ProductGridLayout, width: number, count = Infinity): number {
  const across = [...storefrontGridAcross(layout)].reverse().find(([from]) => width >= from)![1];
  return Math.min(across, Math.max(count, Math.min(2, across)));
}

/** The theme's grid as its card needs it: a photo beside its words wants width, so one stands across a phone and at most three a computer. */
export function storefrontThemeGrid({ across, acrossPhone, gap, room }: Pick<StorefrontThemeTokens, "across" | "acrossPhone" | "gap" | "room">, shape: StorefrontCardShape): ProductGridLayout {
  return shape === "beside" ? { across: Math.min(across, STOREFRONT_BESIDE_ACROSS) as 3, acrossPhone: 1, gap, room } : { across, acrossPhone, gap, room };
}

/**
 * The CSS of a theme's grid: how many stand across from each width on, a
 * short list as many across as it has goods, and (`data-whole-rows`) a last
 * row with a hole left out, unless it is the only one or the third of three
 * on a phone. Built only from constants.
 */
export function productGridCss(layout: ProductGridLayout): string {
  const steps = storefrontGridAcross(layout);
  const rem = (px: number) => `${px / 16}rem`;
  // A list drawn otherwise than the theme's grid (a buyer's switch, a category of facts) says so on itself.
  const css: string[] = ['.product-grid[data-stands="rows"]{--across:1;gap:0}'];
  const few = new Set<number>();
  steps.forEach(([from, across], at) => {
    const rules = [`.product-grid{--across:${across}}`];
    // Two stand beside each other everywhere; three and more once that many fit.
    for (let count = 2; count < Math.min(across, FEW_PRODUCTS_MAX); count += 1) {
      if (few.has(count)) continue;
      few.add(count);
      rules.push(`[data-few="${count}"]>.product-grid{--across:${count}}`);
    }
    css.push(from === 0 ? rules.join("") : `@container product-grid (min-width:${rem(from)}){${rules.join("")}}`);
    if (across < 2) return;
    const until = steps[at + 1]?.[0];
    const range = [...(from > 0 ? [`(min-width:${rem(from)})`] : []), ...(until ? [`(max-width:${rem(until - 0.16)})`] : [])].join(" and ");
    // The goods of a last row that starts a line and does not fill it; two across keep the third of three.
    const start = `[data-whole-rows]>.product-grid>:nth-child(${across}n+${across === 2 ? 5 : across + 1}):nth-last-child(-n+${across - 1})`;
    const rule = `${start}${across > 2 ? `,${start}~*` : ""}{display:none}`;
    css.push(range ? `@container product-grid ${range}{${rule}}` : rule);
  });
  return css.join("");
}
