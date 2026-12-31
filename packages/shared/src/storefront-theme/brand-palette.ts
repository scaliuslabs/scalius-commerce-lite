// A whole colour set from one brand colour: what a merchant who knows one
// colour, their logo's, needs to end up somewhere good. Every result passes
// the readable-text pairs and the helper-text rules (tested over the whole
// colour cube), whatever the colour: dark, pale, neon, grey or red.
import {
  STOREFRONT_THEME_COLOR_KEYS,
  STOREFRONT_THEME_MAX_MUTED_CHROMA,
  STOREFRONT_THEME_MIN_CONTRAST,
  STOREFRONT_THEME_MIN_MUTED_ERROR_DISTANCE,
  storefrontThemeChroma,
  storefrontThemeColorDistance,
  storefrontThemeContrast,
  storefrontThemeLuminance,
  storefrontThemeMix,
  storefrontThemeReadableOn,
  type StorefrontThemeColors,
} from "./contrast";
import { storefrontThemeFieldBorder } from "./tokens";

/** A brand colour that must move further than this to read as a button and a link is no longer that brand's colour. */
const MAX_BUTTON_SHIFT = 26;
/** Reds for errors and sale prices, tried in turn: the first that stands clear of a red brand. */
const ERROR_COLORS = ["#b42318", "#9a3412", "#86198f", "#7a1212"] as const;
/** An error colour this near the action colour reads as a button. */
const MIN_ERROR_ACTION_DISTANCE = 30;

const reads = (text: string, surface: string) => storefrontThemeContrast(text, surface) >= STOREFRONT_THEME_MIN_CONTRAST;

/** `color` paled toward white until it is a quiet surface: at least this luminance. */
function paled(color: string, luminance: number): string {
  for (let step = 0; step <= 40; step += 1) {
    const candidate = storefrontThemeMix(color, "#ffffff", step / 40);
    if (storefrontThemeLuminance(candidate) >= luminance) return candidate;
  }
  return "#ffffff";
}

/** Black or white tinted by `hint`, whichever reads on `surface`. */
function inkOn(surface: string, hint: string): string {
  const base = storefrontThemeContrast("#000000", surface) >= storefrontThemeContrast("#ffffff", surface) ? "#000000" : "#ffffff";
  return storefrontThemeReadableOn(storefrontThemeMix(base, hint, 0.14), [surface], base, STOREFRONT_THEME_MIN_CONTRAST + 1.5);
}

/** Whether a colour can be a store's buttons and links as it is, or a shade deeper: a pale one is a highlight. */
export function storefrontColorIsAction(color: string, surfaces: readonly string[] = ["#ffffff"], ink = "#111111"): boolean {
  return storefrontThemeColorDistance(color, storefrontThemeReadableOn(color, surfaces, ink)) <= MAX_BUTTON_SHIFT;
}

/** The one brand colour a colour set was made from (`storefrontBrandPalette`), or null: another palette, or edited since. */
export function storefrontBrandOf(colors: StorefrontThemeColors): string | null {
  return [colors.primary, colors.accent].find((brand) => {
    const made = storefrontBrandPalette(brand);
    return STOREFRONT_THEME_COLOR_KEYS.every((key) => made[key] === colors[key]);
  }) ?? null;
}

/**
 * The colours of a store whose brand is `brand` (#rrggbb), on a white page:
 * - The brand is the buttons and links, a shade deeper where it would not
 *   read as a link. A colour too pale for that (yellow, mint, pink, neon)
 *   stays true as the highlight and fills nothing a buyer must read as a
 *   link: the buttons are ink, as on the loud shops that sell in yellow.
 * - Text, panels and lines carry a breath of the brand's hue, never more:
 *   the products are the colour on the page.
 * - The error red keeps clear of a red brand.
 */
export function storefrontBrandPalette(brand: string): StorefrontThemeColors {
  const background = "#ffffff";
  // A black logo: the same black is the words and the buttons.
  const black = storefrontThemeContrast(brand, background) >= 14 && storefrontThemeChroma(brand) <= 6;
  const ink = black ? brand : storefrontThemeReadableOn(storefrontThemeMix("#17191c", brand, 0.08), [background], "#111111", 14);
  const tint = storefrontThemeMix("#f1f1f0", paled(brand, 0.75), 0.22);
  const muted = paled(tint, 0.88);
  const deepened = storefrontThemeReadableOn(brand, [background, muted], ink);
  const isButton = storefrontColorIsAction(brand, [background, muted], ink);
  const primary = isButton ? deepened : ink;
  // A pale brand is the highlight itself; a strong one, a tint of it under its own words.
  const accent = isButton ? paled(brand, 0.78) : brand;
  const accentInk = reads(primary, accent) ? primary : inkOn(accent, brand);
  let mutedForeground = storefrontThemeReadableOn(storefrontThemeMix(ink, background, 0.32), [background, muted], ink, 5);
  if (storefrontThemeChroma(mutedForeground) > STOREFRONT_THEME_MAX_MUTED_CHROMA) mutedForeground = "#5b5d60";
  const clear = (error: string) => reads(error, background) && reads(error, muted)
    && storefrontThemeColorDistance(mutedForeground, error) >= STOREFRONT_THEME_MIN_MUTED_ERROR_DISTANCE;
  const destructive = ERROR_COLORS.find((error) => clear(error) && storefrontThemeColorDistance(error, primary) >= MIN_ERROR_ACTION_DISTANCE) ?? ERROR_COLORS[0];
  const border = storefrontThemeMix(muted, ink, 0.08);
  const input = storefrontThemeFieldBorder({ input: storefrontThemeMix(muted, ink, 0.2), background, muted, foreground: ink });
  return {
    background, foreground: ink,
    primary, "primary-foreground": inkOn(primary, background),
    muted, "muted-foreground": mutedForeground,
    accent, "accent-foreground": accentInk,
    destructive,
    border, input,
  };
}
