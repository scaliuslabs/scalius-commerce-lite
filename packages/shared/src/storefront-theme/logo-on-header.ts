// Whether a store's logo can be seen on its header, and the header that lets
// it be seen. The dashboard reads the logo's pixels; a theme that is chosen,
// a logo that is uploaded and a tone that is set take the answer from here.
// A stored theme never changes by itself.
import { z } from "zod";
import { storefrontThemeColorDistance, storefrontThemeContrast, type StorefrontThemeHeaderTone } from "./contrast";
import type { StorefrontThemeDocument } from "./document";
import { buildStorefrontColorCss } from "./tokens";

/** What of a logo has to be seen for the logo to be: its word without its accent still names the shop. */
const MIN_SEEN = 0.6;
/** Less of it is enough where the rest stands out by its colour alone: a yellow sign beside a black word, on white. */
const MIN_SEEN_BESIDE_COLOR = 0.4;
const MIN_COLOR_DISTANCE = 60;
/** A shape shows on what is behind it from 3:1 (WCAG 1.4.11). */
const MIN_CONTRAST = 3;
/** A picture whose edge is drawn this far round has a ground of its own (a JPEG's white box). */
const MIN_EDGE = 0.75;
/** How far a channel may be from the ground's colour and still be it (a JPEG's noise). */
const SAME_GROUND = 24;

/** How a logo is drawn: its dark and its light part, each with its share of the drawing, and whether it brings its own ground. */
export const storefrontLogoDrawingSchema = z.object({
  parts: z.array(z.object({ color: z.string().regex(/^#[0-9a-f]{6}$/), share: z.number().min(0).max(1) }).strict()).min(1).max(2),
  ownGround: z.boolean(),
}).strict();
export type StorefrontLogoDrawing = z.infer<typeof storefrontLogoDrawingSchema>;

/**
 * A logo's drawing from its pixels (`getImageData().data`) and its width.
 * Null for a picture with nothing on it. The ground a logo brings is no part
 * of it: black words in a white box are black words.
 */
export function storefrontLogoDrawing(pixels: ArrayLike<number>, width: number): StorefrontLogoDrawing | null {
  const height = Math.floor(pixels.length / 4 / width);
  const drawn = (at: number) => pixels[at + 3]! >= 200;
  // The edge's most frequent shade is the ground, where the edge is drawn.
  const shades = new Map<number, { count: number; at: number }>();
  let [edge, edgeDrawn] = [0, 0];
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += y === 0 || y === height - 1 ? 1 : Math.max(1, width - 1)) {
      const at = (y * width + x) * 4;
      edge += 1;
      if (!drawn(at)) continue;
      edgeDrawn += 1;
      const key = ((pixels[at]! >> 4) << 8) | ((pixels[at + 1]! >> 4) << 4) | (pixels[at + 2]! >> 4);
      shades.set(key, { count: (shades.get(key)?.count ?? 0) + 1, at });
    }
  }
  const ownGround = edge > 0 && edgeDrawn / edge >= MIN_EDGE;
  const ground = ownGround ? [...shades.values()].sort((one, other) => other.count - one.count)[0]!.at : null;
  const parts = [{ count: 0, red: 0, green: 0, blue: 0 }, { count: 0, red: 0, green: 0, blue: 0 }];
  for (let at = 0; at + 3 < pixels.length; at += 4) {
    if (!drawn(at)) continue;
    const [red, green, blue] = [pixels[at]!, pixels[at + 1]!, pixels[at + 2]!];
    if (ground !== null && [red, green, blue].every((channel, index) => Math.abs(channel - pixels[ground + index]!) <= SAME_GROUND)) continue;
    const color = hex(red, green, blue);
    const part = parts[storefrontThemeContrast(color, "#ffffff") > storefrontThemeContrast(color, "#000000") ? 0 : 1]!;
    Object.assign(part, { count: part.count + 1, red: part.red + red, green: part.green + green, blue: part.blue + blue });
  }
  const all = parts[0]!.count + parts[1]!.count;
  if (all === 0) return null;
  return {
    parts: parts.filter((part) => part.count > 0).map(({ count, red, green, blue }) => ({ color: hex(red / count, green / count, blue / count), share: Math.round((count / all) * 100) / 100 })),
    ownGround,
  };
}

const hex = (red: number, green: number, blue: number) => `#${[red, green, blue].map((channel) => Math.round(channel).toString(16).padStart(2, "0")).join("")}`;

/** What the header is painted in. A store that is always dark shows its dark colours. */
const headerGround = ({ tokens }: Pick<StorefrontThemeDocument, "tokens">, tone: StorefrontThemeHeaderTone) =>
  buildStorefrontColorCss(tokens.colorScheme === "dark" && tokens.darkColors ? tokens.darkColors : tokens.colors, tone)["theme-header-background"];

/** Whether enough of the logo, in its own colours, stands out from the header in this tone. */
function seenOn(theme: Pick<StorefrontThemeDocument, "tokens">, logo: StorefrontLogoDrawing, tone: StorefrontThemeHeaderTone): boolean {
  const ground = headerGround(theme, tone);
  const lost = logo.parts.filter(({ color }) => storefrontThemeContrast(color, ground) < MIN_CONTRAST);
  const seen = 1 - lost.reduce((sum, { share }) => sum + share, 0);
  return seen >= MIN_SEEN || (seen >= MIN_SEEN_BESIDE_COLOR && lost.every(({ color }) => storefrontThemeColorDistance(color, ground) >= MIN_COLOR_DISTANCE));
}

/** Whether the store's own white drawing of the logo (`brand.lightLogo`) shows on this header: a white shape on a dark ground, in the store's own header. */
function whiteShows(theme: Pick<StorefrontThemeDocument, "tokens" | "brand" | "apps">, logo: StorefrontLogoDrawing): boolean {
  return !logo.ownGround && theme.brand.darkLogo === null && !theme.apps?.skins?.header
    && storefrontThemeContrast("#ffffff", headerGround(theme, theme.tokens.headerTone)) >= MIN_CONTRAST;
}

/**
 * How the logo stands on the header as the document has it: in its own
 * colours (`own`; a logo with its own ground always does), in white because
 * its own would not be seen (`white`), or hardly to be seen (`lost`).
 */
export function storefrontLogoOnHeader(theme: Pick<StorefrontThemeDocument, "tokens" | "brand" | "apps">, logo: StorefrontLogoDrawing): "own" | "white" | "lost" {
  const always = theme.tokens.colorScheme === "dark" && theme.brand.darkLogo !== null;
  if (always || logo.ownGround || seenOn(theme, logo, theme.tokens.headerTone)) return "own";
  return theme.brand.lightLogo && whiteShows(theme, logo) ? "white" : "lost";
}

/** The document with its logo drawn in white where the header's tone, as it is, hides the logo's own colours. */
export function storefrontThemeWithLogoDrawn<Theme extends Pick<StorefrontThemeDocument, "tokens" | "brand" | "apps">>(theme: Theme, logo: StorefrontLogoDrawing | null | undefined): Theme {
  if (!logo || theme.brand.logo === null || storefrontLogoOnHeader(theme, logo) !== "lost" || !whiteShows(theme, logo)) return theme;
  return { ...theme, brand: { ...theme.brand, lightLogo: true } };
}

/**
 * The document with a header its logo can be seen on: the tone it has while
 * the logo's own colours show there, else the page's own, else another tone;
 * where none shows them, the tone it has with the logo drawn in white. A
 * logo in a box takes the tone its words read on, which is the box's own.
 */
export function storefrontThemeWithLogoSeen<Theme extends Pick<StorefrontThemeDocument, "tokens" | "brand" | "apps">>(theme: Theme, logo: StorefrontLogoDrawing | null | undefined): Theme {
  if (!logo || theme.brand.logo === null || (theme.tokens.colorScheme === "dark" && theme.brand.darkLogo !== null)) return theme;
  const tone = ([theme.tokens.headerTone, "light", "dark", "brand"] as const).find((each) => seenOn(theme, logo, each));
  if (tone === undefined) return storefrontThemeWithLogoDrawn(theme, logo);
  return tone === theme.tokens.headerTone ? theme : { ...theme, tokens: { ...theme.tokens, headerTone: tone } };
}
