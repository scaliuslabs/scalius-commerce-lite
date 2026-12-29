/**
 * What a theme paints without changing the page's markup: the custom
 * properties of `:root` (tokens and the fluid grid), the data attributes
 * on `.site-root` that CSS selects on, the font faces of its type pairing,
 * and its colour scheme (`<html data-color-scheme>`, lib/color-scheme.ts).
 * The Layout writes them into every page; the theme editor's preview-only
 * paint route returns them for an unsaved document, so a colour, font or
 * density edit shows without a reload. CSS comes only from shared
 * constants and schema-validated hex colours.
 */
import type { ResolvedStorefrontTheme, StorefrontColorScheme, StorefrontThemeDocument } from "@scalius/shared/storefront-theme";
import {
  STOREFRONT_PHOTO_FRAME_CSS,
  buildStorefrontColorCss,
  storefrontPaintAttributes,
  storefrontPaintVars,
  storefrontThemeColorsAreDark,
  storefrontThemeShowsDarkColors,
} from "@scalius/shared/storefront-theme";
import { sectionFrameCss } from "@/lib/section-frame";
import { themeFontAssets, type ThemeFontAssets } from "@/lib/theme-fonts";

/** A theme that shows its dark colours: its scheme and whether buyers may switch. */
export interface ThemeColorScheme {
  scheme: StorefrontColorScheme;
  toggle: boolean;
}

export interface ThemePaint {
  /**
   * `:root, .site-root { --name: value; ... }`, then the dark colours under
   * `[data-color-scheme=dark]` (and, for the device scheme without
   * JavaScript, under `prefers-color-scheme: dark`).
   */
  css: string;
  /** The body's theme attributes (density, type, radius...). */
  attributes: Record<string, string>;
  fonts: ThemeFontAssets;
  /** Null for a light-only theme: no attribute, no script, no dark CSS. */
  colorScheme: ThemeColorScheme | null;
}

const declarations = (entries: Record<string, string>) => Object.entries(entries).map(([key, value]) => `--${key}: ${value}`).join("; ");

/** The dark colours' block: the page and every `.site-root` under the scheme's selector. */
function darkBlock(root: string, colors: Record<string, string>, dark: boolean): string {
  return `${root}, ${root} .site-root { color-scheme: ${dark ? "dark" : "light"}; ${declarations(colors)}; }`;
}

/** `canvas`: the theme editor's frame, which also holds every section style, so one the merchant picks shows at once. */
export function themePaint(theme: StorefrontThemeDocument, resolved: ResolvedStorefrontTheme, canvas = false): ThemePaint {
  const { layout } = resolved;
  const { tokens } = theme;
  // The colours' tokens exactly as before colour schemes (the ink surface is the
  // text colour, the CSS default); colours that are dark themselves only ask
  // for the browser's dark controls.
  const light = declarations(storefrontPaintVars(theme, layout));
  let css = `:root, .site-root { ${storefrontThemeColorsAreDark(tokens.colors) ? "color-scheme: dark; " : ""}${light}; }`;
  const darkColors = storefrontThemeShowsDarkColors(tokens) ? tokens.darkColors : null;
  if (darkColors) {
    const colors = buildStorefrontColorCss(darkColors, tokens.headerTone);
    const dark = storefrontThemeColorsAreDark(darkColors);
    // On screens only: a printed page keeps the light colours.
    css += ` @media screen { ${darkBlock(":root[data-color-scheme=dark]", colors, dark)} }`;
    // The head script resolves `system` to light or dark; this covers a page without JavaScript.
    if (tokens.colorScheme === "system") css += ` @media screen and (prefers-color-scheme: dark) { ${darkBlock(":root[data-color-scheme=system]", colors, dark)} }`;
  }
  if (canvas) css += ` ${sectionFrameCss(tokens)}`;
  // An unsaved document's automatic photo frame is the one the framed page's own photos chose (Layout names it).
  if (canvas && tokens.imageRatio === "auto") {
    css += Object.entries(STOREFRONT_PHOTO_FRAME_CSS).map(([frame, ratio]) => ` .site-root[data-photo-frame=${frame}] { --theme-image-ratio: ${ratio}; }`).join("");
  }
  return {
    css,
    attributes: storefrontPaintAttributes(theme, layout),
    fonts: themeFontAssets(tokens.typography),
    colorScheme: darkColors ? { scheme: tokens.colorScheme, toggle: tokens.colorSchemeToggle } : null,
  };
}
