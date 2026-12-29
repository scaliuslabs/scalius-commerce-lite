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
import { STOREFRONT_IMAGE_RATIOS, STOREFRONT_PHOTO_FRAME_CSS, type StorefrontImageRatio, type StorefrontPhotoFrame } from "./photo-frame";

/**
 * The rating colour: the amber every reference paints its stars and review
 * bars in. Decorative (a rating always carries its number in text), so it is
 * one constant token rather than a merchant colour.
 */
export const STOREFRONT_RATING_COLOR = "#f59e0b";

/**
 * The four pairs of lettering, by the merchant's word: a heading face and a
 * text face chosen together. Every family is under the SIL Open Font Licence
 * and served by the storefront itself; see STOREFRONT_FONTS.
 */
export const STOREFRONT_TYPE_PAIRINGS = ["plain", "modern", "book", "poster"] as const;
/** The one choice of corners (STOREFRONT_CORNERS); `round` has pill buttons. */
export const STOREFRONT_THEME_RADII = ["sharp", "soft", "round"] as const;
/** How products stand together (STOREFRONT_GRIDS): the page's margin, the gaps, the card's edge and ground, and how many are across. */
export const STOREFRONT_GRID_IDS = ["shelf", "basket", "rows", "menu", "wall", "gallery"] as const;
/** The merchant's word for the size of a card: one more or one fewer across on a computer; a phone stays as it is. */
export const STOREFRONT_CARD_SIZES = ["small", "normal", "large"] as const;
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
export type StorefrontGridId = (typeof STOREFRONT_GRID_IDS)[number];
export type StorefrontCardSize = (typeof STOREFRONT_CARD_SIZES)[number];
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
  banner: { size: [32, 48], line: [1.1, 1.35], face: "heading", weight: "pair" },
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
  /** Facts, helper lines, rows of links, the law. */
  small: { size: [14, 14], line: [1.45, 1.55], face: "text", weight: 400 },
  /** The name on a card: as small, set tighter. */
  name: { size: [14, 14], line: [1.35, 1.45], face: "text", weight: 400 },
  /** The badge on a photo and the cart's count, nothing else: whatever one must read is 14 or more. On a Bangla page it is 14 too. */
  badge: { size: [12, 12], line: [1.35, 1.35], face: "text", weight: 600 },
} as const satisfies Record<string, StorefrontTypeRole>;
export type StorefrontTypeRoleId = keyof typeof STOREFRONT_TYPE_ROLES;
/** The banner of the `poster` pair. */
export const STOREFRONT_POSTER_BANNER = [36, 56] as const;
/** The smallest text of a Bangla page. */
export const STOREFRONT_BANGLA_MIN_TEXT = 14;
/** A product name with more letters than this takes the `product-long` size. */
export const STOREFRONT_LONG_NAME = 60;

/** The steps of space, in px. Nothing between them, nothing past them. */
export const STOREFRONT_SPACE_STEPS = [4, 8, 12, 16, 20, 24, 32, 48, 64] as const;

/**
 * Space by what stands on its two sides, in px on a phone and from 1024 wide.
 * The rule behind it: a gap inside a group is at most half the gap around it.
 * `section` and `page` are the theme's (its `grid`).
 */
export const STOREFRONT_GAPS = {
  /** Name to price; a helper line to its field. */
  tie: [4, 4],
  /** Icon to its word; price to old price; label to its control. */
  pair: [8, 8],
  /** Field to field; a row of chips to what stands above and below it. */
  field: [12, 12],
  /** One group to the next, in a form or among options. */
  group: [20, 24],
  /** A section's title to its content. */
  title: [12, 16],
  /** A box to what it holds. */
  inside: [12, 16],
  /** The last content to the footer. */
  end: [32, 48],
} as const satisfies Record<string, readonly [phone: number, computer: number]>;

/** The heights of what is pressed, in px. It may look smaller than it takes a press on: STOREFRONT_PRESS_AREA. */
export const STOREFRONT_CONTROLS = {
  /** The one main button of a page or a sheet. */
  "control-main": 48,
  /** Every control on a touch screen, the search field, header icons, option values; fields on a computer. */
  control: 44,
  /** With a mouse only: chips, sort, filter boxes, small buttons. */
  "control-small": 36,
  /** A checkout field: its label (14) stands at the top from the start, its value (16) under it. */
  "control-form": 56,
} as const;

/** What takes the press, in px each way: a control that looks smaller grows this far into the gaps round it (CSS: `press-area`). */
export const STOREFRONT_PRESS_AREA = 48;

/** `min` at 400px of page width, `max` from 1024px, growing evenly between. */
export function storefrontFluidSize([min, max]: readonly [number, number]): string {
  if (min === max) return `${min / 16}rem`;
  const slope = (max - min) / (1024 - 400);
  const round = (value: number) => Math.round(value * 1000) / 1000;
  return `clamp(${min / 16}rem, ${round((min - slope * 400) / 16)}rem + ${round(slope * 100)}vw, ${max / 16}rem)`;
}

/** Motion in ms, on one curve: a press (fast), colours, photos and a sheet leaving (base), a sheet coming (slow). Reduced motion turns all off. */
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

/** One choice, three corners in px: a control, a card and what floats (a sheet, a menu, a dialog); `round` has pill buttons. */
export const STOREFRONT_CORNERS = {
  sharp: { control: 0, card: 0, sheet: 0, pill: false },
  soft: { control: 6, card: 8, sheet: 12, pill: false },
  round: { control: 10, card: 14, sheet: 20, pill: true },
} as const satisfies Record<StorefrontThemeRadius, { control: number; card: number; sheet: number; pill: boolean }>;

/** A box in a box: its corner is the outer one less the space between them, never under 0 (CSS: `rounded-inside`). */
export function storefrontInnerCorner(outer: number, padding: number): number {
  return Math.max(0, outer - padding);
}

/** The page's widest, its margins included; a `menu` is a narrower page. */
export const STOREFRONT_PAGE_WIDTH_PX = 1440;

// ─── The grid ─────────────────────────────────────────────────────────────

/** Columns from a width of the grid's own container on, in px. */
export type StorefrontGridStep = readonly [from: number, across: number];

export interface StorefrontGridSpec {
  /** The page's widest in px, its margins included. */
  page: number;
  /** The page's margin: phone, from 640, from 1024. */
  margin: readonly [phone: number, tablet: number, computer: number];
  /** Between cards, across and down, at the same three widths. */
  gap: readonly [phone: readonly [number, number], tablet: readonly [number, number], computer: readonly [number, number]];
  /** The space between two sections: phone, from 1024. */
  section: readonly [phone: number, computer: number];
  /** A line round every card, a line between two rows, or nothing. */
  edge: "box" | "between" | "none";
  /** A card's inside, round its words: at the sides, above and below. */
  inside: readonly [sides: number, above: number, below: number];
  /** What a photo lies on. */
  ground: "page" | "panel";
  /** Across by the width of the grid itself (its container), so a grid beside filters simply has fewer. */
  across: readonly StorefrontGridStep[];
  /** Whether the merchant's card size changes `across` on a computer. */
  sized: boolean;
  /** The grid runs to the edges of the screen, past the page's margin. */
  bleed: boolean;
  /** The frames an `auto` photo shape may choose from (photo-frame.ts); its first where no photo decides. */
  frames: readonly [StorefrontPhotoFrame, ...StorefrontPhotoFrame[]];
}

/**
 * The six ways products stand. The widths where `across` steps are those of
 * a page 640, 960 and 1280 wide less its margins; the page itself is never
 * wider than STOREFRONT_PAGE_WIDTH_PX, so a wider screen never makes a card
 * smaller.
 */
export const STOREFRONT_GRIDS = {
  /** Many goods, seen by photo and price. */
  shelf: {
    page: STOREFRONT_PAGE_WIDTH_PX, margin: [12, 24, 32], gap: [[8, 8], [12, 12], [16, 16]], section: [32, 48], edge: "box", inside: [10, 8, 10], ground: "page",
    across: [[0, 2], [592, 3], [912, 4], [1216, 5]], sized: true, bleed: false, frames: ["square"],
  },
  /** The same goods every week: small cards, many across. */
  basket: {
    page: STOREFRONT_PAGE_WIDTH_PX, margin: [12, 24, 32], gap: [[8, 8], [12, 12], [12, 12]], section: [32, 48], edge: "box", inside: [10, 8, 10], ground: "page",
    across: [[0, 2], [592, 4], [912, 5], [1216, 6]], sized: true, bleed: false, frames: ["landscape"],
  },
  /** Goods told apart by facts: the photo beside the words. */
  rows: {
    page: STOREFRONT_PAGE_WIDTH_PX, margin: [12, 24, 32], gap: [[0, 0], [0, 0], [0, 0]], section: [32, 48], edge: "between", inside: [0, 12, 12], ground: "page",
    across: [[0, 1]], sized: false, bleed: false, frames: ["square"],
  },
  /** A short list read like a menu: words left, a small photo right. */
  menu: {
    page: 1104, margin: [16, 24, 32], gap: [[0, 0], [24, 0], [24, 0]], section: [32, 48], edge: "between", inside: [0, 12, 12], ground: "panel",
    across: [[0, 1], [800, 2]], sized: false, bleed: false, frames: ["square"],
  },
  /** Goods chosen by looks: photo to photo, edge to edge. */
  wall: {
    page: STOREFRONT_PAGE_WIDTH_PX, margin: [16, 24, 32], gap: [[2, 2], [2, 2], [2, 2]], section: [32, 64], edge: "none", inside: [12, 8, 20], ground: "panel",
    across: [[0, 2], [640, 3], [960, 4], [1600, 5]], sized: true, bleed: true, frames: ["phone", "square"],
  },
  /** Few, dear things with room around them. */
  gallery: {
    page: STOREFRONT_PAGE_WIDTH_PX, margin: [16, 24, 32], gap: [[12, 24], [16, 32], [24, 48]], section: [32, 64], edge: "none", inside: [0, 12, 0], ground: "panel",
    across: [[0, 2], [912, 3]], sized: true, bleed: false, frames: ["square", "landscape"],
  },
} as const satisfies Record<StorefrontGridId, StorefrontGridSpec>;

/** From this width of its container on, a grid follows the merchant's card size. */
const CARD_SIZE_FROM = 912;

/** The columns of a grid with the merchant's card size. */
export function storefrontGridAcross(grid: StorefrontGridId, size: StorefrontCardSize): readonly StorefrontGridStep[] {
  const spec: StorefrontGridSpec = STOREFRONT_GRIDS[grid];
  const change = !spec.sized || size === "normal" ? 0 : size === "small" ? 1 : -1;
  return change === 0 ? spec.across : spec.across.map(([from, across]) => [from, from >= CARD_SIZE_FROM ? Math.max(2, across + change) : across] as const);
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
} as const satisfies Record<string, { family: string; bangla: boolean; fallback: string }>;
export type StorefrontFontKey = keyof typeof STOREFRONT_FONTS;
/** The family Bangla is set in where a pair's own holds none. */
export const STOREFRONT_BANGLA_FONT = "hind-siliguri" satisfies StorefrontFontKey;

export interface StorefrontTypePairingSpec {
  heading: StorefrontFontKey;
  text: StorefrontFontKey;
  /** The heading face's one weight, in Latin and in Bangla. */
  headingWeight: readonly [latin: number, bangla: number];
  /** Between the heading's Latin letters, in em; Bangla has none. */
  headingTracking: number;
}

export const STOREFRONT_TYPE_PAIRING_SPECS = {
  plain: { heading: "hind-siliguri", text: "hind-siliguri", headingWeight: [600, 600], headingTracking: 0 },
  modern: { heading: "figtree", text: "figtree", headingWeight: [500, 600], headingTracking: -0.01 },
  book: { heading: "tiro-bangla", text: "hind-siliguri", headingWeight: [400, 400], headingTracking: 0 },
  poster: { heading: "anek-bangla", text: "hind-siliguri", headingWeight: [800, 800], headingTracking: -0.01 },
} as const satisfies Record<StorefrontTypePairing, StorefrontTypePairingSpec>;

/** The families a pair draws with, its heading first. */
export function storefrontPairingFonts(pairing: StorefrontTypePairing): StorefrontFontKey[] {
  const { heading, text } = STOREFRONT_TYPE_PAIRING_SPECS[pairing];
  return [...new Set<StorefrontFontKey>([heading, text, ...(STOREFRONT_FONTS[heading].bangla && STOREFRONT_FONTS[text].bangla ? [] : [STOREFRONT_BANGLA_FONT as StorefrontFontKey])])];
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

/** A face, then the one its Bangla is set in, the Taka sign, the device's Bengali and the measured fallback. */
export function storefrontFontStack(font: StorefrontFontKey): string {
  const { family, bangla, fallback } = STOREFRONT_FONTS[font];
  const bengali = bangla ? "" : `"${STOREFRONT_FONTS[STOREFRONT_BANGLA_FONT].family}", `;
  return `"${family}", ${bengali}"${STOREFRONT_TAKA_FONT}", "${STOREFRONT_BENGALI_SYSTEM_FONT}", ${fallback}`;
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
 * taken toward the ink until it shows (3:1) against the page.
 * A border that already shows comes back as it is.
 */
export function storefrontThemeFieldBorder(colors: Pick<StorefrontThemeColors, "input" | "background" | "foreground">): string {
  return fieldBorder(colors.input, [colors.background], colors.foreground);
}

/**
 * The colours of each style (templates.ts `STOREFRONT_STYLES`), and the
 * ready-made colours the theme editor offers: ink, one restrained action
 * colour, neutrals tinted toward the palette's hue, and the error colour,
 * never close to the action colour. Each passes every AA pair of every block
 * and the helper-vs-error rule, in light and in dark (tested).
 */
export const STOREFRONT_THEME_PALETTES = {
  // Department. A white shelf, charcoal ink and buttons, sand under the goods.
  ink: palette({
    background: "#ffffff", foreground: "#1d1c1a",
    primary: "#1d1c1a", "primary-foreground": "#fbfaf7",
    muted: "#f1eee8", "muted-foreground": "#5d5850",
    accent: "#e9e3d8", "accent-foreground": "#1d1c1a",
    destructive: "#b42318",
    border: "#e5e0d6", input: "#d3ccbf",
  }),
  // Department. Leaf green for buying, a breath of it under the produce.
  grocer: palette({
    background: "#ffffff", foreground: "#15231b",
    primary: "#0b7a3e", "primary-foreground": "#ffffff",
    muted: "#f1f6f1", "muted-foreground": "#4b5a51",
    accent: "#e3f4e6", "accent-foreground": "#0b4f2a",
    destructive: "#c0262d",
    border: "#dde8de", input: "#c6d6c8",
  }),
  // Department. A dark header over cool grey, one blue that means "press here".
  signal: palette({
    background: "#ffffff", foreground: "#10151d",
    primary: "#1450c4", "primary-foreground": "#ffffff",
    muted: "#f1f3f6", "muted-foreground": "#525c69",
    accent: "#dfe8fb", "accent-foreground": "#0f3a8c",
    destructive: "#b3261e",
    border: "#dfe3e9", input: "#c5ccd6",
  }),
  // Boutique. Linen page, espresso ink, no colour at all.
  linen: palette({
    background: "#f6f4ef", foreground: "#242220",
    primary: "#242220", "primary-foreground": "#f6f4ef",
    muted: "#ebe7df", "muted-foreground": "#5a554d",
    accent: "#e3ddd2", "accent-foreground": "#242220",
    destructive: "#9b1c1c",
    border: "#d9d3c7", input: "#c9c1b3",
  }),
  // Boutique. Black type on white, blush on surfaces and never on words.
  blush: palette({
    background: "#ffffff", foreground: "#1f191b",
    primary: "#1f191b", "primary-foreground": "#ffffff",
    muted: "#faf0ef", "muted-foreground": "#665b5d",
    accent: "#f6dcdb", "accent-foreground": "#5c1f2a",
    destructive: "#b4232c",
    border: "#efe0df", input: "#e2cfcd",
  }),
  // Boutique. Hand-made paper, umber ink, a deep alta red for buying: the sale red is brighter, so the two never mix.
  loom: palette({
    background: "#faf6ef", foreground: "#2a2018",
    primary: "#6e1f22", "primary-foreground": "#fffdf8",
    muted: "#f2eadd", "muted-foreground": "#665646",
    accent: "#ecdfc9", "accent-foreground": "#4a2c14",
    destructive: "#b3261e",
    border: "#e2d5bf", input: "#d2c2a6",
  }),
  // Boutique. Layered near-blacks with a warm white ink and white buttons.
  midnight: palette({
    background: "#0f0e0d", foreground: "#f3f0ea",
    primary: "#f3f0ea", "primary-foreground": "#0f0e0d",
    muted: "#1f1d1b", "muted-foreground": "#aaa49b",
    accent: "#2a2724", "accent-foreground": "#f3f0ea",
    // Error text sits on the dark page, so the red must be light.
    destructive: "#f08a80",
    border: "#2d2a27", input: "#3a3733",
  }),
  // One product. A quiet sheet of paper and a bottle-green order button.
  paper: palette({
    background: "#fdfcf9", foreground: "#1d211f",
    primary: "#175443", "primary-foreground": "#ffffff",
    muted: "#f2f0e8", "muted-foreground": "#575c57",
    accent: "#dfe9e2", "accent-foreground": "#123f33",
    destructive: "#b42318",
    border: "#e4e1d6", input: "#cdcabd",
  }),
  // One product. Black on white over one loud yellow.
  bold: palette({
    background: "#ffffff", foreground: "#141414",
    primary: "#141414", "primary-foreground": "#ffffff",
    muted: "#fff6cf", "muted-foreground": "#55503d",
    accent: "#ffdd33", "accent-foreground": "#141414",
    destructive: "#b3180f",
    border: "#e8e2c8", input: "#cfc7a4",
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
  const input = fieldBorder(mix(background, paper, 0.24), [background], paper);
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
  radius: z.enum(STOREFRONT_THEME_RADII),
  grid: z.enum(STOREFRONT_GRID_IDS),
  cardSize: z.enum(STOREFRONT_CARD_SIZES),
  imageRatio: z.enum(STOREFRONT_IMAGE_RATIOS),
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
    // outlined one's tint under the action colour, on the page.
    "primary-hover": storefrontThemeHoverSurface([colors.primary], [colors["primary-foreground"]]),
    "primary-soft-hover": storefrontThemeHoverSurface([colors.background], [colors.primary]),
    // A link's hover: the action colour toward the page, so it shows, then back toward the ink until it reads 4.5:1.
    "primary-link-hover": storefrontThemeReadableOn(storefrontThemeMix(colors.primary, colors.background, 0.25), [colors.background], colors.foreground),
  };
}

/** A status colour that reads (4.5:1) as text on every surface of a colour set, and on its own 10% tint there. */
function statusColor(status: keyof typeof STOREFRONT_STATUS_COLORS, colors: StorefrontThemeColors): string {
  const color = STOREFRONT_STATUS_COLORS[status][storefrontThemeColorsAreDark(colors) ? "dark" : "light"];
  const surfaces = [colors.background, colors.muted];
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

/** The frame a theme's photos stand in: its own choice, or the first its grid allows until a page's photos decide (photo-frame.ts). */
export function storefrontThemePhotoFrame(tokens: { grid: StorefrontGridId; imageRatio: StorefrontImageRatio }): StorefrontPhotoFrame {
  return tokens.imageRatio === "auto" ? STOREFRONT_GRIDS[tokens.grid].frames[0] : tokens.imageRatio;
}

/**
 * CSS custom properties of what a theme chooses (the colours, not the dark
 * colours): only constants and validated hex colours. What no theme changes
 * (sizes, line heights, gaps, controls, motion) is written once, in the
 * storefront's styles/theme-foundation.css.
 */
export function buildStorefrontTokenCss(tokens: StorefrontThemeTokens): Record<string, string> {
  const type = STOREFRONT_TYPE_PAIRING_SPECS[tokens.typography];
  const corners = STOREFRONT_CORNERS[tokens.radius];
  const grid: StorefrontGridSpec = STOREFRONT_GRIDS[tokens.grid];
  const rem = (px: number) => px === 0 ? "0px" : `${px / 16}rem`;
  const { "theme-ink": _ink, "theme-ink-foreground": _inkForeground, ...colors } = buildStorefrontColorCss(tokens.colors, tokens.headerTone);
  const widths = ["phone", "tablet", "desktop"] as const;
  return {
    ...colors,
    "theme-font-heading": storefrontFontStack(type.heading),
    "theme-font-body": storefrontFontStack(type.text),
    "theme-heading-weight": String(type.headingWeight[0]),
    "theme-heading-weight-bangla": String(type.headingWeight[1]),
    "theme-heading-tracking": `${type.headingTracking}em`,
    ...(tokens.typography === "poster" ? { "theme-text-banner": storefrontFluidSize(STOREFRONT_POSTER_BANNER) } : {}),
    radius: rem(corners.control),
    "theme-card-radius": rem(corners.card),
    "theme-sheet-radius": rem(corners.sheet),
    "theme-button-radius": corners.pill ? "9999px" : rem(corners.control),
    ...Object.fromEntries(widths.flatMap((width, at) => [
      [`theme-gutter-${width}`, rem(grid.margin[at]!)],
      [`theme-grid-gap-${width}`, `${rem(grid.gap[at]![1])} ${rem(grid.gap[at]![0])}`],
    ])),
    "theme-container-width": rem(grid.page),
    "theme-section-gap-phone": rem(grid.section[0]),
    "theme-section-gap-desktop": rem(grid.section[1]),
    "theme-card-edge": grid.edge === "box" ? "1px solid var(--border)" : "0 solid transparent",
    "theme-card-inside": `${rem(grid.inside[1])} ${rem(grid.inside[0])} ${rem(grid.inside[2])}`,
    "theme-card-ground": grid.ground === "panel" ? "var(--muted)" : "var(--background)",
    "theme-image-ratio": STOREFRONT_PHOTO_FRAME_CSS[storefrontThemePhotoFrame(tokens)],
    "theme-rating": STOREFRONT_RATING_COLOR,
  };
}
