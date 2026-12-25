// The style every section shares, whoever draws it (core, an app section, an
// app skin): its colours, a picture behind it, its width, the space above and
// below it, and the screens it shows on. One schema is the whole definition:
// it validates, draws the editor's fields and types the storefront's frame
// (homepage/SectionFrame.astro). A section without one costs nothing.
import { z } from "zod";
import {
  STOREFRONT_THEME_MAX_MUTED_CHROMA,
  STOREFRONT_THEME_MIN_CONTRAST,
  STOREFRONT_THEME_MIN_FIELD_BORDER_CONTRAST,
  storefrontHeaderToneColors,
  storefrontThemeChroma,
  storefrontThemeContrast,
  storefrontThemeMix,
  storefrontThemeReadableOn,
  type StorefrontThemeColors,
} from "./contrast";
import { STOREFRONT_ELEVATION, buildStorefrontColorCss, storefrontThemeColorsAreDark, type StorefrontThemeTokens } from "./tokens";

/** Colours a section can take, each made from the theme's own: a soft panel, the accent, the button colour, or dark. */
export const STOREFRONT_SECTION_SCHEMES = ["soft", "accent", "brand", "dark"] as const;
export type StorefrontSectionScheme = (typeof STOREFRONT_SECTION_SCHEMES)[number];
/** Space above or below a section, as a share of the theme's own space between sections (its density). */
const SPACE = { none: 0, small: 0.25, medium: 0.5, large: 1, extra: 1.5 } as const;
const WIDTH = { narrow: "48rem", wide: "160rem" } as const;

export const storefrontSectionStyleSchema = z.object({
  /** Unset: the page's colours. */
  scheme: z.enum(STOREFRONT_SECTION_SCHEMES).optional(),
  /** A picture behind the section (a media id), under a shade that keeps every word readable. */
  image: z.string().trim().min(1).max(64).optional(),
  /** Its phone version; unset: the same picture. */
  phoneImage: z.string().trim().min(1).max(64).optional(),
  /** Unset: the theme's page width. */
  width: z.enum(["narrow", "wide"]).optional(),
  /** Unset: the section's own space (a coloured section's is `large`). */
  spaceAbove: z.enum(["none", "small", "medium", "large", "extra"]).optional(),
  spaceBelow: z.enum(["none", "small", "medium", "large", "extra"]).optional(),
  /** Unset: every screen. Phones are narrower than 768px. */
  hideOn: z.enum(["phone", "computer"]).optional(),
}).strict();
export type StorefrontSectionStyle = z.infer<typeof storefrontSectionStyleSchema>;

/** The colours a section takes: its own choice, and dark ones under a picture (white words on a dark shade). */
export function storefrontSectionStyleScheme(style: StorefrontSectionStyle): StorefrontSectionScheme | null {
  return style.scheme ?? (style.image ? "dark" : null);
}

/**
 * The frame's own CSS: the page width and spacing properties sections read.
 * A side whose space is set is the frame's (`--section-above: 0px` takes the
 * section's own away), so it holds for an app's section too.
 */
export function storefrontSectionFrameCss(style: StorefrontSectionStyle): string {
  const filled = storefrontSectionStyleScheme(style) !== null;
  const css: string[] = style.width ? [`--theme-container-width:${WIDTH[style.width]}`] : [];
  for (const [side, property, space] of [["above", "start", style.spaceAbove], ["below", "end", style.spaceBelow]] as const) {
    const step = space ?? (filled ? "large" : null);
    if (step) css.push(`--section-${side}:0px;padding-block-${property}:calc(var(--theme-section-gap)*${SPACE[step]})`);
  }
  return css.join(";");
}

/**
 * A section scheme's whole colour set, made from one colour set of the theme.
 * Every text role reads (4.5:1) on every surface of the set, so whatever a
 * section draws stays readable and no choice can break it: the ink reads on
 * the surface, each step off the surface is kept only while the ink reads on
 * it, and every other text colour moves toward the ink until it reads.
 */
export function storefrontSectionSchemeColors(colors: StorefrontThemeColors, scheme: StorefrontSectionScheme): StorefrontThemeColors {
  const mix = storefrontThemeMix;
  const dark = storefrontHeaderToneColors("dark", colors);
  const [surface, wanted] = scheme === "soft" ? [colors.muted, colors.foreground]
    : scheme === "accent" ? [colors.accent, colors["accent-foreground"]]
      : scheme === "brand" ? [colors.primary, colors["primary-foreground"]]
        : [colors[dark.background], colors[dark.foreground]];
  const extreme = storefrontThemeContrast(surface, "#000000") > storefrontThemeContrast(surface, "#ffffff") ? "#000000" : "#ffffff";
  const ink = storefrontThemeReadableOn(wanted, [surface], extreme);
  const reads = (candidate: string) => storefrontThemeContrast(ink, candidate) >= STOREFRONT_THEME_MIN_CONTRAST;
  const step = (weight: number) => {
    const candidate = mix(surface, ink, weight);
    return reads(candidate) ? candidate : surface;
  };
  // Cards on a tinted panel stay the page's; on a strong colour they are a step off it.
  const card = (scheme === "soft" || scheme === "accent") && reads(colors.card) ? colors.card : step(0.06);
  const muted = step(0.1);
  const accent = step(0.14);
  const surfaces = [surface, card, muted, accent];
  const text = (color: string) => storefrontThemeReadableOn(color, surfaces, ink);
  const helper = text(mix(ink, surface, 0.3));
  // Charcoal buttons on a dark band turn into the ink; a coloured one keeps its colour, lifted until it reads.
  const primary = text(colors.primary) === colors.primary || (scheme !== "brand" && storefrontThemeChroma(colors.primary) > STOREFRONT_THEME_MAX_MUTED_CHROMA)
    ? text(colors.primary) : ink;
  const destructive = text(colors.destructive);
  // A colour that reads on the surface reads under words of the surface's colour.
  const on = (color: string, own: string) => (storefrontThemeContrast(own, color) >= STOREFRONT_THEME_MIN_CONTRAST ? own : surface);
  return {
    background: surface, foreground: ink, card, "card-foreground": ink, popover: card, "popover-foreground": ink,
    primary, "primary-foreground": on(primary, colors["primary-foreground"]),
    secondary: muted, "secondary-foreground": ink,
    muted, "muted-foreground": helper,
    accent, "accent-foreground": ink,
    destructive, "destructive-foreground": on(destructive, colors["destructive-foreground"]),
    border: mix(surface, ink, 0.18),
    input: storefrontThemeReadableOn(mix(surface, ink, 0.24), [surface, card], ink, STOREFRONT_THEME_MIN_FIELD_BORDER_CONTRAST),
  };
}

/** How opaque a shade of `surface` must be for `ink` to read (4.5:1) over any photo, from black to white, in percent. */
export function storefrontShadeOver(surface: string, ink: string): number {
  for (let percent = 40; percent < 100; percent += 5) {
    if (["#000000", "#ffffff"].every((pixel) => storefrontThemeContrast(ink, storefrontThemeMix(pixel, surface, percent / 100)) >= STOREFRONT_THEME_MIN_CONTRAST)) return percent;
  }
  return 100;
}

/** Custom properties of one scheme on one colour set (what the theme sets on `:root`, without the header's). */
export function buildStorefrontSectionSchemeCss(tokens: Pick<StorefrontThemeTokens, "headerTone" | "surface">, colors: StorefrontThemeColors, scheme: StorefrontSectionScheme): Record<string, string> {
  const own = storefrontSectionSchemeColors(colors, scheme);
  const css = Object.entries(buildStorefrontColorCss(own, tokens.headerTone)).filter(([key]) => !/^theme-(header|ink)/.test(key));
  return {
    ...Object.fromEntries(css),
    "theme-surface-border": STOREFRONT_ELEVATION[tokens.surface].border,
    "theme-surface-shadow": STOREFRONT_ELEVATION[tokens.surface].shadow,
    "section-shade": `${storefrontShadeOver(own.background, own.foreground)}%`,
  };
}

/** Whether a scheme's surface is dark on a colour set: the browser's own controls in it follow. */
export function storefrontSectionSchemeIsDark(colors: StorefrontThemeColors, scheme: StorefrontSectionScheme): boolean {
  return storefrontThemeColorsAreDark(storefrontSectionSchemeColors(colors, scheme));
}
