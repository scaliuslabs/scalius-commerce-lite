// The one colour a store's look is made from (brand-palette.ts), read from its
// logo, so that a new merchant is asked for none.
import { storefrontThemeChroma } from "./contrast";

/** Under this chroma a pixel is black, white or grey: ink or paper, no colour. */
const MIN_CHROMA = 18;
/** The least share of what is drawn (all but the paper) a colour needs: a dot over an i is no brand colour. */
const MIN_SHARE = 0.03;
const HUE_BINS = 24;

const hex = (red: number, green: number, blue: number) => `#${[red, green, blue].map((channel) => Math.round(channel).toString(16).padStart(2, "0")).join("")}`;

/** The hue's bin, 15 degrees each. */
function hueBin(red: number, green: number, blue: number): number {
  const most = Math.max(red, green, blue);
  const span = most - Math.min(red, green, blue);
  const sixth = most === red ? ((green - blue) / span + 6) % 6 : most === green ? (blue - red) / span + 2 : (red - green) / span + 4;
  return Math.round((sixth / 6) * HUE_BINS) % HUE_BINS;
}

/**
 * The logo's colour (#rrggbb) from its pixels (`getImageData().data`: red,
 * green, blue, opacity): the colour most of what is drawn has, weighed by how
 * strong it is; its ink where it is drawn in black or grey alone. Null for a
 * logo with neither (white on nothing): the theme keeps its own colour.
 */
export function storefrontLogoColor(pixels: ArrayLike<number>): string | null {
  // Pixels of one shade (32 steps a channel) are counted once.
  const shades = new Map<number, { count: number; red: number; green: number; blue: number }>();
  for (let at = 0; at + 3 < pixels.length; at += 4) {
    const [red, green, blue, opacity] = [pixels[at]!, pixels[at + 1]!, pixels[at + 2]!, pixels[at + 3]!];
    // A half clear pixel is the edge of a shape: a mix with what is behind it.
    if (opacity < 200) continue;
    const key = ((red >> 3) << 10) | ((green >> 3) << 5) | (blue >> 3);
    const shade = shades.get(key) ?? { count: 0, red: 0, green: 0, blue: 0 };
    shades.set(key, { count: shade.count + 1, red: shade.red + red, green: shade.green + green, blue: shade.blue + blue });
  }
  let drawn = 0;
  let ink: { count: number; color: string } | null = null;
  const hues = Array.from({ length: HUE_BINS }, () => ({ count: 0, weight: 0, strongest: 0, color: "" }));
  for (const { count, red, green, blue } of shades.values()) {
    const [r, g, b] = [red / count, green / count, blue / count];
    const color = hex(r, g, b);
    const chroma = storefrontThemeChroma(color);
    if (chroma < MIN_CHROMA) {
      if (Math.min(r, g, b) > 225) continue;
      drawn += count;
      if (Math.max(r, g, b) < 130 && count > (ink?.count ?? 0)) ink = { count, color };
      continue;
    }
    drawn += count;
    const hue = hues[hueBin(r, g, b)]!;
    const weight = count * Math.min(chroma, 70);
    hue.count += count;
    hue.weight += weight;
    // The hue's own shade is the one most of its pixels have, never a mix no one drew.
    if (weight > hue.strongest) Object.assign(hue, { strongest: weight, color });
  }
  // A hue on the edge of two bins counts in both.
  const around = (bin: number, value: "count" | "weight") => [-1, 0, 1].reduce((sum, step) => sum + hues[(bin + step + HUE_BINS) % HUE_BINS]![value], 0);
  const best = hues.map((_, bin) => bin).filter((bin) => hues[bin]!.count > 0 && around(bin, "count") >= drawn * MIN_SHARE)
    .sort((one, other) => around(other, "weight") - around(one, "weight") || hues[other]!.weight - hues[one]!.weight)[0];
  if (best === undefined) return ink?.color ?? null;
  // Of the winning hue and its neighbours, the shade drawn most.
  return [-1, 0, 1].map((step) => hues[(best + step + HUE_BINS) % HUE_BINS]!).sort((one, other) => other.strongest - one.strongest)[0]!.color;
}
