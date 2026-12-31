/**
 * Editing a theme's colours: a colour field, a ready-made palette, the one
 * brand colour, the header's colour, and the colours no field shows made from
 * them. Only the editor loads this; what a page needs to read a theme's
 * colours is in theme-settings.ts.
 */
import {
  STOREFRONT_THEME_MAX_MUTED_CHROMA,
  STOREFRONT_THEME_MIN_CONTRAST,
  STOREFRONT_THEME_MIN_MUTED_ERROR_DISTANCE,
  isStorefrontThemeHexColor,
  storefrontBrandPalette,
  storefrontThemeChroma,
  storefrontThemeColorDistance,
  storefrontThemeContrast,
  storefrontThemeFieldBorder,
  storefrontThemeLab,
  storefrontThemeLuminance,
  storefrontThemeMix,
  storefrontThemeShowsDarkColors,
  storefrontThemeColorsAreDark,
  storefrontDarkPalette,
  storefrontTemplateTheme,
  type StorefrontThemeColorSet,
  type StorefrontThemeColorKey,
  type StorefrontThemeDocument,
  type StorefrontThemeTokens,
  STOREFRONT_THEME_PALETTES,
  STOREFRONT_THEME_PALETTE_KEYS,
  storefrontTokensKeepingColorScheme,
  type StorefrontThemePaletteKey,
} from "@scalius/shared/storefront-theme";
import { sameFormValue } from "~/lib/form-values";
import { allThemeColorsValid, COLOR_ROLE_TOKEN, COLOR_ROLES, darkColorsFollowColors, themeContrastProblems, type ColorRole } from "./theme-settings";

/** What a page of the set looks like at a glance: the page, its soft ground, the words and the button. */
export const PALETTE_SAMPLE = ["background", "muted", "foreground", "primary"] as const satisfies readonly StorefrontThemeColorKey[];
/** Nearer than this in every one of them two sets are the same to the eye (CIE76). */
const TWIN_SETS = 8;

/**
 * The ready colour sets a merchant can tell apart on the pages his shop shows:
 * Studio's, Street's and Volt's are one black on white by day, and three by
 * night. Of sets that look the same the one in use stands there, else the first.
 */
export function tellableThemePalettes(tokens: Pick<StorefrontThemeTokens, "colorScheme" | "colorSchemeToggle">, current: StorefrontThemePaletteKey | null): StorefrontThemePaletteKey[] {
  const schemes = storefrontThemeShowsDarkColors(tokens) ? tokens.colorScheme === "dark" && !tokens.colorSchemeToggle ? ["dark"] as const : ["light", "dark"] as const : ["light"] as const;
  const twins = (one: StorefrontThemePaletteKey, other: StorefrontThemePaletteKey) => schemes.every((scheme) => PALETTE_SAMPLE.every((role) =>
    storefrontThemeColorDistance(STOREFRONT_THEME_PALETTES[one][scheme][role], STOREFRONT_THEME_PALETTES[other][scheme][role]) < TWIN_SETS));
  const kept: StorefrontThemePaletteKey[] = [];
  for (const key of STOREFRONT_THEME_PALETTE_KEYS) {
    const twin = kept.findIndex((each) => twins(each, key));
    if (twin < 0) kept.push(key);
    else if (key === current) kept[twin] = key;
  }
  return kept;
}

function hexChannels(hex: string): [number, number, number] {
  const value = Number.parseInt(hex.slice(1), 16);
  return [(value >> 16) & 255, (value >> 8) & 255, value & 255];
}

function channelsHex(channels: readonly number[]): string {
  return `#${channels.map((channel) => Math.min(255, Math.max(0, Math.round(channel))).toString(16).padStart(2, "0")).join("")}`;
}

/** The colours no field shows: made from the six fields (fitThemeColors). */
const SURFACE_TOKENS = ["muted", "border", "input"] as const satisfies readonly StorefrontThemeColorKey[];

/**
 * Where `color` sits on the line from `from` to `to` (0 at `from`, 1 at `to`,
 * negative beyond `from`), and what is left over off the line (a tint):
 * `from + weight * (to - from) + rest` is `color` again.
 */
function placeOnLine(color: string, from: string, to: string): { weight: number; rest: number[] } {
  const [c, a, b] = [hexChannels(color), hexChannels(from), hexChannels(to)];
  const span = b.map((channel, index) => channel - a[index]!);
  const length = span.reduce((sum, channel) => sum + channel * channel, 0);
  const weight = length === 0 ? 0 : span.reduce((sum, channel, index) => sum + channel * (c[index]! - a[index]!), 0) / length;
  return { weight, rest: c.map((channel, index) => channel - a[index]! - weight * span[index]!) };
}

/** A colour placed on another line the way `placeOnLine` measured it. */
function onLine(place: { weight: number; rest: readonly number[] }, from: string, to: string): string {
  const [a, b] = [hexChannels(from), hexChannels(to)];
  return channelsHex(a.map((channel, index) => channel + place.weight * (b[index]! - channel) + place.rest[index]!));
}

const reads = (text: string, surface: string) => storefrontThemeContrast(text, surface) >= STOREFRONT_THEME_MIN_CONTRAST;

/** `color` moved toward `toward` until every text reads on it (`color` itself when none has to). */
function untilRead(color: string, texts: readonly string[], toward: string): string {
  for (let step = 0; step <= 20; step += 1) {
    const candidate = storefrontThemeMix(color, toward, step / 20);
    if (texts.every((text) => reads(text, candidate))) return candidate;
  }
  return toward;
}

/** `color` moved toward `toward` until it reads on every surface; `toward` at worst. */
function readableOn(color: string, surfaces: readonly string[], toward: string): string {
  for (let step = 0; step <= 20; step += 1) {
    const candidate = storefrontThemeMix(color, toward, step / 20);
    if (surfaces.every((surface) => reads(candidate, surface))) return candidate;
  }
  return toward;
}

/** The grey as light as `color` (the same WCAG luminance, so the same contrast with everything). */
function greyLike(color: string): string {
  const luminance = storefrontThemeLuminance(color);
  const srgb = luminance <= 0.0031308 ? luminance * 12.92 : 1.055 * luminance ** (1 / 2.4) - 0.055;
  return channelsHex([srgb * 255, srgb * 255, srgb * 255]);
}

interface Swatch {
  hex: string;
  luminance: number;
  lab: readonly [number, number, number];
}

const swatch = (hex: string): Swatch => ({ hex, luminance: storefrontThemeLuminance(hex), lab: storefrontThemeLab(hex) });
const labDistance = (left: Swatch["lab"], right: Swatch["lab"]) => Math.hypot(left[0] - right[0], left[1] - right[1], left[2] - right[2]);
const readsLuminance = (text: number, surface: number) => (Math.max(text, surface) + 0.05) / (Math.min(text, surface) + 0.05) >= STOREFRONT_THEME_MIN_CONTRAST;

let swatches: { greys: Swatch[]; edge: Swatch[] } | null = null;
/**
 * The colours the error-colour search tries, made on first use: every grey,
 * and the faces of the sRGB cube at 32 steps an edge. Readability depends on
 * lightness alone, and at any lightness the most colourful colours (the
 * furthest from a grey) lie on the cube's faces, so the faces hold the best
 * answer there is.
 */
function searchSwatches(): { greys: Swatch[]; edge: Swatch[] } {
  if (swatches) return swatches;
  const greys = Array.from({ length: 256 }, (_, level) => swatch(channelsHex([level, level, level])));
  const edge = new Map<string, Swatch>();
  const step = (index: number) => (index * 255) / 32;
  for (let axis = 0; axis < 3; axis += 1) {
    for (const fixed of [0, 255]) {
      for (let first = 0; first <= 32; first += 1) {
        for (let second = 0; second <= 32; second += 1) {
          const free = [step(first), step(second)];
          const channels = [0, 1, 2].map((channel) => (channel === axis ? fixed : free.shift()!));
          const hex = channelsHex(channels);
          if (!edge.has(hex)) edge.set(hex, swatch(hex));
        }
      }
    }
  }
  swatches = { greys, edge: [...edge.values()] };
  return swatches;
}

/**
 * Lighter text and an error colour that both read and stand apart, when the
 * page leaves little room: the error colour nearest `preferred` (a red where
 * one works), lighter text staying `muted` if it can, else the readable grey
 * nearest it (the ends of the readable bands are the furthest from any
 * error colour, so only they are tried). Null when no pair exists.
 */
function errorApartFromMuted(muted: string, preferred: string, surfaces: readonly string[]): { muted: string; error: string } | null {
  const { greys, edge } = searchSwatches();
  const lights = surfaces.map(storefrontThemeLuminance);
  const readsOn = (luminance: number) => lights.every((surface) => readsLuminance(luminance, surface));
  const readableGrey = greys.map((grey) => readsOn(grey.luminance));
  const ends = greys.filter((_, level) => readableGrey[level] && !(readableGrey[level - 1] && readableGrey[level + 1]));
  const current = swatch(muted);
  const candidates = [current, ...ends.sort((left, right) => Math.abs(left.lab[0] - current.lab[0]) - Math.abs(right.lab[0] - current.lab[0]))];
  const target = storefrontThemeLab(preferred);
  const errors = edge.filter((error) => readsOn(error.luminance))
    .sort((left, right) => labDistance(left.lab, target) - labDistance(right.lab, target));
  for (const grey of candidates) {
    const error = errors.find((each) => labDistance(each.lab, grey.lab) >= STOREFRONT_THEME_MIN_MUTED_ERROR_DISTANCE);
    if (error) return { muted: grey.hex, error: error.hex };
  }
  return null;
}

/**
 * The colour set with every colour no field shows made from the six fields,
 * so any readable choice of the fields saves:
 * - Surfaces (panels, borders) keep their
 *   place between the page and the text, with their tint, as `reference` has
 *   them, then step back toward the page until the text and black or white
 *   read on them as they do on the page.
 * - Lighter text keeps its place between text and page, moving toward the
 *   text until it reads on the page and panels; a tinted one turns
 *   to the grey as light as it.
 * - The error colour is the reference's, deepened or lightened until it reads
 *   on the page and panels and reddened until it stands apart from lighter
 *   text (on a mid-tone page, the nearest colour that does).
 * Lighter text is placed anew when the page or the text changed from
 * `previous`, surfaces when the page did or the text crossed to the page's
 * other side; otherwise every colour keeps its value while it reads (a
 * darker text leaves the panels as they are), and the field border is redrawn
 * only when the page or the text it shows against changed.
 */
function fitThemeColors(
  colors: Record<StorefrontThemeColorKey, string>,
  previous: Record<StorefrontThemeColorKey, string>,
  reference: Record<StorefrontThemeColorKey, string> = previous,
): Record<StorefrontThemeColorKey, string> {
  const next = { ...colors };
  const { background: page, foreground: text } = next;
  const ink = storefrontThemeContrast("#000000", page) >= storefrontThemeContrast("#ffffff", page) ? "#000000" : "#ffffff";
  const lighter = (color: string, than: string) => storefrontThemeLuminance(color) > storefrontThemeLuminance(than);
  // A new text moves the surfaces only when it crosses to the page's other side (or the old pair was too alike to place them by).
  const textCrossed = text !== previous.foreground
    && (lighter(text, page) !== lighter(previous.foreground, previous.background) || storefrontThemeContrast(previous.foreground, previous.background) < PLACEABLE_CONTRAST);
  if (page !== previous.background || textCrossed) {
    for (const token of SURFACE_TOKENS) next[token] = onLine(placeOnLine(reference[token], reference.background, reference.foreground), page, text);
  }
  if (page !== previous.background || text !== previous.foreground) {
    next["muted-foreground"] = onLine(placeOnLine(reference["muted-foreground"], reference.foreground, reference.background), text, page);
    next.destructive = reference.destructive;
  }
  // Only text that reads on the page is held on the surfaces: an unreadable text colour is its field's problem.
  const onPage = (texts: readonly string[]) => texts.filter((each) => reads(each, page));
  next.muted = untilRead(next.muted, onPage([text, ink]), page);
  if (page !== previous.background || text !== previous.foreground || next.muted !== previous.muted) next.input = storefrontThemeFieldBorder(next);
  // Where a mid-tone page and its panels leave an error no colour of its own, the panels take the page's.
  for (const panel of new Set([next.muted, page])) {
    const surfaces = [page, panel];
    let muted = readableOn(next["muted-foreground"], surfaces, text);
    if (storefrontThemeChroma(muted) > STOREFRONT_THEME_MAX_MUTED_CHROMA) muted = readableOn(greyLike(muted), surfaces, ink);
    const apart = (error: string) => storefrontThemeColorDistance(muted, error) >= STOREFRONT_THEME_MIN_MUTED_ERROR_DISTANCE && surfaces.every((surface) => reads(error, surface));
    let error = readableOn(next.destructive, surfaces, ink);
    for (let step = 1; step <= 10 && !apart(error); step += 1) error = readableOn(storefrontThemeMix(next.destructive, "#ff0000", step / 10), surfaces, ink);
    const found = apart(error) ? { muted, error } : errorApartFromMuted(muted, next.destructive, surfaces);
    if (!found && panel !== page) continue;
    return { ...next, muted: panel, "muted-foreground": found?.muted ?? muted, destructive: found?.error ?? error };
  }
  return next;
}

/** Below this, a set's page and text are too alike to place its other colours between them. */
const PLACEABLE_CONTRAST = 2;

/**
 * The colours a set's hidden colours keep their places from: the set's own
 * (an app template's or an agent's palette keeps its tints), unless its page
 * and text are too alike to measure against; then the template's for the
 * colours, and the ones made from the colours for the dark colours.
 */
function colorReference(theme: StorefrontThemeDocument, set: StorefrontThemeColorSet, current: Record<StorefrontThemeColorKey, string>): Record<StorefrontThemeColorKey, string> {
  if (storefrontThemeContrast(current.foreground, current.background) >= PLACEABLE_CONTRAST) return current;
  return set === "colors" ? storefrontTemplateTheme(theme.template, theme.start).tokens.colors : storefrontDarkPalette(theme.tokens.colors);
}

/** Every token a colour field writes. */
const FIELD_TOKENS = Object.values(COLOR_ROLES).flat();

/**
 * The colour set each set `setThemeColor` made was made from. Edits keep
 * making the hidden colours from it, not from the last edit's rounded and
 * readability-moved ones, so no colour drifts edit by edit, and typing the
 * fields' first values back gives the first set exactly. A set reached any
 * other way (opened, undone to, restored) is its own origin.
 */
const madeFrom = new WeakMap<object, Record<StorefrontThemeColorKey, string>>();

/**
 * The document with one role's colour (a complete #rrggbb: the fields commit
 * nothing else) set on every token of that role, in one colour set, and the
 * colours no field shows made from the fields (`fitThemeColors`). A colour
 * the role already has changes nothing.
 */
/** The named palette a theme's colours are, or null once one was changed. */
export function themePalette(theme: StorefrontThemeDocument): StorefrontThemePaletteKey | null {
  return STOREFRONT_THEME_PALETTE_KEYS.find((key) => sameFormValue(STOREFRONT_THEME_PALETTES[key].light, theme.tokens.colors)) ?? null;
}

/** The theme in a named palette; its light or dark choice stays, and dark colours made from the old ones follow. */
export function setThemePalette(theme: StorefrontThemeDocument, key: StorefrontThemePaletteKey): StorefrontThemeDocument {
  return withPalette(theme, { ...STOREFRONT_THEME_PALETTES[key].light });
}

/** The theme in the colours made from one brand colour; its light or dark choice stays. */
export function setThemeBrandColor(theme: StorefrontThemeDocument, brand: string): StorefrontThemeDocument {
  return withPalette(theme, storefrontBrandPalette(brand));
}

/** Whether a colour set is the one made from this brand colour. */
export function themeHasBrandColor(colors: StorefrontThemeTokens["colors"], brand: string): boolean {
  return sameFormValue(storefrontBrandPalette(brand), colors);
}

function withPalette(theme: StorefrontThemeDocument, colors: StorefrontThemeTokens["colors"]): StorefrontThemeDocument {
  const tokens = storefrontTokensKeepingColorScheme(
    { ...theme.tokens, colors, colorScheme: "light", darkColors: null, colorSchemeToggle: false },
    theme.tokens,
  );
  return { ...theme, tokens: tokens };
}

/** The words that stand on a surface a field colours. */
const WORDS_ON: Partial<Record<ColorRole, ColorRole>> = { background: "text", buttons: "buttonText", highlight: "highlightText" };

/**
 * The words' colour once the surface under them is another: kept while it
 * reads, else the one the set began with, else a near black or white. A
 * merchant who picks a dark background never has to find the light text too.
 */
function wordsOn(surface: string, words: string, first: string): string {
  if (!isStorefrontThemeHexColor(surface)) return words;
  return [words, first, "#1a1a1a", "#fafafa", "#000000"].find((each) => reads(each, surface)) ?? "#ffffff";
}

/**
 * What one press does about a colour that cannot be read: the nearest shade
 * of it that can. Null when the field has no problem, or no shade solves it.
 */
export function themeColorFix(theme: StorefrontThemeDocument, role: ColorRole, set: StorefrontThemeColorSet = "colors"): { color: string; theme: StorefrontThemeDocument } | null {
  const colors = theme.tokens[set];
  const troubled = (each: StorefrontThemeDocument) => themeContrastProblems(each, set).some((problem) => problem.role === role);
  if (!colors || !troubled(theme)) return null;
  const color = colors[COLOR_ROLE_TOKEN[role]];
  const light = !storefrontThemeColorsAreDark(colors);
  for (let step = 1; step <= 20; step += 1) {
    for (const end of light ? ["#000000", "#ffffff"] : ["#ffffff", "#000000"]) {
      const shade = storefrontThemeMix(color, end, step / 20);
      const fixed = setThemeColor(theme, role, shade, set);
      if (!troubled(fixed)) return { color: shade, theme: fixed };
    }
  }
  return null;
}

export function setThemeColor(theme: StorefrontThemeDocument, role: ColorRole, value: string, set: StorefrontThemeColorSet = "colors"): StorefrontThemeDocument {
  const current = theme.tokens[set];
  if (!current || COLOR_ROLES[role].every((token) => current[token] === value)) return theme;
  const origin = madeFrom.get(current) ?? current;
  const edited = { ...current };
  for (const token of COLOR_ROLES[role]) edited[token] = value;
  const words = WORDS_ON[role];
  if (words) {
    const token = COLOR_ROLE_TOKEN[words];
    const readable = wordsOn(value, current[token], origin[token]);
    if (readable !== current[token]) for (const each of COLOR_ROLES[words]) edited[each] = readable;
    // Buttons in the text's own colour stay in it: ink on a light page, light on a dark one.
    if (role === "background" && current.primary === current.foreground && readable !== current.primary) {
      edited.primary = readable;
      edited["primary-foreground"] = wordsOn(readable, current["primary-foreground"], origin["primary-foreground"]);
    }
  }
  let colors = edited;
  if (allThemeColorsValid(edited) && allThemeColorsValid(origin) && allThemeColorsValid(theme.tokens.colors)) {
    // The fields as they now stand, over the origin's hidden colours.
    const fields = { ...origin };
    for (const token of FIELD_TOKENS) fields[token] = edited[token];
    colors = FIELD_TOKENS.every((token) => fields[token] === origin[token]) ? origin : fitThemeColors(fields, origin, colorReference(theme, set, origin));
    if (colors !== origin) madeFrom.set(colors, origin);
  }
  // Dark colours made from the colours follow a light colour edit; ones the merchant edited stay.
  const darkColors = set === "colors" && darkColorsFollowColors(theme) && allThemeColorsValid(colors)
    ? storefrontDarkPalette(colors)
    : theme.tokens.darkColors;
  return { ...theme, tokens: { ...theme.tokens, darkColors, [set]: colors } };
}
