// Self-hosted web fonts for the theme's type pairing (Theme -> Style).
//
// Each family is served from the storefront's own assets (no third-party
// font CDN): woff2 variable files, `font-display: swap`, and a metric-matched
// fallback face (size-adjust + ascent/descent overrides on a local system
// font) so swapping in the web font does not shift layout. Latin faces carry
// a Latin unicode-range, so Bangla text falls through to the Bengali family
// that follows in the stack. Only the heading's Latin file is preloaded.
import anekBanglaBengali from "@fontsource/anek-bangla/files/anek-bangla-bengali-800-normal.woff2?url";
import anekBanglaLatin from "@fontsource/anek-bangla/files/anek-bangla-latin-800-normal.woff2?url";
import figtreeLatin400 from "@fontsource/figtree/files/figtree-latin-400-normal.woff2?url";
import figtreeLatin500 from "@fontsource/figtree/files/figtree-latin-500-normal.woff2?url";
import figtreeLatin600 from "@fontsource/figtree/files/figtree-latin-600-normal.woff2?url";
import hindSiliguriLatin400 from "@fontsource/hind-siliguri/files/hind-siliguri-latin-400-normal.woff2?url";
import hindSiliguriLatin600 from "@fontsource/hind-siliguri/files/hind-siliguri-latin-600-normal.woff2?url";
import hindSiliguri400 from "@fontsource/hind-siliguri/files/hind-siliguri-bengali-400-normal.woff2?url";
import hindSiliguri600 from "@fontsource/hind-siliguri/files/hind-siliguri-bengali-600-normal.woff2?url";
import tiroBanglaLatin from "@fontsource/tiro-bangla/files/tiro-bangla-latin-400-normal.woff2?url";
import tiroBanglaBengali from "@fontsource/tiro-bangla/files/tiro-bangla-bengali-400-normal.woff2?url";
// The Taka sign alone, cut from Hind Siliguri (OFL, src/fonts/OFL.txt): under 1 KB, so the build writes it into the page.
import taka400 from "../fonts/taka-400.woff2?url";
import taka600 from "../fonts/taka-600.woff2?url";
import {
  STOREFRONT_BENGALI_SYSTEM_FONT,
  STOREFRONT_FONTS,
  STOREFRONT_TAKA_FONT,
  STOREFRONT_TYPE_PAIRING_SPECS,
  storefrontPairingFonts,
  type StorefrontFontKey,
  type StorefrontTypePairing,
} from "@scalius/shared/storefront-theme";

interface FontFile {
  url: string;
  unicodeRange: string;
  /** The weights this file serves. */
  weights: string;
  /** The subset buyers see first (preloaded when it is the heading face). */
  primary?: boolean;
}

interface FallbackMetrics {
  /** The local faces with the same advance widths, in order (one is installed). */
  local: readonly string[];
  sizeAdjust: string;
  ascentOverride: string;
  descentOverride: string;
  lineGapOverride: string;
}

const LATIN_RANGE =
  "U+0000-00FF,U+0131,U+0152-0153,U+02BB-02BC,U+02C6,U+02DA,U+02DC,U+0304,U+0308,U+0329,U+2000-206F,U+20AC,U+2122,U+2191,U+2193,U+2212,U+2215,U+FEFF,U+FFFD";
const LATIN_EXT_RANGE =
  "U+0100-02BA,U+02BD-02C5,U+02C7-02CC,U+02CE-02D7,U+02DD-02FF,U+0304,U+0308,U+0329,U+1D00-1DBF,U+1E00-1E9F,U+1EF2-1EFF,U+2020,U+20A0-20AB,U+20AD-20C0,U+2113,U+2C60-2C7F,U+A720-A7FF";
/**
 * Bengali script without the Taka sign (U+09F3): prices ("৳2,500") appear on
 * nearly every page, and they should not download a 100 KB Bengali face on
 * English pages. The sign has a face of its own (TAKA_FILES).
 */
const BENGALI_RANGE =
  "U+0951-0952,U+0964-0965,U+0980-09F2,U+09F4-09FE,U+1CD0,U+1CD2,U+1CD5-1CD6,U+1CD8,U+1CE1,U+1CEA,U+1CED,U+1CF2,U+1CF5-1CF7,U+200C-200D,U+25CC,U+A8F1";

/** The Taka sign for every pairing (STOREFRONT_TAKA_FONT): the sign of a price is never the device's. */
const TAKA_FILES: readonly FontFile[] = [
  { url: taka400, unicodeRange: "U+09F3", weights: "100 500" },
  { url: taka600, unicodeRange: "U+09F3", weights: "600 900" },
];

/** The sign at the height of the digits beside it: each text face's digits over the sign's own (0.67em). */
const TAKA_SIZE_ADJUST: Record<StorefrontFontKey, string> = { "hind-siliguri": "100%", figtree: "104%", "tiro-bangla": "100%", "anek-bangla": "100%" };

/** The whole Bengali block, Taka sign included, for the local system face. */
const BENGALI_SYSTEM_RANGE = "U+0980-09FF";

const FONT_FILES: Record<StorefrontFontKey, FontFile[]> = {
  // Two static cuts: regular for text, semibold for headings and prices.
  "hind-siliguri": [
    { url: hindSiliguriLatin400, unicodeRange: LATIN_RANGE, weights: "300 500", primary: true },
    { url: hindSiliguriLatin600, unicodeRange: LATIN_RANGE, weights: "600 900" },
    { url: hindSiliguri400, unicodeRange: BENGALI_RANGE, weights: "300 500" },
    { url: hindSiliguri600, unicodeRange: BENGALI_RANGE, weights: "600 900" },
  ],
  figtree: [
    { url: figtreeLatin400, unicodeRange: LATIN_RANGE, weights: "400" },
    { url: figtreeLatin500, unicodeRange: LATIN_RANGE, weights: "500", primary: true },
    { url: figtreeLatin600, unicodeRange: LATIN_RANGE, weights: "600" },
  ],
  "tiro-bangla": [
    { url: tiroBanglaLatin, unicodeRange: LATIN_RANGE, weights: "400", primary: true },
    { url: tiroBanglaBengali, unicodeRange: BENGALI_RANGE, weights: "400" },
  ],
  "anek-bangla": [
    { url: anekBanglaLatin, unicodeRange: LATIN_RANGE, weights: "800", primary: true },
    { url: anekBanglaBengali, unicodeRange: BENGALI_RANGE, weights: "800" },
  ],
};

/**
 * Metric overrides that make a local font occupy the web font's box, so the
 * swap never shifts text. Computed from the shipped woff2 files and the local
 * fallback (capsize/Next.js method: size-adjust from the frequency-weighted
 * average advance width; ascent/descent/line-gap from hhea over size-adjust).
 * Arial's metrics hold for Liberation Sans, drawn to Arial's widths: Linux has
 * no Arial, and a fallback face with no local font fails, so text there was set
 * in another font and moved when the web font arrived.
 */
const ARIAL = ["Arial", "Liberation Sans"] as const;
const FALLBACK_METRICS: Record<StorefrontFontKey, FallbackMetrics> = {
  figtree: { local: ARIAL, sizeAdjust: "102.40%", ascentOverride: "92.77%", descentOverride: "24.41%", lineGapOverride: "0%" },
  "anek-bangla": { local: ARIAL, sizeAdjust: "100%", ascentOverride: "100%", descentOverride: "40%", lineGapOverride: "0%" },
  "tiro-bangla": { local: ["Georgia"], sizeAdjust: "102.76%", ascentOverride: "73.47%", descentOverride: "23.84%", lineGapOverride: "32.11%" },
  "hind-siliguri": { local: ARIAL, sizeAdjust: "96.70%", ascentOverride: "115.41%", descentOverride: "51.81%", lineGapOverride: "0%" },
};

function fontFace(family: string, file: FontFile): string {
  return `@font-face{font-family:"${family}";font-style:normal;font-weight:${file.weights};font-display:swap;src:url("${file.url}") format("woff2");unicode-range:${file.unicodeRange};}`;
}

function fallbackFace(family: string, metrics: FallbackMetrics): string {
  return `@font-face{font-family:"${family} Fallback";src:${metrics.local.map((name) => `local("${name}")`).join(",")};size-adjust:${metrics.sizeAdjust};ascent-override:${metrics.ascentOverride};descent-override:${metrics.descentOverride};line-gap-override:${metrics.lineGapOverride};}`;
}

/**
 * The installed system Bengali font under one family name
 * (STOREFRONT_BENGALI_SYSTEM_FONT, right after the Bengali web family in the
 * stack). Bangla text waits for the web font to load. With no named system
 * face in the stack, it took the platform's font search on the first layout:
 * 35-40 ms of the main thread on a laptop, 4x that on a phone. A
 * named `local()` face resolves at once; a device that has none of these
 * fonts falls through the stack as before. The bold face lists bold cuts
 * first, then the regular ones (synthesized bold).
 */
const BENGALI_SYSTEM_FACES = [
  { weights: "100 500", names: ["Bangla Sangam MN", "Kohinoor Bangla", "Nirmala UI", "Noto Sans Bengali", "Noto Sans Bengali UI", "Vrinda"] },
  { weights: "600 900", names: ["Bangla Sangam MN Bold", "Kohinoor Bangla Bold", "Nirmala UI Bold", "Noto Sans Bengali Bold", "Noto Sans Bengali UI Bold", "Vrinda Bold", "Bangla Sangam MN", "Kohinoor Bangla", "Nirmala UI", "Noto Sans Bengali", "Noto Sans Bengali UI", "Vrinda"] },
] as const;

function bengaliSystemFaces(): string {
  return BENGALI_SYSTEM_FACES.map(({ weights, names }) =>
    `@font-face{font-family:"${STOREFRONT_BENGALI_SYSTEM_FONT}";font-style:normal;font-weight:${weights};src:${names.map((name) => `local("${name}")`).join(",")};unicode-range:${BENGALI_SYSTEM_RANGE};}`,
  ).join("");
}

export interface ThemeFontAssets {
  /** `@font-face` rules for the pairing's installed families. */
  css: string;
  /** Font files to preload (the heading's Latin face). */
  preload: string[];
}

const cache = new Map<StorefrontTypePairing, ThemeFontAssets>();

/** The @font-face CSS and preloads a type pairing needs. Values are constants. */
export function themeFontAssets(pairing: StorefrontTypePairing): ThemeFontAssets {
  const cached = cache.get(pairing);
  if (cached) return cached;
  const { heading, text } = STOREFRONT_TYPE_PAIRING_SPECS[pairing];
  const rules: string[] = [];
  const preload: string[] = [];
  for (const key of storefrontPairingFonts(pairing)) {
    const family = STOREFRONT_FONTS[key].family;
    for (const file of FONT_FILES[key]) rules.push(fontFace(family, file));
    rules.push(fallbackFace(family, FALLBACK_METRICS[key]));
    if (key === heading) preload.push(...FONT_FILES[key].filter((file) => file.primary).map((file) => file.url));
  }
  const size = TAKA_SIZE_ADJUST[text];
  for (const file of TAKA_FILES) rules.push(fontFace(STOREFRONT_TAKA_FONT, file).replace(/}$/, `size-adjust:${size};}`));
  rules.push(bengaliSystemFaces());
  const assets = { css: rules.join(""), preload };
  cache.set(pairing, assets);
  return assets;
}
