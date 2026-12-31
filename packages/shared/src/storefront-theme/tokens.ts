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
  storefrontThemeLab,
  storefrontThemeMix,
  storefrontThemeReadableOn,
  type StorefrontThemeColorKey,
  type StorefrontThemeColors,
  type StorefrontThemeHeaderTone,
} from "./contrast";
import { STOREFRONT_CART_SIGNS, STOREFRONT_ICON_LINES, STOREFRONT_ICON_LINE_IDS } from "./icons";
import { STOREFRONT_IMAGE_RATIOS, STOREFRONT_PHOTO_FRAME_CSS, type StorefrontImageRatio, type StorefrontPhotoFrame } from "./photo-frame";

/**
 * The rating colour: the amber every reference paints its stars and review
 * bars in. Decorative (a rating always carries its number in text), so it is
 * one constant token rather than a merchant colour.
 */
export const STOREFRONT_RATING_COLOR = "#f59e0b";

/**
 * The pairs of lettering, by the merchant's word: a heading face and a
 * text face chosen together. Every family is under the SIL Open Font Licence
 * and served by the storefront itself; see STOREFRONT_FONTS.
 */
export const STOREFRONT_TYPE_PAIRINGS = ["plain", "round", "modern", "line", "wide", "poster", "soft", "book", "grand"] as const;
/** How large the titles are beside the text (STOREFRONT_TITLE_SIZES). */
export const STOREFRONT_TITLES = ["small", "medium", "large"] as const;
/** Where the titles of sections stand. */
export const STOREFRONT_TITLE_SIDES = ["start", "middle"] as const;
/** The corners of photos, cards and fields (STOREFRONT_CORNERS), `arch` with photos that stand in a niche; a button has its own. */
export const STOREFRONT_THEME_RADII = ["sharp", "round", "arch"] as const;
export const STOREFRONT_BUTTON_SHAPES = ["square", "soft", "pill"] as const;
/** What the main button does under the pointer: a darker shade, filled turns to a line, or a layer slides over it. */
export const STOREFRONT_BUTTON_EFFECTS = ["shade", "swap", "slide"] as const;
/** The second button: a line of ink, or a soft ground. */
export const STOREFRONT_SECOND_BUTTONS = ["line", "soft"] as const;
/** How close things stand (STOREFRONT_ROOMS): the page's margins and what parts two sections. */
export const STOREFRONT_ROOM_IDS = ["close", "medium", "airy"] as const;
/** Goods side by side on a computer, and on a phone. */
export const STOREFRONT_ACROSS = [3, 4, 5, 6] as const;
export const STOREFRONT_ACROSS_PHONE = [1, 2] as const;
/** What parts two goods (STOREFRONT_GAPS); `touching` runs to the edges of the screen. */
export const STOREFRONT_GAP_IDS = ["touching", "close", "wide"] as const;
/** What a photo lies on: the page or its card, a soft ground, or each thing on a colour of its own. */
export const STOREFRONT_PHOTO_GROUNDS = ["none", "soft", "tints"] as const;
/** A photo stands whole in its frame, or fills it (its edges may be cut). */
export const STOREFRONT_PHOTO_FITS = ["whole", "fill"] as const;
export const STOREFRONT_HEADER_TONES = ["light", "dark", "brand"] as const;
/**
 * The colours buyers see on every page: `light` the colours (`colors`),
 * `dark` the dark colours (`darkColors`), `system` whichever the buyer's
 * device asks for. The page's HTML is the same for every buyer: the choice
 * is made in the browser before the first paint.
 */
export const STOREFRONT_COLOR_SCHEMES = ["light", "dark", "system"] as const;

export type StorefrontTypePairing = (typeof STOREFRONT_TYPE_PAIRINGS)[number];
export type StorefrontThemeRadius = (typeof STOREFRONT_THEME_RADII)[number];
export type StorefrontTitles = (typeof STOREFRONT_TITLES)[number];
export type StorefrontButtonShape = (typeof STOREFRONT_BUTTON_SHAPES)[number];
export type StorefrontRoomId = (typeof STOREFRONT_ROOM_IDS)[number];
export type StorefrontGapId = (typeof STOREFRONT_GAP_IDS)[number];
export type StorefrontPhotoGround = (typeof STOREFRONT_PHOTO_GROUNDS)[number];
export type StorefrontPhotoFit = (typeof STOREFRONT_PHOTO_FITS)[number];
export type StorefrontHeaderTone = (typeof STOREFRONT_HEADER_TONES)[number];
export type StorefrontColorScheme = (typeof STOREFRONT_COLOR_SCHEMES)[number];
/** The two colour sets of the tokens: the colours, and the dark colours. */
export type StorefrontThemeColorSet = "colors" | "darkColors";

// ─── The foundation ───────────────────────────────────────────────────────
// One set of numbers for every theme. styles/theme-foundation.css draws them
// as roles a component names (tokens.test.ts holds the two together), and
// design-system.test.ts refuses a component that writes a number of its own.

export interface StorefrontTypeRole {
  /** Size in px on a phone and from 1024 wide; it grows evenly between. */
  size: readonly [phone: number, computer: number];
  /** Line height by script: Bangla has marks above and below the line and needs more. */
  line: readonly [latin: number, bangla: number];
  /** `heading`: the pair's heading face at its one weight. `text`: the text face at `weight`. */
  face: "heading" | "text";
  weight: 400 | 600 | "pair";
}

/** Every size on a page is one of these, so the page's own title is always the largest thing on it, the banner apart. */
export const STOREFRONT_TYPE_ROLES = {
  banner: { size: [32, 48], line: [1.1, 1.4], face: "heading", weight: "pair" },
  page: { size: [24, 32], line: [1.2, 1.4], face: "heading", weight: "pair" },
  product: { size: [20, 28], line: [1.25, 1.45], face: "heading", weight: "pair" },
  /** A product name over STOREFRONT_LONG_NAME letters. */
  "product-long": { size: [18, 24], line: [1.25, 1.45], face: "heading", weight: "pair" },
  section: { size: [20, 24], line: [1.2, 1.4], face: "heading", weight: "pair" },
  /** An option, a filter, a footer column. */
  group: { size: [16, 16], line: [1.35, 1.5], face: "text", weight: 600 },
  /** The price a buyer decides on; elsewhere a price is `body`, 600. */
  price: { size: [22, 22], line: [1.25, 1.3], face: "text", weight: 600 },
  /** Running text and every field (a phone zooms into a field under 16). */
  body: { size: [16, 16], line: [1.5, 1.65], face: "text", weight: 400 },
  /** A page or a post one reads through, in a column of 560 (`max-w-text`): 28 between lines on a computer. */
  reading: { size: [16, 18], line: [1.55, 1.7], face: "text", weight: 400 },
  /** Facts, helper lines, rows of links, the law. */
  small: { size: [14, 14], line: [1.45, 1.55], face: "text", weight: 400 },
  /** The name on a card: as small, set tighter. */
  name: { size: [14, 14], line: [1.35, 1.45], face: "text", weight: 400 },
  /** The badge on a photo and the cart's count, nothing else: whatever one must read is 14 or more. On a Bangla page it is 14 too. */
  badge: { size: [12, 12], line: [1.35, 1.35], face: "text", weight: 600 },
} as const satisfies Record<string, StorefrontTypeRole>;
export type StorefrontTypeRoleId = keyof typeof STOREFRONT_TYPE_ROLES;
/** The titles by the merchant's word, in px on a phone and on a computer; `medium` are the roles' own. */
export const STOREFRONT_TITLE_SIZES = {
  small: { banner: [28, 40], page: [20, 26], section: [16, 18], product: [18, 20], "product-long": [16, 18], name: [14, 14], price: [16, 16] },
  medium: { banner: [32, 52], page: [26, 36], section: [22, 28], product: [22, 28], "product-long": [19, 23], name: [14, 14], price: [20, 22] },
  large: { banner: [42, 80], page: [34, 58], section: [28, 42], product: [28, 40], "product-long": [22, 30], name: [15, 17], price: [20, 24] },
} as const satisfies Record<StorefrontTitles, Partial<Record<StorefrontTypeRoleId, readonly [number, number]>>>;
/** A product name with more letters than this takes the `product-long` size. */
export const STOREFRONT_LONG_NAME = 60;

/** `min` at 400px of page width, `max` from 1024px, growing evenly between. */
export function storefrontFluidSize([min, max]: readonly [number, number]): string {
  if (min === max) return `${min / 16}rem`;
  const slope = (max - min) / (1024 - 400);
  const round = (value: number) => Math.round(value * 1000) / 1000;
  return `clamp(${min / 16}rem, ${round((min - slope * 400) / 16)}rem + ${round(slope * 100)}vw, ${max / 16}rem)`;
}

/**
 * `success` (in stock, paid, verified) and `warning`, for a light and a dark
 * page. Never a merchant colour: green says good in every store, whatever
 * its action colour. `buildStorefrontColorCss` holds both to readable text.
 */
export const STOREFRONT_STATUS_COLORS = {
  success: { light: "#15803d", dark: "#6cc48b" },
  warning: { light: "#8a5a00", dark: "#e6b450" },
} as const;

/** One choice, three corners in px: a control, a card and what floats (a sheet, a menu, a dialog). */
export const STOREFRONT_CORNERS = {
  sharp: { control: 0, card: 0, sheet: 0 },
  round: { control: 10, card: 20, sheet: 24 },
  arch: { control: 14, card: 24, sheet: 28 },
} as const satisfies Record<StorefrontThemeRadius, { control: number; card: number; sheet: number }>;
export const STOREFRONT_BUTTON_CORNERS = { square: 0, soft: 10, pill: 9999 } as const satisfies Record<StorefrontButtonShape, number>;

/** The page's widest, its margins included; a `menu` is a narrower page. */
export const STOREFRONT_PAGE_WIDTH_PX = 1440;

// ─── The grid ─────────────────────────────────────────────────────────────

/** Columns from a width of the grid's own container on, in px. */
export type StorefrontGridStep = readonly [from: number, across: number];

export interface StorefrontRoomSpec {
  /** The page's margin: phone, from 640, from 1024. */
  margin: readonly [phone: number, tablet: number, computer: number];
  /** Between two sections: phone, from 1024. */
  section: readonly [phone: number, computer: number];
  /** Between a title and what it is over: phone, from 1024. */
  title: readonly [phone: number, computer: number];
}
export const STOREFRONT_ROOMS = {
  close: { margin: [12, 24, 32], section: [28, 40], title: [10, 14] },
  medium: { margin: [16, 32, 48], section: [44, 72], title: [14, 24] },
  airy: { margin: [20, 40, 64], section: [56, 104], title: [18, 36] },
} as const satisfies Record<StorefrontRoomId, StorefrontRoomSpec>;

/** Between goods, across and down: phone, from 640, from 1024. */
export const STOREFRONT_GAPS = {
  touching: [[2, 2], [2, 2], [2, 2]],
  close: [[8, 8], [12, 12], [14, 14]],
  wide: [[16, 32], [28, 44], [48, 72]],
} as const satisfies Record<StorefrontGapId, readonly [phone: readonly [number, number], tablet: readonly [number, number], computer: readonly [number, number]]>;

/** What decides how goods stand. `rows`: one under the other, the photo beside the words. */
export interface StorefrontGridChoices {
  across: (typeof STOREFRONT_ACROSS)[number];
  acrossPhone: (typeof STOREFRONT_ACROSS_PHONE)[number];
  gap: StorefrontGapId;
  room: StorefrontRoomId;
  rows?: boolean;
}

/** The columns from each width of the grid's own container on, so a grid beside filters simply has fewer. */
export function storefrontGridAcross({ across, acrossPhone, gap, rows }: StorefrontGridChoices): readonly StorefrontGridStep[] {
  if (rows) return [[0, 1]];
  const steps: Record<StorefrontGridChoices["across"], readonly StorefrontGridStep[]> = {
    3: [[592, 2], [880, 3]], 4: [[592, 3], [880, 4]], 5: [[592, 3], [880, 4], [1184, 5]], 6: [[592, gap === "wide" ? 3 : 4], [880, 5], [1184, 6]],
  };
  // From one across there is a step of two before three: a card never shrinks to a third at once.
  return [[0, acrossPhone], ...(acrossPhone === 1 && steps[across][0]![1] > 2 ? [[440, 2] as const] : []), ...steps[across]];
}

// ─── Fonts ────────────────────────────────────────────────────────────────

/**
 * Self-hosted families, all under the SIL Open Font Licence. `fallback` is a
 * local face stretched to the family's own widths and heights
 * (`* Fallback`, storefront lib/theme-fonts.ts), so its arrival moves
 * nothing. `bangla`: it holds Bangla drawn with its Latin; one that does not
 * takes Hind Siliguri's.
 */
export const STOREFRONT_FONTS = {
  "hind-siliguri": { family: "Hind Siliguri", bangla: true, fallback: '"Hind Siliguri Fallback", ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif' },
  figtree: { family: "Figtree", bangla: false, fallback: '"Figtree Fallback", ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif' },
  "tiro-bangla": { family: "Tiro Bangla", bangla: true, fallback: '"Tiro Bangla Fallback", Georgia, "Times New Roman", serif' },
  "anek-bangla": { family: "Anek Bangla", bangla: true, fallback: '"Anek Bangla Fallback", ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif' },
  "baloo-da-2": { family: "Baloo Da 2", bangla: true, fallback: '"Baloo Da 2 Fallback", ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif' },
  jost: { family: "Jost", bangla: false, fallback: '"Jost Fallback", ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif' },
  archivo: { family: "Archivo", bangla: false, fallback: '"Archivo Fallback", ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif' },
  "archivo-wide": { family: "Archivo Wide", bangla: false, fallback: '"Archivo Wide Fallback", ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif' },
  fraunces: { family: "Fraunces", bangla: false, fallback: '"Fraunces Fallback", Georgia, "Times New Roman", serif' },
  gloock: { family: "Gloock", bangla: false, fallback: '"Gloock Fallback", Georgia, "Times New Roman", serif' },
} as const satisfies Record<string, { family: string; bangla: boolean; fallback: string }>;
export type StorefrontFontKey = keyof typeof STOREFRONT_FONTS;
/** The family Bangla is set in where a pair's own holds none. */
export const STOREFRONT_BANGLA_FONT = "hind-siliguri" satisfies StorefrontFontKey;

export interface StorefrontTypePairingSpec {
  heading: StorefrontFontKey;
  text: StorefrontFontKey;
  /** The face of Bangla titles, where the heading's own family holds none. */
  bangla?: StorefrontFontKey;
  /** The heading face's one weight, in Latin and in Bangla. */
  headingWeight: readonly [latin: number, bangla: number];
  /** Between the heading's Latin letters, in em; Bangla has none. */
  headingTracking: number;
}

export const STOREFRONT_TYPE_PAIRING_SPECS = {
  plain: { heading: "hind-siliguri", text: "hind-siliguri", headingWeight: [600, 600], headingTracking: -0.005 },
  round: { heading: "baloo-da-2", text: "hind-siliguri", headingWeight: [700, 700], headingTracking: -0.005 },
  modern: { heading: "figtree", text: "figtree", headingWeight: [500, 600], headingTracking: -0.015 },
  line: { heading: "jost", text: "jost", headingWeight: [500, 600], headingTracking: 0 },
  wide: { heading: "archivo-wide", text: "archivo", headingWeight: [600, 600], headingTracking: -0.02 },
  poster: { heading: "anek-bangla", text: "hind-siliguri", headingWeight: [800, 800], headingTracking: -0.01 },
  soft: { heading: "fraunces", text: "figtree", bangla: "tiro-bangla", headingWeight: [400, 400], headingTracking: -0.015 },
  book: { heading: "tiro-bangla", text: "hind-siliguri", headingWeight: [400, 400], headingTracking: 0 },
  grand: { heading: "gloock", text: "figtree", bangla: "tiro-bangla", headingWeight: [400, 400], headingTracking: -0.015 },
} as const satisfies Record<StorefrontTypePairing, StorefrontTypePairingSpec>;

/** The families a pair draws with, its heading first. */
export function storefrontPairingFonts(pairing: StorefrontTypePairing): StorefrontFontKey[] {
  const { heading, text, bangla }: StorefrontTypePairingSpec = STOREFRONT_TYPE_PAIRING_SPECS[pairing];
  return [...new Set<StorefrontFontKey>([heading, text, ...(bangla ? [bangla] : []), ...(STOREFRONT_FONTS[heading].bangla && STOREFRONT_FONTS[text].bangla ? [] : [STOREFRONT_BANGLA_FONT as StorefrontFontKey])])];
}

/**
 * The device's Bengali font under one name, last of the Bengali families in
 * every stack (`apps/storefront/src/lib/theme-fonts.ts`). Without it, Bangla
 * text while a font loads falls to the platform's font search on the first
 * layout: about 35 ms on a laptop, 4x on a phone.
 */
export const STOREFRONT_BENGALI_SYSTEM_FONT = "Bengali System";

/**
 * The Taka sign alone, right after the Bengali web family, whose range leaves
 * it out so that a price never downloads that family on an English page. A
 * family of its own: a face with another weight range inside the Bengali
 * family would take its place, not add to it.
 */
export const STOREFRONT_TAKA_FONT = "Taka Sign";

/**
 * The device's own Bengali fonts, each stretched to the family it stands in
 * for (`<family> Noto`, `<family> Sangam`: Android and Linux, then Apple), so
 * the web font's arrival moves nothing in Bangla either.
 */
export const STOREFRONT_BENGALI_FALLBACKS = ["Noto", "Sangam"] as const;

/** A face, then the one its Bangla is set in, the Taka sign, the device's Bengali and Latin fallbacks. */
export function storefrontFontStack(font: StorefrontFontKey, banglaFont: StorefrontFontKey = STOREFRONT_BANGLA_FONT): string {
  const { family, bangla, fallback } = STOREFRONT_FONTS[font];
  const bengali = bangla ? family : STOREFRONT_FONTS[banglaFont].family;
  const names = [...new Set([family, bengali]), STOREFRONT_TAKA_FONT, ...STOREFRONT_BENGALI_FALLBACKS.map((name) => `${bengali} ${name}`), STOREFRONT_BENGALI_SYSTEM_FONT];
  return `${names.map((name) => `"${name}"`).join(", ")}, ${fallback}`;
}

// ─── Palettes ─────────────────────────────────────────────────────────────

type Palette = Readonly<StorefrontThemeColors>;

/**
 * A palette from its colours. `input` (a field's border) is a tint the
 * palette names, taken toward the ink until it shows against the page
 * (WCAG 1.4.11): the border is the only edge a text field has.
 */
function palette(colors: Palette): Palette {
  return { ...colors, input: storefrontThemeFieldBorder(colors) };
}

/**
 * A colour set's focus ring, made when its colours are read and never
 * stored: a field's border turns this colour when it has focus, so it shows
 * (3:1) against that border and on the page. The action
 * colour, taken toward the ink until it does.
 */
export function storefrontThemeFocusRing(colors: Pick<StorefrontThemeColors, "primary" | "input" | "background" | "foreground">): string {
  return storefrontThemeReadableOn(colors.primary, [colors.input, colors.background], colors.foreground, STOREFRONT_THEME_MIN_FIELD_BORDER_CONTRAST);
}

/**
 * A colour set's field border as the palettes give it: its `input` tint
 * taken toward the ink until it shows (3:1) against the page and its soft
 * ground, where the letter's field may stand.
 * A border that already shows comes back as it is.
 */
export function storefrontThemeFieldBorder(colors: Pick<StorefrontThemeColors, "input" | "background" | "foreground" | "muted">): string {
  return fieldBorder(colors.input, [colors.background, colors.muted], colors.foreground);
}

/**
 * The ready palettes, each drawn twice: for a light page and for a dark one
 * (never one made from the other by turning it round). A page may be tinted;
 * what lies on it is `--card`. A button may be light, its own words dark:
 * where its colour is written as text it is taken toward the ink
 * (`--primary-text`). Each set passes the readable-text rules (tested).
 */
export const STOREFRONT_THEME_PALETTES = {
  // Marigold on navy over a pale blue-grey page: white boxes stand on it.
  bazaar: {
    light: palette({ background: "#eef1f6", foreground: "#111c33", muted: "#e1e7f1", "muted-foreground": "#525c75", border: "#d3dbe8", input: "#b7c1d2", primary: "#ffc021", "primary-foreground": "#111c33", accent: "#14264d", "accent-foreground": "#ffffff", destructive: "#b80e1a" }),
    dark: palette({ background: "#0d1220", foreground: "#eef1f8", muted: "#182036", "muted-foreground": "#a3adc2", border: "#2a344d", input: "#3a4661", primary: "#ffc021", "primary-foreground": "#111c33", accent: "#223056", "accent-foreground": "#e3e9ff", destructive: "#ff8b7e" }),
  },
  // Leaf green and butter on white.
  fresh: {
    light: palette({ background: "#ffffff", foreground: "#12261a", muted: "#eef6ed", "muted-foreground": "#4f6155", border: "#d8e6d9", input: "#bfd2c1", primary: "#0c7a3d", "primary-foreground": "#ffffff", accent: "#ffe27a", "accent-foreground": "#3a2c00", destructive: "#c5221f" }),
    dark: palette({ background: "#0d1711", foreground: "#edf6ee", muted: "#17251c", "muted-foreground": "#a2b4a7", border: "#293a2e", input: "#3a4f40", primary: "#4fc27e", "primary-foreground": "#0b1a11", accent: "#5c4a10", "accent-foreground": "#ffedb0", destructive: "#ff8f84" }),
  },
  // Old red and paper.
  shelf: {
    light: palette({ background: "#ffffff", foreground: "#1f1a17", muted: "#f6f1ea", "muted-foreground": "#675c54", border: "#e4dbd0", input: "#cfc3b4", primary: "#7d1d2b", "primary-foreground": "#ffffff", accent: "#f0e2cb", "accent-foreground": "#4a2b16", destructive: "#b23a06" }),
    dark: palette({ background: "#17120f", foreground: "#f3ebe2", muted: "#241d18", "muted-foreground": "#b3a598", border: "#3a2f27", input: "#4d4035", primary: "#e08a93", "primary-foreground": "#1c1014", accent: "#4b3420", "accent-foreground": "#f7e4c8", destructive: "#ff9d70" }),
  },
  // Black on white: the goods are the colour.
  studio: {
    light: palette({ background: "#ffffff", foreground: "#0a0a0a", muted: "#f3f3f2", "muted-foreground": "#636363", border: "#dededc", input: "#c9c9c6", primary: "#0a0a0a", "primary-foreground": "#ffffff", accent: "#e9e9e6", "accent-foreground": "#0a0a0a", destructive: "#b3261e" }),
    dark: palette({ background: "#0e0e0e", foreground: "#f5f5f5", muted: "#1b1b1b", "muted-foreground": "#a6a6a6", border: "#2c2c2c", input: "#3d3d3d", primary: "#f5f5f5", "primary-foreground": "#0e0e0e", accent: "#292929", "accent-foreground": "#f5f5f5", destructive: "#ff8a7a" }),
  },
  // Black on white with one hot orange.
  street: {
    light: palette({ background: "#ffffff", foreground: "#0b0b0b", muted: "#ededec", "muted-foreground": "#5e5e5e", border: "#d9d9d7", input: "#c4c4c1", primary: "#0b0b0b", "primary-foreground": "#ffffff", accent: "#ff5a1f", "accent-foreground": "#0b0b0b", destructive: "#c2220f" }),
    dark: palette({ background: "#0c0c0c", foreground: "#f6f6f6", muted: "#1a1a1a", "muted-foreground": "#a8a8a8", border: "#2d2d2d", input: "#3f3f3f", primary: "#ff5a1f", "primary-foreground": "#0c0c0c", accent: "#3a1c0f", "accent-foreground": "#ffd9c9", destructive: "#ff8a7a" }),
  },
  // Ivory, umber and old gold.
  atelier: {
    light: palette({ background: "#fcfaf5", foreground: "#2a2522", muted: "#f3ede3", "muted-foreground": "#72675f", border: "#e5dbcd", input: "#d0c3b1", primary: "#2a2522", "primary-foreground": "#fcfaf5", accent: "#c9a35a", "accent-foreground": "#2a2522", destructive: "#a5311f" }),
    dark: palette({ background: "#171411", foreground: "#f3ece1", muted: "#231f1a", "muted-foreground": "#aaa69e", border: "#38312a", input: "#4c4338", primary: "#d3b071", "primary-foreground": "#1b150c", accent: "#3d3220", "accent-foreground": "#f3e3c3", destructive: "#ff8674" }),
  },
  // Cream, brown ink and baked clay.
  nest: {
    light: palette({ background: "#fbf6ee", foreground: "#3b2a20", muted: "#f1e7d9", "muted-foreground": "#715f55", border: "#e3d6c5", input: "#cbb9a4", primary: "#a5482a", "primary-foreground": "#ffffff", accent: "#dfe3cf", "accent-foreground": "#37401f", destructive: "#a32222" }),
    dark: palette({ background: "#1c1511", foreground: "#f6ece0", muted: "#2a201a", "muted-foreground": "#b3aaa2", border: "#3d3027", input: "#524236", primary: "#e39168", "primary-foreground": "#1f120b", accent: "#39402c", "accent-foreground": "#e8edd6", destructive: "#ff8674" }),
  },
  // Blush and plum.
  glow: {
    light: palette({ background: "#fdf4f2", foreground: "#3a1a24", muted: "#f7e3e0", "muted-foreground": "#785a62", border: "#eed3d0", input: "#d9b5b3", primary: "#7d2342", "primary-foreground": "#ffffff", accent: "#f4b9b0", "accent-foreground": "#3a1a24", destructive: "#a61b1b" }),
    dark: palette({ background: "#1b0f13", foreground: "#f9ebec", muted: "#2a181e", "muted-foreground": "#b7abae", border: "#40282f", input: "#573842", primary: "#ee9fb6", "primary-foreground": "#2a0d18", accent: "#5a2a35", "accent-foreground": "#ffdfe0", destructive: "#ff8674" }),
  },
  // Butter and bottle green.
  pantry: {
    light: palette({ background: "#fff9e6", foreground: "#26301c", muted: "#f7ecc6", "muted-foreground": "#625d42", border: "#e8dbb2", input: "#cdbd8b", primary: "#1f5a32", "primary-foreground": "#fffbe9", accent: "#f2a03d", "accent-foreground": "#26301c", destructive: "#a92a12" }),
    dark: palette({ background: "#161a10", foreground: "#f5f0dc", muted: "#232819", "muted-foreground": "#b4b093", border: "#363c27", input: "#4a5136", primary: "#8cc98f", "primary-foreground": "#10190f", accent: "#5e4215", "accent-foreground": "#ffe3b5", destructive: "#ff9c80" }),
  },
  // White and light grey by day; nearly black with one lime by night.
  volt: {
    light: palette({ background: "#ffffff", foreground: "#0d0f12", muted: "#f1f2f4", "muted-foreground": "#5a616a", border: "#dfe2e6", input: "#c6cad0", primary: "#0d0f12", "primary-foreground": "#ffffff", accent: "#c6f432", "accent-foreground": "#0d0f12", destructive: "#c3271b" }),
    dark: palette({ background: "#0d0f12", foreground: "#f3f5f7", muted: "#1a1d23", "muted-foreground": "#9ea7b1", border: "#2b3038", input: "#3e454f", primary: "#c6f432", "primary-foreground": "#0d0f12", accent: "#28301a", "accent-foreground": "#e6ffa0", destructive: "#ff8272" }),
  },
  // Violet, by night above all.
  arcade: {
    light: palette({ background: "#ffffff", foreground: "#171126", muted: "#edeaf7", "muted-foreground": "#5f5876", border: "#dfd9f0", input: "#c6bde0", primary: "#6d28d9", "primary-foreground": "#ffffff", accent: "#22d3ee", "accent-foreground": "#0b1020", destructive: "#c21d3a" }),
    dark: palette({ background: "#110d1d", foreground: "#f4f1ff", muted: "#1e1732", "muted-foreground": "#aca3c8", border: "#32294e", input: "#473c69", primary: "#7c3aed", "primary-foreground": "#ffffff", accent: "#12444f", "accent-foreground": "#b9f6ff", destructive: "#ff8596" }),
  },
  // Blush, aubergine and saffron.
  noor: {
    light: palette({ background: "#fbf0ee", foreground: "#35122c", muted: "#f5e0dd", "muted-foreground": "#765069", border: "#ebcdcd", input: "#d6abb3", primary: "#5b1645", "primary-foreground": "#fff4ec", accent: "#f2b544", "accent-foreground": "#35122c", destructive: "#b3223a" }),
    dark: palette({ background: "#1b0d17", foreground: "#fbeee9", muted: "#2a1525", "muted-foreground": "#b9adb6", border: "#42283a", input: "#5a3a50", primary: "#f2b544", "primary-foreground": "#2a0f22", accent: "#5b1645", "accent-foreground": "#ffe9dc", destructive: "#ff8a90" }),
  },
  // Deep green and gold.
  dusk: {
    light: palette({ background: "#f3f5ee", foreground: "#12312a", muted: "#e3eade", "muted-foreground": "#55695f", border: "#cddaca", input: "#aabfae", primary: "#12463a", "primary-foreground": "#fdf6df", accent: "#e2b553", "accent-foreground": "#12312a", destructive: "#a8321e" }),
    dark: palette({ background: "#0c1d19", foreground: "#eef4e8", muted: "#152b25", "muted-foreground": "#a3b8ac", border: "#25413a", input: "#35564c", primary: "#e2b553", "primary-foreground": "#10231c", accent: "#1d463a", "accent-foreground": "#f3f7dd", destructive: "#ff8674" }),
  },
} as const satisfies Record<string, { light: Palette; dark: Palette }>;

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
 * Colours that are already dark come back as they are, and a ready palette has
 * dark colours of its own, drawn by hand.
 */
export function storefrontDarkPalette(colors: StorefrontThemeColors): StorefrontThemeColors {
  if (storefrontThemeColorsAreDark(colors)) return { ...colors };
  const ready = STOREFRONT_THEME_PALETTE_KEYS.find((key) => STOREFRONT_THEME_COLOR_KEYS.every((color) => STOREFRONT_THEME_PALETTES[key].light[color] === colors[color]));
  if (ready) return { ...STOREFRONT_THEME_PALETTES[ready].dark };
  const mix = storefrontThemeMix;
  const paper = colors.background;
  const background = deepened(colors.foreground, 0.008);
  const muted = mix(background, paper, 0.1);
  const neutralAction = storefrontThemeLuminance(colors.primary) < 0.1 && storefrontThemeChroma(colors.primary) <= STOREFRONT_THEME_MAX_MUTED_CHROMA;
  const lift = (color: string) => storefrontThemeReadableOn(color, [background, muted], "#ffffff");
  const coloured = neutralAction ? null : lift(colors.primary);
  const accent = mix(background, coloured ?? paper, coloured ? 0.2 : 0.14);
  const foreground = storefrontThemeReadableOn(mix(paper, background, 0.06), [background, muted, accent], "#ffffff");
  const primary = coloured ?? foreground;
  let mutedForeground = storefrontThemeReadableOn(mix(foreground, background, 0.38), [background, muted], foreground);
  if (storefrontThemeChroma(mutedForeground) > STOREFRONT_THEME_MAX_MUTED_CHROMA) mutedForeground = storefrontThemeReadableOn("#9c9c9c", [background, muted], "#ffffff");
  // An alert draws the error colour on its own 10% tint (`bg-destructive/10`, over the page or a panel): it reads there too.
  const panels = [background, muted, mix(background, muted, 0.4)];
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
  const input = fieldBorder(mix(background, paper, 0.24), [background, muted], paper);
  return {
    background, foreground,
    primary, "primary-foreground": background,
    muted, "muted-foreground": mutedForeground,
    accent, "accent-foreground": foreground,
    destructive,
    border: mix(background, paper, 0.16), input,
  };
}

// ─── Schema ───────────────────────────────────────────────────────────────

const hexColorSchema = z.string().regex(/^#[0-9a-f]{6}$/, "Use a #rrggbb colour.");

/** One colour set: the 11 colour tokens (the focus ring is made from them, never stored). `colors` and `darkColors` are each one. */
export const storefrontThemeColorsSchema = z.object(
  Object.fromEntries(STOREFRONT_THEME_COLOR_KEYS.map((key) => [key, hexColorSchema])) as Record<
    StorefrontThemeColorKey,
    typeof hexColorSchema
  >,
).strict();

/**
 * The tokens with this colour set schema (the API passes it named, so its
 * contract states the 11 colours once for `colors` and `darkColors`).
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
  titles: z.enum(STOREFRONT_TITLES),
  titleSide: z.enum(STOREFRONT_TITLE_SIDES),
  /** Latin titles, menu names and buttons in capitals. */
  capitals: z.boolean(),
  radius: z.enum(STOREFRONT_THEME_RADII),
  room: z.enum(STOREFRONT_ROOM_IDS),
  buttonShape: z.enum(STOREFRONT_BUTTON_SHAPES),
  buttonEffect: z.enum(STOREFRONT_BUTTON_EFFECTS),
  secondButton: z.enum(STOREFRONT_SECOND_BUTTONS),
  across: z.union([z.literal(3), z.literal(4), z.literal(5), z.literal(6)]),
  acrossPhone: z.union([z.literal(1), z.literal(2)]),
  gap: z.enum(STOREFRONT_GAP_IDS),
  imageRatio: z.enum(STOREFRONT_IMAGE_RATIOS),
  photoFit: z.enum(STOREFRONT_PHOTO_FITS),
  photoGround: z.enum(STOREFRONT_PHOTO_GROUNDS),
  /** The sign of the cart, wherever it stands; absent, a bag. */
  cartSign: z.enum(STOREFRONT_CART_SIGNS).optional(),
  /** How heavy the icons' lines are, all of them; absent, `normal`. */
  iconLine: z.enum(STOREFRONT_ICON_LINE_IDS).optional(),
  headerTone: z.enum(STOREFRONT_HEADER_TONES),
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
 * scheme and switch stay; a look that is dark by itself keeps its dark colours.
 * Dark colours the merchant edited stay too; ones made from the old
 * colours are made again from the look's, so dark pages follow the new look.
 */
export function storefrontTokensKeepingColorScheme<Tokens extends SchemeTokens>(look: Tokens, current: SchemeTokens | null): Tokens {
  if (!current) return look;
  // A dark look opens dark; the buyers' switch and their device's choice are the merchant's, on it as on any other.
  if (storefrontThemeShowsDarkColors(look)) return { ...look, ...(current.colorScheme === "system" ? { colorScheme: "system" } : {}), colorSchemeToggle: look.colorSchemeToggle || current.colorSchemeToggle };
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
    "theme-card-ground": storefrontPhotoGround(colors),
    "theme-page-ground": photoPage(colors),
    ...Object.fromEntries(storefrontTints(colors).map((tint, at) => [`theme-tint-${at + 1}`, tint])),
    "theme-card-lift": photoLift([storefrontPhotoGround(colors)]),
    "theme-page-lift": photoLift([photoPage(colors)]),
    "theme-tint-lift": photoLift(storefrontTints(colors)),
    // What lies on the page: white on a light one, a step lighter on a dark one.
    card: storefrontCardSurface(colors),
    // Under a photo that has no ground of its own in a box: a breath under its white, so that a studio's near-white goes into it.
    "card-photo": dark ? storefrontPhotoGround(colors) : groundForPhotos(storefrontThemeMix(storefrontCardSurface(colors), colors.foreground, 0.035)),
    // Its edge: a line where nothing else tells it from the page.
    "card-line": dark || storefrontThemeContrast(colors.background, "#ffffff") < 1.04 ? colors.border : "transparent",
    // The button's colour where it is written as text.
    "primary-text": storefrontThemeReadableOn(colors.primary, [colors.background, storefrontCardSurface(colors), colors.muted], colors.foreground),
    // The button held down, and the layer that slides over it.
    "primary-held": buttonShade(colors, 0.26),
    "primary-layer": storefrontThemeLuminance(colors.primary) < 0.02 ? colors.accent : colors.foreground,
    "primary-layer-foreground": storefrontThemeLuminance(colors.primary) < 0.02 ? colors["accent-foreground"] : colors.background,
    "theme-success": statusColor("success", colors),
    "theme-warning": statusColor("warning", colors),
    // The ink surface (a dark footer): the darker of text and page, as the
    // dark header tone takes it, with the other on it (an AA pair either way).
    "theme-ink": dark ? colors.background : colors.foreground,
    "theme-ink-foreground": dark ? colors.foreground : colors.background,
    // The default look's hovers, made so their words keep 4.5:1: a filled button's under its own words, an
    // outlined one's tint under the action colour, on the page.
    "primary-hover": buttonShade(colors, 0.13),
    "primary-soft-hover": storefrontThemeHoverSurface([colors.background], [storefrontThemeReadableOn(colors.primary, [colors.background, storefrontCardSurface(colors), colors.muted], colors.foreground)]),
    // A link's hover: the action colour toward the page, so it shows, then back toward the ink until it reads 4.5:1.
    "primary-link-hover": storefrontThemeReadableOn(storefrontThemeMix(colors.primary, colors.background, 0.25), [colors.background], colors.foreground),
  };
}

/** The main button a step darker (a nearly black one lighter), never so far that its words stop reading on it. */
function buttonShade(colors: Pick<StorefrontThemeColors, "primary" | "primary-foreground">, share: number): string {
  const toward = storefrontThemeLuminance(colors.primary) < 0.03 ? "#ffffff" : "#000000";
  for (let part = share; part > 0; part -= 0.02) {
    const shade = storefrontThemeMix(colors.primary, toward, part);
    if (storefrontThemeContrast(colors["primary-foreground"], shade) >= STOREFRONT_THEME_MIN_CONTRAST) return shade;
  }
  return colors.primary;
}

/** The surface of a card, a sheet or a field on this page. */
export function storefrontCardSurface(colors: Pick<StorefrontThemeColors, "background" | "foreground">): string {
  return storefrontThemeColorsAreDark(colors) ? storefrontThemeMix(colors.background, colors.foreground, 0.055) : "#ffffff";
}

/** How far the light under photos on a dark page is turned down from the palette's own white: calm beside the page, and a photo loses no light that anybody misses. */
const PHOTO_LIGHT_ON_DARK = 0.05;

/**
 * How far from white (CIE76) the ground under a photo may stand. Of photo and ground the darker shows, so whatever a
 * page is coloured, a white shoe takes on no more than this of it.
 */
export const STOREFRONT_PHOTO_GROUND_MAX_DISTANCE = 9;
/** On a dark page, where nothing round it needs its tone, nearer still: the red of a bright orange stays whole. */
const DARK_PHOTO_GROUND_MAX_DISTANCE = 7;

/** The lightest ground: a breath darker than a studio's near-white, which so goes into it. */
const PALEST_PHOTO_GROUND = "#f5f5f5";

/**
 * Of photo and ground the darker shows, in red, green and blue each by itself: where a ground is lighter in one of them
 * than a studio's off-white (#f1f1f1 to #fbfbfb), as a white page or a pale rose is, that photo would stand on it as a
 * faint box. There it gets a breath of light: the box is gone, and the thing hardly changes.
 */
const photoLift = (grounds: readonly string[]) =>
  grounds.some((ground) => [1, 3, 5].some((at) => Number.parseInt(ground.slice(at, at + 2), 16) > 0xf5)) ? "brightness(1.035)" : "none";

/** This colour as a ground for photos: itself, or as much paler as they need. */
function groundForPhotos(color: string, most = STOREFRONT_PHOTO_GROUND_MAX_DISTANCE): string {
  for (let step = 0; step < 20; step += 1) {
    const ground = storefrontThemeMix(color, PALEST_PHOTO_GROUND, step / 20);
    if (storefrontThemeColorDistance(ground, "#ffffff") <= most) return ground;
  }
  return PALEST_PHOTO_GROUND;
}

/** What a photo of a thing lies on where the theme gives it a ground: the page's soft one, or on a dark page one even light grey. */
export function storefrontPhotoGround(colors: Pick<StorefrontThemeColors, "background" | "foreground" | "muted">): string {
  return storefrontThemeColorsAreDark(colors)
    ? groundForPhotos(storefrontThemeMix(colors.foreground, "#000000", PHOTO_LIGHT_ON_DARK), DARK_PHOTO_GROUND_MAX_DISTANCE)
    : groundForPhotos(colors.muted);
}

/** Where the theme gives it none: the page itself, as long as photos keep their colours on it. */
function photoPage(colors: Pick<StorefrontThemeColors, "background" | "foreground" | "muted">): string {
  return storefrontThemeColorsAreDark(colors) ? storefrontPhotoGround(colors) : groundForPhotos(colors.background);
}

function oklchHex(lightness: number, chroma: number, hue: number): string {
  const [a, b] = [chroma * Math.cos((hue * Math.PI) / 180), chroma * Math.sin((hue * Math.PI) / 180)];
  const [l, m, s] = [lightness + 0.3963377774 * a + 0.2158037573 * b, lightness - 0.1055613458 * a - 0.0638541728 * b, lightness - 0.0894841775 * a - 1.291485548 * b].map((part) => part ** 3) as [number, number, number];
  const linear = [4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s, -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s, -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s];
  return `#${linear.map((part) => {
    const value = Math.min(1, Math.max(0, part));
    return Math.round(255 * (value <= 0.0031308 ? 12.92 * value : 1.055 * value ** (1 / 2.4) - 0.055)).toString(16).padStart(2, "0");
  }).join("")}`;
}

/**
 * Five quiet colours for "each on a colour of its own": the accent's and the four round it, all as light as each other,
 * and so light that a white shoe on one is still white.
 */
export function storefrontTints(colors: Pick<StorefrontThemeColors, "background" | "foreground" | "accent">): string[] {
  const [, a, b] = storefrontThemeLab(colors.accent);
  const start = Math.hypot(a, b) < 6 ? 75 : (Math.atan2(b, a) * 180) / Math.PI;
  const dark = storefrontThemeColorsAreDark(colors);
  return [0, 288, 72, 144, 216].map((turn) => groundForPhotos(oklchHex(dark ? 0.9 : 0.932, dark ? 0.035 : 0.03, (start + turn + 360) % 360)));
}

/** A status colour that reads (4.5:1) as text on every surface of a colour set, and on its own 10% tint there. */
function statusColor(status: keyof typeof STOREFRONT_STATUS_COLORS, colors: StorefrontThemeColors): string {
  const color = STOREFRONT_STATUS_COLORS[status][storefrontThemeColorsAreDark(colors) ? "dark" : "light"];
  const surfaces = [colors.background, colors.muted, storefrontCardSurface(colors)];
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

/** The frame a theme's photos stand in: its own choice, or a square until a page's photos decide (photo-frame.ts). */
export function storefrontThemePhotoFrame(tokens: { imageRatio: StorefrontImageRatio }): StorefrontPhotoFrame {
  return tokens.imageRatio === "auto" ? "square" : tokens.imageRatio;
}

/**
 * CSS custom properties of what a theme chooses (the colours, not the dark
 * colours): only constants and validated hex colours. What no theme changes
 * (line heights, controls, motion) is written once, in the
 * storefront's styles/theme-foundation.css.
 */
export function buildStorefrontTokenCss(tokens: StorefrontThemeTokens): Record<string, string> {
  const type: StorefrontTypePairingSpec = STOREFRONT_TYPE_PAIRING_SPECS[tokens.typography];
  const corners = STOREFRONT_CORNERS[tokens.radius];
  const [room, gap] = [STOREFRONT_ROOMS[tokens.room], STOREFRONT_GAPS[tokens.gap]];
  const rem = (px: number) => px === 0 ? "0px" : `${px / 16}rem`;
  const widths = ["phone", "tablet", "desktop"] as const;
  const button = STOREFRONT_BUTTON_CORNERS[tokens.buttonShape];
  return {
    ...buildStorefrontColorCss(tokens.colors, tokens.headerTone),
    "theme-font-heading": storefrontFontStack(type.heading, type.bangla),
    "theme-font-body": storefrontFontStack(type.text),
    "theme-heading-weight": String(type.headingWeight[0]),
    "theme-heading-weight-bangla": String(type.headingWeight[1]),
    "theme-heading-tracking": `${tokens.capitals ? 0.02 : type.headingTracking}em`,
    ...Object.fromEntries(Object.entries(STOREFRONT_TITLE_SIZES[tokens.titles]).map(([role, size]) => [`theme-text-${role}`, storefrontFluidSize(size)])),
    "theme-caps": tokens.capitals ? "uppercase" : "none",
    "theme-caps-on": tokens.capitals ? "1" : "0",
    "theme-caps-tracking": tokens.capitals ? "0.07em" : "0em",
    radius: rem(corners.control),
    "theme-card-radius": rem(corners.card),
    "theme-sheet-radius": rem(corners.sheet),
    "theme-button-radius": button === 9999 ? "9999px" : rem(button),
    ...Object.fromEntries(widths.flatMap((width, at) => [
      [`theme-gutter-${width}`, rem(room.margin[at]!)],
      // Across and down, each a length of its own: an app's stylesheet may reckon with either.
      [`theme-grid-gap-${width}`, rem(gap[at]![0])],
      [`theme-grid-row-gap-${width}`, rem(gap[at]![1])],
    ])),
    "theme-container-width": rem(STOREFRONT_PAGE_WIDTH_PX),
    "theme-section-gap-phone": rem(room.section[0]),
    "theme-section-gap-desktop": rem(room.section[1]),
    "theme-title-gap-phone": rem(room.title[0]),
    "theme-title-gap-desktop": rem(room.title[1]),
    "theme-image-ratio": STOREFRONT_PHOTO_FRAME_CSS[storefrontThemePhotoFrame(tokens)],
    "theme-rating": STOREFRONT_RATING_COLOR,
    "theme-icon-line": `${STOREFRONT_ICON_LINES[tokens.iconLine ?? "normal"]}px`,
  };
}
