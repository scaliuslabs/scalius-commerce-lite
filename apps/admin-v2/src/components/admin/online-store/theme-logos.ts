/** Which versions of the logo the brand settings offer, and what they say of each. */
import { storefrontLogoOnHeader, storefrontThemeColorsAreDark, type StorefrontLogoDrawing, type StorefrontThemeDocument } from "@scalius/shared/storefront-theme";
import { themeColorSets } from "./theme-settings";

/** The header logo can stand on a dark surface (dark pages, dark colours or a dark header) and has no logo of its own for it. */
export function lightLogoOffered(theme: StorefrontThemeDocument): boolean {
  const { brand, tokens } = theme;
  return brand.logo !== null && brand.darkLogo === null
    && (themeColorSets(theme).includes("darkColors") || tokens.headerTone !== "light" || storefrontThemeColorsAreDark(tokens.colors));
}

/** The header logo has no version for a dark surface it can stand on: it may not show there. Read (`drawing`), a logo that shows on the header is missing on dark pages alone. */
export function darkLogoMissing(theme: StorefrontThemeDocument, drawing: StorefrontLogoDrawing | null = null): boolean {
  if (drawing && !themeColorSets(theme).includes("darkColors") && storefrontLogoOnHeader(theme, drawing) === "own") return false;
  return lightLogoOffered(theme) && !theme.brand.lightLogo && !storefrontThemeColorsAreDark(theme.tokens.colors);
}

/**
 * The logo for dark pages is offered while the store can show dark pages,
 * and stays (to be removed) while one is set; a light-only store never sees it.
 */
export function darkLogoOffered(theme: StorefrontThemeDocument): boolean {
  return themeColorSets(theme).includes("darkColors") || theme.brand.darkLogo !== null;
}

/** A logo for dark pages is set, but the store shows no dark pages: it never shows. */
function darkLogoUnused(theme: StorefrontThemeDocument): boolean {
  return theme.brand.darkLogo !== null && !themeColorSets(theme).includes("darkColors");
}

/**
 * What the logo for dark pages says under it: that it never shows (no dark
 * pages), that it is not needed (the light colours are dark themselves, so
 * the header logo already sits on a dark page, as `sameDarkPages` says of the
 * dark colours), or what it is for.
 */
export function darkLogoHelp(theme: StorefrontThemeDocument): "darkLogoUnused" | "darkLogoNotNeeded" | "darkLogoHelp" {
  if (darkLogoUnused(theme)) return "darkLogoUnused";
  return storefrontThemeColorsAreDark(theme.tokens.colors) ? "darkLogoNotNeeded" : "darkLogoHelp";
}
