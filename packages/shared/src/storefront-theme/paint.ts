/**
 * What a theme changes on a page by custom properties and body attributes
 * alone. The storefront writes them into every page (lib/theme-paint.ts); the
 * theme editor sets them in its canvas in the same frame as the change.
 */
import { buildStorefrontThemeTokens, type StorefrontThemeDocument } from "./document";
import { productGridFluidCss, productGridSpec } from "./product-grid";
import type { ResolvedStorefrontThemeLayout } from "./resolve";

type PaintedLayout = Pick<ResolvedStorefrontThemeLayout, "density" | "grid" | "productCard">;

/** The custom properties of the light colours, sizes and the product grid, without their `--`. */
export function storefrontPaintVars(theme: Pick<StorefrontThemeDocument, "tokens">, layout: PaintedLayout): Record<string, string> {
  const grid = productGridSpec(layout.grid, layout.productCard.imageRatio);
  const fluid = productGridFluidCss(grid);
  return {
    ...buildStorefrontThemeTokens(theme),
    "theme-card-min-tablet": grid.cardMin.tablet,
    "theme-card-min-desktop": grid.cardMin.desktop,
    "grid-card-min-fluid": fluid.cardMin,
    "grid-gap-fluid": fluid.gap,
  };
}

/** The body's theme attributes, which the storefront's CSS selects on. */
export function storefrontPaintAttributes({ tokens }: Pick<StorefrontThemeDocument, "tokens">, layout: PaintedLayout): Record<string, string> {
  return {
    "data-theme-density": layout.density,
    "data-theme-typography": tokens.typography,
    "data-theme-type-scale": tokens.typeScale,
    "data-theme-heading-case": tokens.headingCase,
    "data-theme-image-fit": tokens.imageFit,
    "data-theme-radius": tokens.radius,
  };
}
