/**
 * What a theme changes on a page by custom properties, body attributes and
 * its grid's columns alone. The storefront writes them into every page
 * (lib/theme-paint.ts); the theme editor sets them in its canvas in the same
 * frame as the change.
 */
import { buildStorefrontThemeTokens, type StorefrontThemeDocument } from "./document";
import { productGridCss, storefrontThemeGrid } from "./product-grid";

type Painted = Pick<StorefrontThemeDocument, "tokens">;
type PaintedCard = Painted & Pick<StorefrontThemeDocument, "blocks">;

/** The custom properties of the light colours and everything else the theme chooses, without their `--`. */
export function storefrontPaintVars(theme: Painted): Record<string, string> {
  return buildStorefrontThemeTokens(theme);
}

/** The rules that say how many goods stand across (a container's width decides, so no property alone can). */
export function storefrontPaintGridCss(theme: PaintedCard): string {
  return productGridCss(storefrontThemeGrid(theme.tokens, theme.blocks.card.settings.shape));
}

/** The body's theme attributes, which the storefront's CSS selects on. */
export function storefrontPaintAttributes({ tokens, blocks }: PaintedCard): Record<string, string> {
  return {
    "data-theme-typography": tokens.typography,
    "data-theme-radius": tokens.radius,
    "data-theme-gap": tokens.gap,
    "data-theme-card": blocks.card.settings.shape,
    "data-theme-titles": tokens.titleSide,
    "data-theme-photo": `${tokens.photoFit} ${tokens.photoGround}`,
    "data-theme-button": `${tokens.buttonEffect} ${tokens.secondButton}`,
  };
}
