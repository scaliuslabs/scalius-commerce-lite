// Tokens: the shared grammar. Every block reads them and none carries its own
// radius, font size or colour, so any mix of block variants stays coherent
// (any mix of variants must read as one store).
import { z } from "zod";
import {
  STOREFRONT_THEME_COLOR_KEYS,
  STOREFRONT_THEME_MAX_MUTED_CHROMA,
  STOREFRONT_THEME_MIN_CONTRAST,
  STOREFRONT_THEME_MIN_FIELD_BORDER_CONTRAST,
  STOREFRONT_THEME_MIN_MUTED_ERROR_DISTANCE,
  storefrontHeaderBands,
  storefrontHeaderToneColors,
  storefrontThemeChroma,
  storefrontThemeColorDistance,
  storefrontThemeContrast,
  storefrontThemeLuminance,
  storefrontThemeHoverSurface,
  storefrontThemeMix,
  storefrontThemeReadableOn,
  type StorefrontThemeColorKey,
  type StorefrontThemeColors,
  type StorefrontThemeHeaderTone,
} from "./contrast";

/**
 * The rating colour: the amber every reference paints its stars and review
 * bars in. Decorative (a rating always carries its number in text), so it is
 * one constant token rather than a merchant colour.
 */
export const STOREFRONT_RATING_COLOR = "#f59e0b";

/**
 * Curated type pairings: heading and body families, weights, tracking and
 * leading chosen together (a free font picker makes weak pairs). Families
 * are Google Fonts, self-hosted by the storefront; see STOREFRONT_FONTS.
 */
export const STOREFRONT_TYPE_PAIRINGS = [
  "retail",
  "market",
  "editorial",
  "fresh",
  "beauty",
  "heritage",
  "tech",
  "bilingual",
] as const;
/** Which titles a theme sets (STOREFRONT_TYPE_ROLES): `display` is the larger set. */
export const STOREFRONT_TYPE_SCALES = ["flat", "retail", "display"] as const;
export const STOREFRONT_HEADING_CASES = ["sentence", "uppercase"] as const;
/**
 * How much fits on screen. Grids are fluid (auto-fill columns with a minimum
 * card width that steps up with the grid's own container width); density
 * sets that minimum, the gaps, control height and the type/spacing scale.
 */
export const STOREFRONT_DENSITIES = ["dense", "compact", "comfortable", "airy"] as const;
export const STOREFRONT_THEME_RADII = ["square", "subtle", "rounded", "soft"] as const;
/** Button corners: square, the theme radius, or fully rounded (pill). */
export const STOREFRONT_THEME_BUTTON_SHAPES = ["square", "radius", "pill"] as const;
/** flat: no border or shadow; hairline: a 1px border; raised: a soft shadow (never both a border and a shadow). */
export const STOREFRONT_THEME_SURFACES = ["flat", "hairline", "raised"] as const;
export const STOREFRONT_IMAGE_RATIOS = ["square", "portrait", "landscape"] as const;
/** contain: catalogue photos on white; cover: lifestyle photos. */
export const STOREFRONT_IMAGE_FITS = ["contain", "cover"] as const;
export const STOREFRONT_HEADER_TONES = ["light", "dark", "brand"] as const;
/**
 * The colours buyers see on every page: `light` the colours (`colors`),
 * `dark` the dark colours (`darkColors`), `system` whichever the buyer's
 * device asks for. The page's HTML is the same for every buyer: the choice
 * is made in the browser before the first paint.
 */
export const STOREFRONT_COLOR_SCHEMES = ["light", "dark", "system"] as const;
/** Content width cap in px (`full` caps at 2560px for image sizing). */
export const STOREFRONT_CONTAINERS = ["1200", "1290", "1360", "1440", "full"] as const;

export type StorefrontTypePairing = (typeof STOREFRONT_TYPE_PAIRINGS)[number];
export type StorefrontTypeScale = (typeof STOREFRONT_TYPE_SCALES)[number];
export type StorefrontHeadingCase = (typeof STOREFRONT_HEADING_CASES)[number];
export type StorefrontDensity = (typeof STOREFRONT_DENSITIES)[number];
export type StorefrontThemeRadius = (typeof STOREFRONT_THEME_RADII)[number];
export type StorefrontThemeButtonShape = (typeof STOREFRONT_THEME_BUTTON_SHAPES)[number];
export type StorefrontThemeSurface = (typeof STOREFRONT_THEME_SURFACES)[number];
export type StorefrontImageRatio = (typeof STOREFRONT_IMAGE_RATIOS)[number];
export type StorefrontImageFit = (typeof STOREFRONT_IMAGE_FITS)[number];
export type StorefrontHeaderTone = (typeof STOREFRONT_HEADER_TONES)[number];
export type StorefrontContainer = (typeof STOREFRONT_CONTAINERS)[number];
export type StorefrontColorScheme = (typeof STOREFRONT_COLOR_SCHEMES)[number];
/** The two colour sets of the tokens: the colours, and the dark colours. */
export type StorefrontThemeColorSet = "colors" | "darkColors";

// ─── Density ──────────────────────────────────────────────────────────────

/** Fluid product grid facts: see apps/storefront/src/lib/product-card-layout.ts. */
export interface StorefrontGridSpec {
  /** Minimum card width for a grid container narrower than 36rem, 36-60rem and wider. */
  cardMin: { phone: string; tablet: string; desktop: string };
  /** Grid gap at phone and desktop container widths. */
  gap: { phone: string; desktop: string };
}

export interface StorefrontDensitySpec extends StorefrontGridSpec {
  /** Button and input height; phones keep 44px touch targets whatever this is. */
  control: string;
  /** Space between homepage sections. */
  section: { phone: string; desktop: string };
}

// ─── Scales ("Scalius Base") ──────────────────────────────────────────────
// One system for every block: these scales are the only numbers components
// use (as Tailwind's own 4px steps and text sizes, or the CSS variables
// below). No component carries its own px radius, type size or colour.

/**
 * The type roles, in px at phone and computer width; the size grows between
 * the two. Every size on a page is one of these (styles/theme-foundation.css
 * makes a utility of each; design-system.test.ts refuses any other), so the
 * page's own title is always the largest thing on it, the banner apart.
 * `standard` or `display` (typeScale) picks the titles' sizes. The heading
 * face draws `banner`, `page`, `product` and `section` only: never under 20px.
 */
export const STOREFRONT_TYPE_ROLES = {
  standard: { banner: [32, 48], page: [24, 30], product: [22, 30], section: [20, 24] },
  display: { banner: [36, 60], page: [28, 40], product: [26, 36], section: [24, 32] },
} as const satisfies Record<string, Record<string, readonly [phone: number, desktop: number]>>;

/** The roles every type scale shares: a block's title and running text in the body face. On a Bangla page a note is 14. */
export const STOREFRONT_TEXT_ROLES = { price: [22, 24], block: 16, body: 16, small: 14, note: 12 } as const;

/** `min` at 400px of page width, `max` from 1024px, growing evenly between. */
function fluidSize([min, max]: readonly [number, number]): string {
  const slope = (max - min) / (1024 - 400);
  const round = (value: number) => Math.round(value * 1000) / 1000;
  return `clamp(${min / 16}rem, ${round((min - slope * 400) / 16)}rem + ${round(slope * 100)}vw, ${max / 16}rem)`;
}

/** Page gutters in px: phone (below 640), tablet (640-1023) and computer. Header, sections, listing, product page and footer share them. */
export const STOREFRONT_GUTTERS = { phone: 16, tablet: 24, desktop: 32 } as const;

/** Inner padding of a card-like surface in px, phone and from 640 wide. */
export const STOREFRONT_SURFACE_PADDING = { phone: 12, desktop: 16 } as const;

/** Motion in ms, on one curve: a press (fast), colours and photos (base), sheets and drawers (slow). Reduced motion turns all off. */
export const STOREFRONT_MOTION_MS = { fast: 120, base: 200, slow: 280 } as const;
export const STOREFRONT_MOTION_EASE = "cubic-bezier(0.2, 0, 0, 1)";

/** The one shadow: only what floats over the page has it (a menu, a sheet, a sticky bar). */
export const STOREFRONT_FLOAT_SHADOW = "0 2px 6px rgb(0 0 0 / 0.06), 0 12px 32px -8px rgb(0 0 0 / 0.22)";

/**
 * `success` (in stock, paid, verified) and `warning`, for a light and a dark
 * page. Never a merchant colour: green says good in every store, whatever
 * its action colour. `buildStorefrontColorCss` holds both to readable text.
 */
export const STOREFRONT_STATUS_COLORS = {
  success: { light: "#15803d", dark: "#6cc48b" },
  warning: { light: "#8a5a00", dark: "#e6b450" },
} as const;

/**
 * Elevation, one rule for every card-like surface (product cards, facet
 * groups, buy-box panels, tiles): flat has no edge, hairline a 1px border,
 * raised a soft shadow. Never a border and a shadow together.
 */
export const STOREFRONT_ELEVATION = {
  flat: { border: "0 solid transparent", shadow: "none" },
  hairline: { border: "1px solid var(--border)", shadow: "none" },
  raised: {
    border: "0 solid transparent",
    shadow: "0 1px 2px color-mix(in oklab, var(--foreground) 6%, transparent), 0 8px 24px -12px color-mix(in oklab, var(--foreground) 18%, transparent)",
  },
} as const satisfies Record<StorefrontThemeSurface, { border: string; shadow: string }>;

/**
 * Density steps, on the spacing scale. Card minimums are grid minimums, not
 * card widths: an auto-fill grid stretches cards above the minimum, and two
 * cards must fit a 360px phone. Sections are 40px apart on phones and 64 on
 * computers (`airy` 96).
 */
export const STOREFRONT_DENSITY_SPECS = {
  dense: {
    cardMin: { phone: "9.25rem", tablet: "10.5rem", desktop: "11.75rem" },
    gap: { phone: "0.5rem", desktop: "0.75rem" },
    control: "2.25rem",
    section: { phone: "2.5rem", desktop: "4rem" },
  },
  compact: {
    cardMin: { phone: "9.25rem", tablet: "11rem", desktop: "12.5rem" },
    gap: { phone: "0.5rem", desktop: "1rem" },
    control: "2.5rem",
    section: { phone: "2.5rem", desktop: "4rem" },
  },
  comfortable: {
    cardMin: { phone: "9.75rem", tablet: "13rem", desktop: "15rem" },
    gap: { phone: "0.75rem", desktop: "1.5rem" },
    control: "2.75rem",
    section: { phone: "2.5rem", desktop: "4rem" },
  },
  airy: {
    cardMin: { phone: "9.75rem", tablet: "13rem", desktop: "16rem" },
    gap: { phone: "0.75rem", desktop: "1.5rem" },
    control: "3rem",
    section: { phone: "2.5rem", desktop: "6rem" },
  },
} as const satisfies Record<StorefrontDensity, StorefrontDensitySpec>;

/** One choice, three corners in px: a control, a card and what floats (a sheet, a menu, a dialog). */
export const STOREFRONT_CORNERS = {
  square: { control: 0, card: 0, sheet: 0 },
  subtle: { control: 6, card: 8, sheet: 12 },
  rounded: { control: 10, card: 14, sheet: 20 },
  soft: { control: 10, card: 14, sheet: 20 },
} as const satisfies Record<StorefrontThemeRadius, { control: number; card: number; sheet: number }>;
const CONTAINER_TOKENS = {
  "1200": "75rem",
  "1290": "80.625rem",
  "1360": "85rem",
  "1440": "90rem",
  full: "160rem",
} as const satisfies Record<StorefrontContainer, string>;
const IMAGE_RATIO_TOKENS = { square: "1 / 1", portrait: "4 / 5", landscape: "4 / 3" } as const satisfies Record<StorefrontImageRatio, string>;
// ─── Fonts ────────────────────────────────────────────────────────────────

/**
 * Self-hosted font families. `fallback` is metric-matched where the family
 * ships a `* Fallback` face (size-adjust/ascent overrides, so swapping in
 * the web font never shifts layout) and otherwise a curated system stack.
 * `bangla` names the Bengali family that follows it in the stack: Latin
 * faces carry a Latin unicode-range, so Bangla text falls through to it.
 */
export const STOREFRONT_FONTS = {
  inter: { family: "Inter", fallback: '"Inter Fallback", ui-sans-serif, system-ui, -apple-system, "Segoe UI", Roboto, sans-serif' },
  "instrument-serif": { family: "Instrument Serif", fallback: '"Instrument Serif Fallback", "Iowan Old Style", "Palatino Linotype", Palatino, Georgia, serif' },
  "dm-serif-display": { family: "DM Serif Display", fallback: '"DM Serif Display Fallback", Georgia, "Times New Roman", serif' },
  "dm-sans": { family: "DM Sans", fallback: '"DM Sans Fallback", ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif' },
  "nunito-sans": { family: "Nunito Sans", fallback: '"Nunito Sans Fallback", "Avenir Next", Avenir, ui-sans-serif, system-ui, sans-serif' },
  "cormorant-garamond": { family: "Cormorant Garamond", fallback: '"Cormorant Garamond Fallback", Garamond, "Iowan Old Style", Georgia, serif' },
  // These two hold Bangla as well, drawn with their Latin.
  "tiro-bangla": { family: "Tiro Bangla", fallback: '"Tiro Bangla Fallback", Georgia, "Times New Roman", serif' },
  "hind-siliguri": { family: "Hind Siliguri", fallback: '"Hind Siliguri Fallback", ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif' },
} as const;
export type StorefrontFontKey = keyof typeof STOREFRONT_FONTS;

export const STOREFRONT_BANGLA_FONTS = {
  sans: { family: "Noto Sans Bengali", fallback: '"Noto Sans Bengali UI", Vrinda, sans-serif' },
  // Hind Siliguri: compact, sturdy Bangla for dense marketplace/grocery UI.
  hind: { family: "Hind Siliguri", fallback: '"Noto Sans Bengali", "Noto Sans Bengali UI", Vrinda, sans-serif' },
  serif: { family: "Noto Serif Bengali", fallback: '"Noto Sans Bengali", Vrinda, serif' },
} as const;

/**
 * What each pairing sets. Tracking is in em; leading is unitless.
 */
export const STOREFRONT_TYPE_PAIRING_SPECS = {
  // Shopify Horizon/Dawn, Allbirds: one confident grotesque, tight headings.
  retail: { heading: "inter", body: "inter", bangla: "sans", headingWeight: 650, headingTracking: "-0.02em", headingLeading: "1.15", bodyLeading: "1.6", labelTracking: "0.06em" },
  // Amazon/Daraz/Target: compact, bold, scannable.
  market: { heading: "inter", body: "inter", bangla: "hind", headingWeight: 700, headingTracking: "-0.01em", headingLeading: "1.2", bodyLeading: "1.5", labelTracking: "0.04em" },
  // COS/Aesop/Ssense: a quiet editorial serif over a neutral grotesque.
  editorial: { heading: "instrument-serif", body: "inter", bangla: "serif", headingWeight: 400, headingTracking: "-0.01em", headingLeading: "1.08", bodyLeading: "1.65", labelTracking: "0.14em" },
  // Instacart/Ocado/Chaldal: friendly, rounded, very legible at small sizes.
  fresh: { heading: "nunito-sans", body: "nunito-sans", bangla: "hind", headingWeight: 800, headingTracking: "-0.015em", headingLeading: "1.15", bodyLeading: "1.55", labelTracking: "0.05em" },
  // Glossier/Sephora: soft display serif with a clean geometric sans.
  beauty: { heading: "dm-serif-display", body: "dm-sans", bangla: "sans", headingWeight: 400, headingTracking: "-0.005em", headingLeading: "1.1", bodyLeading: "1.6", labelTracking: "0.1em" },
  // Aarong/Fabindia/Anthropologie: crafted Garamond with Bengali serif.
  heritage: { heading: "cormorant-garamond", body: "inter", bangla: "serif", headingWeight: 600, headingTracking: "0em", headingLeading: "1.1", bodyLeading: "1.7", labelTracking: "0.12em" },
  // Apple/Nothing/Linear: precise grotesque, tight tracking on dark.
  tech: { heading: "inter", body: "inter", bangla: "sans", headingWeight: 600, headingTracking: "-0.03em", headingLeading: "1.1", bodyLeading: "1.6", labelTracking: "0.08em" },
  // Bangla and English from one hand each: a book face for headings, a plain sans for text and prices.
  bilingual: { heading: "tiro-bangla", body: "hind-siliguri", bangla: "hind", headingWeight: 400, headingTracking: "0em", headingLeading: "1.12", bodyLeading: "1.6", labelTracking: "0em" },
} as const satisfies Record<StorefrontTypePairing, {
  heading: StorefrontFontKey;
  body: StorefrontFontKey;
  bangla: keyof typeof STOREFRONT_BANGLA_FONTS;
  headingWeight: number;
  headingTracking: string;
  headingLeading: string;
  bodyLeading: string;
  labelTracking: string;
}>;

/** The font families a pairing renders (for self-hosted @font-face). */
export function storefrontPairingFonts(pairing: StorefrontTypePairing): {
  fonts: StorefrontFontKey[];
  bangla: keyof typeof STOREFRONT_BANGLA_FONTS;
  heading: StorefrontFontKey;
} {
  const spec = STOREFRONT_TYPE_PAIRING_SPECS[pairing];
  return { fonts: [...new Set<StorefrontFontKey>([spec.heading, spec.body])], bangla: spec.bangla, heading: spec.heading };
}

/**
 * The storefront's local Bengali face (`apps/storefront/src/lib/theme-fonts.ts`):
 * the installed system Bengali font under one name, right after the Bengali
 * web family. Without it, Bangla text while that font loads falls to the
 * platform's font search on the first layout: about 35 ms on a laptop, 4x on
 * a phone.
 */
export const STOREFRONT_BENGALI_SYSTEM_FONT = "Bengali System";

/**
 * The Taka sign alone, right after the Bengali web family, whose range leaves
 * it out so that a price never downloads that family on an English page. A
 * family of its own: a face with another weight range inside the Bengali
 * family would take its place, not add to it.
 */
export const STOREFRONT_TAKA_FONT = "Taka Sign";

function fontStack(font: StorefrontFontKey, bangla: keyof typeof STOREFRONT_BANGLA_FONTS): string {
  const latin = STOREFRONT_FONTS[font];
  const bengali = STOREFRONT_BANGLA_FONTS[bangla];
  return `"${latin.family}", "${bengali.family}", "${STOREFRONT_TAKA_FONT}", "${STOREFRONT_BENGALI_SYSTEM_FONT}", ${latin.fallback}, ${bengali.fallback}`;
}

// ─── Palettes ─────────────────────────────────────────────────────────────

type Palette = Readonly<StorefrontThemeColors>;

/**
 * A palette from its colours. `input` (a field's border) is a tint the
 * palette names, taken toward the ink until it shows against the page and
 * the card (WCAG 1.4.11): the border is the only edge a text field has.
 */
function palette(colors: Omit<Palette, "popover" | "popover-foreground"> & Partial<Palette>): Palette {
  const input = storefrontThemeFieldBorder(colors);
  return {
    popover: colors.card,
    "popover-foreground": colors["card-foreground"],
    ...colors,
    input,
  } as Palette;
}

/**
 * A colour set's focus ring, made when its colours are read and never
 * stored: a field's border turns this colour when it has focus, so it shows
 * (3:1) against that border and on the page and the card. The action
 * colour, taken toward the ink until it does.
 */
export function storefrontThemeFocusRing(colors: Pick<StorefrontThemeColors, "primary" | "input" | "background" | "card" | "foreground">): string {
  return storefrontThemeReadableOn(colors.primary, [colors.input, colors.background, colors.card], colors.foreground, STOREFRONT_THEME_MIN_FIELD_BORDER_CONTRAST);
}

/**
 * A colour set's field border as the palettes give it: its `input` tint
 * taken toward the ink until it shows (3:1) against the page and the card.
 * A border that already shows comes back as it is.
 */
export function storefrontThemeFieldBorder(colors: Pick<StorefrontThemeColors, "input" | "background" | "card" | "foreground">): string {
  return fieldBorder(colors.input, [colors.background, colors.card], colors.foreground);
}

/**
 * Curated palettes: ink, a single restrained brand colour, neutrals tinted
 * toward the palette's hue (never raw grey on a warm page), surfaces, and
 * semantic tones. Templates choose one and never hard-code colour. Each
 * passes every AA pair of every block and the helper-vs-error rule
 * (tested). Rationale per palette: storefront-theme.md.
 */
export const STOREFRONT_THEME_PALETTES = {
  // Horizon/Dawn, Allbirds, Game Ghor: a white page (every reference of the
  // templates on this palette is white), charcoal ink, charcoal buttons;
  // sand neutrals carry the warmth, the brand colour stays quiet.
  retail: palette({
    background: "#ffffff", foreground: "#1d1c1a", card: "#ffffff", "card-foreground": "#1d1c1a",
    primary: "#1d1c1a", "primary-foreground": "#fbfaf7",
    secondary: "#f1eee8", "secondary-foreground": "#1d1c1a",
    muted: "#f1eee8", "muted-foreground": "#5d5850",
    accent: "#e9e3d8", "accent-foreground": "#1d1c1a",
    destructive: "#b42318", "destructive-foreground": "#ffffff",
    border: "#e5e0d6", input: "#d3ccbf",
  }),
  // Daraz/Target: bright white, near-black ink, cool neutral panels
  // for density, one saturated orange reserved for buying actions.
  marketplace: palette({
    background: "#ffffff", foreground: "#0f1111", card: "#ffffff", "card-foreground": "#0f1111",
    primary: "#c2410c", "primary-foreground": "#ffffff",
    secondary: "#f2f4f5", "secondary-foreground": "#0f1111",
    muted: "#f2f4f5", "muted-foreground": "#565959",
    accent: "#fff1e6", "accent-foreground": "#7a2e0e",
    destructive: "#b12704", "destructive-foreground": "#ffffff",
    border: "#e3e6e6", input: "#c7cccc",
  }),
  // COS/Aesop/Ssense: linen page, espresso ink, no colour at all; hierarchy
  // comes from type and space.
  boutique: palette({
    background: "#f6f4ef", foreground: "#242220", card: "#f6f4ef", "card-foreground": "#242220",
    primary: "#242220", "primary-foreground": "#f6f4ef",
    secondary: "#ebe7df", "secondary-foreground": "#242220",
    muted: "#ebe7df", "muted-foreground": "#5a554d",
    accent: "#e3ddd2", "accent-foreground": "#242220",
    destructive: "#9b1c1c", "destructive-foreground": "#ffffff",
    border: "#d9d3c7", input: "#c9c1b3",
  }),
  // Instacart/Ocado/Chaldal: clean white with a fresh leaf green for buying,
  // soft green-tinted panels for categories and delivery facts.
  fresh: palette({
    background: "#ffffff", foreground: "#15231b", card: "#ffffff", "card-foreground": "#15231b",
    primary: "#0b7a3e", "primary-foreground": "#ffffff",
    secondary: "#f1f6f1", "secondary-foreground": "#15231b",
    muted: "#f1f6f1", "muted-foreground": "#4b5a51",
    accent: "#e3f4e6", "accent-foreground": "#0b4f2a",
    destructive: "#c0262d", "destructive-foreground": "#ffffff",
    border: "#dde8de", input: "#c6d6c8",
  }),
  // Glossier/Sephora: black type and black pill buttons on white, a blush
  // accent used sparingly on surfaces, never on text.
  beauty: palette({
    background: "#ffffff", foreground: "#1a1718", card: "#ffffff", "card-foreground": "#1a1718",
    primary: "#1a1718", "primary-foreground": "#ffffff",
    secondary: "#fbf1f0", "secondary-foreground": "#1a1718",
    muted: "#fbf4f3", "muted-foreground": "#625a5b",
    accent: "#f8e1e1", "accent-foreground": "#5c1f2a",
    destructive: "#b4232c", "destructive-foreground": "#ffffff",
    border: "#f0e2e1", input: "#e2cfcd",
  }),
  // Aarong/Fabindia/Anthropologie: hand-made paper, umber ink and a madder
  // terracotta for actions; jute-tinted neutrals.
  heritage: palette({
    background: "#faf6ef", foreground: "#2a2018", card: "#fffdf8", "card-foreground": "#2a2018",
    primary: "#8a3b1e", "primary-foreground": "#fffdf8",
    secondary: "#f2eadd", "secondary-foreground": "#2a2018",
    muted: "#f2eadd", "muted-foreground": "#665646",
    accent: "#ecdfc9", "accent-foreground": "#4a2c14",
    destructive: "#a3191b", "destructive-foreground": "#ffffff",
    border: "#e2d5bf", input: "#d2c2a6",
  }),
  // Apple/Nothing/Linear: layered near-blacks (page, card, panel), white ink
  // and white buttons; one soft zinc for secondary text.
  midnight: palette({
    background: "#0a0a0b", foreground: "#f4f4f5", card: "#141416", "card-foreground": "#f4f4f5",
    primary: "#f4f4f5", "primary-foreground": "#0a0a0b",
    secondary: "#1c1c1f", "secondary-foreground": "#f4f4f5",
    muted: "#1c1c1f", "muted-foreground": "#a8a8b0",
    accent: "#232327", "accent-foreground": "#f4f4f5",
    // Error text sits on the dark page, so the red must be light.
    destructive: "#f87171", "destructive-foreground": "#0a0a0b",
    border: "#27272b", input: "#34343a",
  }),
} as const satisfies Record<string, Palette>;

export type StorefrontThemePaletteKey = keyof typeof STOREFRONT_THEME_PALETTES;
export const STOREFRONT_THEME_PALETTE_KEYS = Object.keys(STOREFRONT_THEME_PALETTES) as StorefrontThemePaletteKey[];

/** A field border that shows (3:1) on every surface, from its tint toward the ink. */
function fieldBorder(tint: string, surfaces: readonly string[], ink: string): string {
  return storefrontThemeReadableOn(tint, surfaces, ink, STOREFRONT_THEME_MIN_FIELD_BORDER_CONTRAST);
}

/** `color` moved toward black until its luminance is at most `luminance`. */
function deepened(color: string, luminance: number): string {
  for (let step = 0; step <= 20; step += 1) {
    const candidate = storefrontThemeMix(color, "#000000", step / 20);
    if (storefrontThemeLuminance(candidate) <= luminance) return candidate;
  }
  return "#000000";
}

/**
 * Dark colours made from a theme's colours, for a merchant who turns on the
 * dark scheme (the dashboard stores them; nothing derives them when a page
 * renders). The page is the ink deepened to near black, so it keeps the
 * palette's tint; surfaces step up from it; text is the page colour; a dark
 * action colour (charcoal buttons) becomes the light ink, a coloured one
 * lightens until it reads on the page; the error colour lightens the same
 * way. Every result passes the readable-text rules of every block (tested).
 * Colours that are already dark come back as they are.
 */
export function storefrontDarkPalette(colors: StorefrontThemeColors): StorefrontThemeColors {
  if (storefrontThemeColorsAreDark(colors)) return { ...colors };
  const mix = storefrontThemeMix;
  const paper = colors.background;
  const background = deepened(colors.foreground, 0.008);
  const card = mix(background, paper, 0.05);
  const muted = mix(background, paper, 0.1);
  const neutralAction = storefrontThemeLuminance(colors.primary) < 0.1 && storefrontThemeChroma(colors.primary) <= STOREFRONT_THEME_MAX_MUTED_CHROMA;
  const lift = (color: string) => storefrontThemeReadableOn(color, [background, card, muted], "#ffffff");
  const coloured = neutralAction ? null : lift(colors.primary);
  const accent = mix(background, coloured ?? paper, coloured ? 0.2 : 0.14);
  const foreground = storefrontThemeReadableOn(mix(paper, background, 0.06), [background, card, muted, accent], "#ffffff");
  const primary = coloured ?? foreground;
  let mutedForeground = storefrontThemeReadableOn(mix(foreground, background, 0.38), [background, card, muted], foreground);
  if (storefrontThemeChroma(mutedForeground) > STOREFRONT_THEME_MAX_MUTED_CHROMA) mutedForeground = storefrontThemeReadableOn("#9c9c9c", [background, card, muted], "#ffffff");
  // An alert draws the error colour on its own 10% tint (`bg-destructive/10`, over a card or a muted panel): it reads there too.
  const panels = [background, card, muted, mix(card, muted, 0.4)];
  const liftError = (color: string) => {
    // The tint is of the colour chosen, so lift until it reads on its own tint.
    let lifted = lift(color);
    for (let round = 0; round < 4; round += 1) {
      const next = storefrontThemeReadableOn(color, [...panels, ...panels.map((panel) => mix(panel, lifted, 0.1))], "#ffffff");
      if (next === lifted) break;
      lifted = next;
    }
    return lifted;
  };
  let destructive = liftError(colors.destructive);
  for (let step = 1; step <= 10 && storefrontThemeColorDistance(mutedForeground, destructive) < STOREFRONT_THEME_MIN_MUTED_ERROR_DISTANCE; step += 1) {
    destructive = liftError(mix(colors.destructive, "#ff0000", step / 10));
  }
  const input = fieldBorder(mix(background, paper, 0.24), [background, card], paper);
  return {
    background, foreground, card, "card-foreground": foreground, popover: card, "popover-foreground": foreground,
    primary, "primary-foreground": background,
    secondary: muted, "secondary-foreground": foreground,
    muted, "muted-foreground": mutedForeground,
    accent, "accent-foreground": foreground,
    destructive, "destructive-foreground": background,
    border: mix(background, paper, 0.16), input,
  };
}

// ─── Page paint ───────────────────────────────────────────────────────────

/** Where a radial page paint is centred (symmetric, so it reads the same right to left). */
export const STOREFRONT_PAGE_PAINT_ORIGINS = ["top", "center", "bottom"] as const;

const paletteColorSchema = z.enum(STOREFRONT_THEME_COLOR_KEYS);
const paintStopsSchema = z.array(paletteColorSchema).min(2).max(4);

/**
 * The page's paint behind every part, on every page the store draws, public
 * and the buyer's own (cart, checkout, account): one of the theme's own
 * colours, or a gradient of two to four of them, straight at an angle or
 * round from the top, centre or bottom. Colours are named, never written, so
 * the paint follows the colour scheme (dark pages paint with the dark
 * colours). The store's text on the page (`STOREFRONT_PAGE_PAINT_TEXT_ROLES`)
 * must read on every colour the paint shows, in each colour set buyers see
 * (`listStorefrontPagePaintContrastProblems`). Absent: the page colour.
 */
export const storefrontPagePaintSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("color"), color: paletteColorSchema }).strict(),
  z.object({ kind: z.literal("linear"), angle: z.number().int().min(0).max(359), stops: paintStopsSchema }).strict(),
  z.object({ kind: z.literal("radial"), at: z.enum(STOREFRONT_PAGE_PAINT_ORIGINS), stops: paintStopsSchema }).strict(),
]);
export type StorefrontPagePaint = z.infer<typeof storefrontPagePaintSchema>;

/** The text roles the store draws straight on the page: each must read on the whole paint. */
export const STOREFRONT_PAGE_PAINT_TEXT_ROLES = ["foreground", "muted-foreground", "primary", "destructive"] as const satisfies readonly StorefrontThemeColorKey[];

/** Samples between two neighbouring stops: dense enough that no band between samples hides a dip. */
const PAINT_SAMPLES_PER_SPAN = 32;

/**
 * Every colour a page paint shows in one colour set: its one colour, or a
 * gradient sampled along its whole length. Hex colours are legacy colours,
 * which browsers interpolate in gamma-encoded sRGB, so the samples are
 * mixed there (`storefrontThemeMix`). Absent paint: the page colour. The one
 * base surface any check of text on the page reads (the private pages' too).
 */
export function storefrontPagePaintColors(paint: StorefrontPagePaint | undefined, colors: StorefrontThemeColors): string[] {
  if (!paint) return [colors.background];
  if (paint.kind === "color") return [colors[paint.color]];
  const stops = paint.stops.map((key) => colors[key]);
  const samples = new Set<string>([stops[0]!]);
  for (let index = 1; index < stops.length; index += 1) {
    for (let step = 1; step <= PAINT_SAMPLES_PER_SPAN; step += 1) samples.add(storefrontThemeMix(stops[index - 1]!, stops[index]!, step / PAINT_SAMPLES_PER_SPAN));
  }
  return [...samples];
}

export interface StorefrontPagePaintContrastProblem {
  text: (typeof STOREFRONT_PAGE_PAINT_TEXT_ROLES)[number];
  /** The paint's colour where the text reads worst. */
  surface: string;
  ratio: number;
}

/** The store's page text roles below AA somewhere on the paint, worst point each (empty when all read). */
export function listStorefrontPagePaintContrastProblems(paint: StorefrontPagePaint | undefined, colors: StorefrontThemeColors): StorefrontPagePaintContrastProblem[] {
  if (!paint) return [];
  const surfaces = storefrontPagePaintColors(paint, colors);
  return STOREFRONT_PAGE_PAINT_TEXT_ROLES.flatMap((text) => {
    const worst = surfaces
      .map((surface) => ({ text, surface, ratio: storefrontThemeContrast(colors[text], surface) }))
      .reduce((low, next) => (next.ratio < low.ratio ? next : low));
    return worst.ratio < STOREFRONT_THEME_MIN_CONTRAST ? [worst] : [];
  });
}

/**
 * The tokens without a page paint their colours no longer read on (in any
 * colour set buyers see): a colour edit or a new look never leaves a theme
 * the merchant cannot save over a paint no field of theirs shows.
 */
export function storefrontTokensWithReadablePaint<Tokens extends Pick<StorefrontThemeTokens, "colors" | "darkColors" | "colorScheme" | "colorSchemeToggle" | "pagePaint">>(tokens: Tokens): Tokens {
  if (!tokens.pagePaint) return tokens;
  const sets = [tokens.colors, ...(storefrontThemeShowsDarkColors(tokens) && tokens.darkColors ? [tokens.darkColors] : [])];
  if (sets.every((colors) => listStorefrontPagePaintContrastProblems(tokens.pagePaint, colors).length === 0)) return tokens;
  const { pagePaint: _unreadable, ...rest } = tokens;
  return rest as Tokens;
}

/**
 * The paint's CSS: only palette colours, constants and a whole angle. A colour
 * is its palette variable, or what `color` names (a private page's table
 * writes one colour set's own colours).
 */
export function storefrontPagePaintCss(paint: StorefrontPagePaint, color: (key: StorefrontThemeColorKey) => string = (key) => `var(--${key})`): string {
  switch (paint.kind) {
    case "color": return color(paint.color);
    case "linear": return `linear-gradient(${paint.angle}deg, ${paint.stops.map(color).join(", ")})`;
    case "radial": return `radial-gradient(ellipse at ${paint.at}, ${paint.stops.map(color).join(", ")})`;
  }
}

// ─── Schema ───────────────────────────────────────────────────────────────

const hexColorSchema = z.string().regex(/^#[0-9a-f]{6}$/, "Use a #rrggbb colour.");

/** One colour set: the 18 colour tokens (the focus ring is made from them, never stored). `colors` and `darkColors` are each one. */
export const storefrontThemeColorsSchema = z.object(
  Object.fromEntries(STOREFRONT_THEME_COLOR_KEYS.map((key) => [key, hexColorSchema])) as Record<
    StorefrontThemeColorKey,
    typeof hexColorSchema
  >,
).strict();

/**
 * The tokens with this colour set schema (the API passes it named, so its
 * contract states the 19 colours once for `colors` and `darkColors`).
 */
export const storefrontThemeTokensSchemaOf = (colorsSchema: typeof storefrontThemeColorsSchema = storefrontThemeColorsSchema) => z.object({
  colors: colorsSchema,
  /** Which colours buyers see (STOREFRONT_COLOR_SCHEMES). */
  colorScheme: z.enum(STOREFRONT_COLOR_SCHEMES),
  /**
   * The dark colours: the same tokens as `colors`, for dark pages. Required,
   * and held to the same readable-text rules, while buyers can see them
   * (`storefrontThemeShowsDarkColors`); kept as they are otherwise.
   */
  darkColors: z.union([colorsSchema, z.null()]),
  /** A switch in the header lets each buyer pick light or dark (remembered on their device). */
  colorSchemeToggle: z.boolean(),
  typography: z.enum(STOREFRONT_TYPE_PAIRINGS),
  typeScale: z.enum(STOREFRONT_TYPE_SCALES),
  headingCase: z.enum(STOREFRONT_HEADING_CASES),
  density: z.enum(STOREFRONT_DENSITIES),
  radius: z.enum(STOREFRONT_THEME_RADII),
  buttonShape: z.enum(STOREFRONT_THEME_BUTTON_SHAPES),
  surface: z.enum(STOREFRONT_THEME_SURFACES),
  imageRatio: z.enum(STOREFRONT_IMAGE_RATIOS),
  imageFit: z.enum(STOREFRONT_IMAGE_FITS),
  headerTone: z.enum(STOREFRONT_HEADER_TONES),
  container: z.enum(STOREFRONT_CONTAINERS),
  /** The page's paint (`storefrontPagePaintSchema`); absent: the page colour. */
  pagePaint: storefrontPagePaintSchema.optional(),
}).strict();

export const storefrontThemeTokensSchema = storefrontThemeTokensSchemaOf();

export type StorefrontThemeTokens = z.infer<typeof storefrontThemeTokensSchema>;

/** Whether buyers can see the dark colours: a dark or device scheme, or the buyer's switch. */
export function storefrontThemeShowsDarkColors(tokens: Pick<StorefrontThemeTokens, "colorScheme" | "colorSchemeToggle">): boolean {
  return tokens.colorScheme !== "light" || tokens.colorSchemeToggle;
}

/** The light scheme with no dark colours and no switch: a look that leaves the scheme to the merchant. */
export const STOREFRONT_LIGHT_COLOR_SCHEME = { colorScheme: "light", darkColors: null, colorSchemeToggle: false } as const satisfies Pick<StorefrontThemeTokens, "colorScheme" | "darkColors" | "colorSchemeToggle">;

/** Whether dark colours are the ones made from these colours (the merchant has not edited them). */
export function storefrontDarkColorsAreMade(colors: StorefrontThemeColors, darkColors: StorefrontThemeColors): boolean {
  const made = storefrontDarkPalette(colors);
  return STOREFRONT_THEME_COLOR_KEYS.every((key) => made[key] === darkColors[key]);
}

type SchemeTokens = Pick<StorefrontThemeTokens, "colors" | "colorScheme" | "darkColors" | "colorSchemeToggle">;

/**
 * A look's tokens (a template's) over the store's: the merchant's colour
 * scheme and switch stay, unless the look shows dark colours of its own.
 * Dark colours the merchant edited stay too; ones made from the old
 * colours are made again from the look's, so dark pages follow the new look.
 */
export function storefrontTokensKeepingColorScheme<Tokens extends SchemeTokens>(look: Tokens, current: SchemeTokens | null): Tokens {
  if (!current || storefrontThemeShowsDarkColors(look)) return look;
  const edited = current.darkColors !== null && !storefrontDarkColorsAreMade(current.colors, current.darkColors);
  const darkColors = edited ? current.darkColors : current.darkColors && storefrontDarkPalette(look.colors);
  return { ...look, colorScheme: current.colorScheme, darkColors, colorSchemeToggle: current.colorSchemeToggle };
}

/** The rule every authored theme (a document, an app template) meets: dark colours whenever buyers can see them. */
export function storefrontDarkColorsMissing(tokens: Pick<StorefrontThemeTokens, "colorScheme" | "darkColors" | "colorSchemeToggle">): boolean {
  return storefrontThemeShowsDarkColors(tokens) && !tokens.darkColors;
}

// ─── CSS ──────────────────────────────────────────────────────────────────

/**
 * The custom properties that follow a colour set: its colours, the header's
 * surfaces (the header tone applied to it) and the sale colour. The dark
 * colours repaint exactly these.
 */
export function buildStorefrontColorCss(colors: StorefrontThemeColors, headerTone: StorefrontThemeHeaderTone) {
  const header = storefrontHeaderToneColors(headerTone, colors);
  const bands = storefrontHeaderBands(headerTone, colors);
  const dark = storefrontThemeColorsAreDark(colors);
  return {
    ...colors,
    // The focus ring is made from the colours (never stored): a focused field's border shows on its own border.
    ring: storefrontThemeFocusRing(colors),
    "theme-header-background": colors[header.background],
    "theme-header-foreground": colors[header.foreground],
    "theme-header-deep": bands.deep,
    "theme-header-raised": bands.raised,
    "theme-sale": colors.destructive,
    "theme-success": statusColor("success", colors),
    "theme-warning": statusColor("warning", colors),
    // The ink surface (a dark footer): the darker of text and page, as the
    // dark header tone takes it, with the other on it (an AA pair either way).
    "theme-ink": dark ? colors.background : colors.foreground,
    "theme-ink-foreground": dark ? colors.foreground : colors.background,
    // The default look's hovers, made so their words keep 4.5:1: a filled button's under its own words, an
    // outlined one's tint under the action colour, on the page and the card.
    "primary-hover": storefrontThemeHoverSurface([colors.primary], [colors["primary-foreground"]]),
    "primary-soft-hover": storefrontThemeHoverSurface([colors.background, colors.card], [colors.primary]),
    // A link's hover: the action colour toward the page, so it shows, then back toward the ink until it reads 4.5:1.
    "primary-link-hover": storefrontThemeReadableOn(storefrontThemeMix(colors.primary, colors.background, 0.25), [colors.background, colors.card], colors.foreground),
  };
}

/** A status colour that reads (4.5:1) as text on every surface of a colour set, and on its own 10% tint there. */
function statusColor(status: keyof typeof STOREFRONT_STATUS_COLORS, colors: StorefrontThemeColors): string {
  const color = STOREFRONT_STATUS_COLORS[status][storefrontThemeColorsAreDark(colors) ? "dark" : "light"];
  const surfaces = [colors.background, colors.card, colors.muted];
  for (let step = 0; step < 20; step += 1) {
    const candidate = storefrontThemeMix(color, colors.foreground, step / 20);
    const reads = (surface: string) => storefrontThemeContrast(candidate, surface) >= STOREFRONT_THEME_MIN_CONTRAST;
    if (surfaces.every((surface) => reads(surface) && reads(storefrontThemeMix(surface, candidate, 0.1)))) return candidate;
  }
  return colors.foreground;
}

/** Whether a colour set is dark (its page darker than its text): the browser's own controls and scrollbars follow it. */
export function storefrontThemeColorsAreDark(colors: Pick<StorefrontThemeColors, "background" | "foreground">): boolean {
  return storefrontThemeLuminance(colors.background) < storefrontThemeLuminance(colors.foreground);
}

/** CSS custom properties for the tokens (the colours, not the dark colours): only constants and validated hex colours. */
export function buildStorefrontTokenCss(tokens: StorefrontThemeTokens): Record<string, string> {
  const density = STOREFRONT_DENSITY_SPECS[tokens.density];
  const type = STOREFRONT_TYPE_PAIRING_SPECS[tokens.typography];
  const titles = STOREFRONT_TYPE_ROLES[tokens.typeScale === "display" ? "display" : "standard"];
  const corners = STOREFRONT_CORNERS[tokens.radius];
  const rem = (px: number) => `${px / 16}rem`;
  const colors = buildStorefrontColorCss(tokens.colors, tokens.headerTone);
  return {
    ...tokens.colors,
    ring: colors.ring,
    "theme-font-heading": fontStack(type.heading, type.bangla),
    "theme-font-body": fontStack(type.body, type.bangla),
    "theme-heading-weight": String(type.headingWeight),
    // Capitals open up; anything else keeps the pairing's own tracking.
    "theme-heading-tracking": tokens.headingCase === "uppercase" ? type.labelTracking : type.headingTracking,
    "theme-heading-leading": type.headingLeading,
    "theme-body-leading": type.bodyLeading,
    "theme-label-tracking": type.labelTracking,
    ...Object.fromEntries(Object.entries({ ...titles, ...STOREFRONT_TEXT_ROLES })
      .map(([role, size]) => [`theme-text-${role}`, typeof size === "number" ? rem(size) : fluidSize(size)])),
    "theme-heading-transform": tokens.headingCase === "uppercase" ? "uppercase" : "none",
    radius: rem(corners.control),
    "theme-card-radius": rem(corners.card),
    "theme-sheet-radius": rem(corners.sheet),
    "theme-button-radius": tokens.buttonShape === "pill"
      ? "9999px"
      : tokens.buttonShape === "square" ? "0rem" : rem(corners.control),
    "theme-control-height": density.control,
    "theme-card-min-phone": density.cardMin.phone,
    "theme-card-min-tablet": density.cardMin.tablet,
    "theme-card-min-desktop": density.cardMin.desktop,
    "theme-grid-gap-phone": density.gap.phone,
    "theme-grid-gap-desktop": density.gap.desktop,
    "theme-section-gap-phone": density.section.phone,
    "theme-section-gap-desktop": density.section.desktop,
    "theme-image-ratio": IMAGE_RATIO_TOKENS[tokens.imageRatio],
    "theme-image-fit": tokens.imageFit,
    "theme-header-background": colors["theme-header-background"],
    "theme-header-foreground": colors["theme-header-foreground"],
    "theme-header-deep": colors["theme-header-deep"],
    "theme-header-raised": colors["theme-header-raised"],
    // Colour roles beyond the palette: sale is the error colour (discounted
    // prices and the sale badge only), rating is a constant.
    "theme-sale": colors["theme-sale"],
    "theme-success": colors["theme-success"],
    "theme-warning": colors["theme-warning"],
    "primary-hover": colors["primary-hover"],
    "primary-soft-hover": colors["primary-soft-hover"],
    "primary-link-hover": colors["primary-link-hover"],
    "theme-rating": STOREFRONT_RATING_COLOR,
    "theme-surface-border": STOREFRONT_ELEVATION[tokens.surface].border,
    "theme-surface-shadow": STOREFRONT_ELEVATION[tokens.surface].shadow,
    "theme-float-shadow": STOREFRONT_FLOAT_SHADOW,
    "theme-surface-pad-phone": `${STOREFRONT_SURFACE_PADDING.phone / 16}rem`,
    "theme-surface-pad-desktop": `${STOREFRONT_SURFACE_PADDING.desktop / 16}rem`,
    "theme-container-width": CONTAINER_TOKENS[tokens.container],
    "theme-gutter-phone": `${STOREFRONT_GUTTERS.phone / 16}rem`,
    "theme-gutter-tablet": `${STOREFRONT_GUTTERS.tablet / 16}rem`,
    "theme-gutter-desktop": `${STOREFRONT_GUTTERS.desktop / 16}rem`,
    "theme-duration-fast": `${STOREFRONT_MOTION_MS.fast}ms`,
    "theme-duration-base": `${STOREFRONT_MOTION_MS.base}ms`,
    "theme-duration-slow": `${STOREFRONT_MOTION_MS.slow}ms`,
    "theme-ease": STOREFRONT_MOTION_EASE,
    // The page's paint, from the palette's own variables (the dark colours repaint it); without one the page colour paints.
    ...(tokens.pagePaint ? { "theme-page-paint": storefrontPagePaintCss(tokens.pagePaint) } : {}),
  };
}
