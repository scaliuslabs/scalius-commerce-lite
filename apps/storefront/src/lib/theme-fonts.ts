// Self-hosted web fonts for the theme's pair of lettering (Theme -> Lettering).
//
// Every family is served from the storefront's own assets (no third-party
// font CDN) in one file for each script it holds (packages/shared/src/fonts,
// cut.py; all under the SIL Open Font Licence), so a page fetches only the
// letters it shows, with `font-display: swap`. Until a file arrives the text
// stands in a font of the device stretched to the family's own widths and
// heights, in Latin and in Bangla, so the swap moves nothing.
import anekBanglaBengali from "@scalius/shared/fonts/anek-bangla-bengali-800.woff2?url";
import anekBanglaLatin from "@scalius/shared/fonts/anek-bangla-latin-800.woff2?url";
import anekBanglaLatinExt from "@scalius/shared/fonts/anek-bangla-latin-ext-800.woff2?url";
import archivoLatin from "@scalius/shared/fonts/archivo-latin-400-600.woff2?url";
import archivoLatinExt from "@scalius/shared/fonts/archivo-latin-ext-400-600.woff2?url";
import archivoWideLatin from "@scalius/shared/fonts/archivo-wide-latin-600.woff2?url";
import archivoWideLatinExt from "@scalius/shared/fonts/archivo-wide-latin-ext-600.woff2?url";
import balooDa2Bengali from "@scalius/shared/fonts/baloo-da-2-bengali-700.woff2?url";
import balooDa2Latin from "@scalius/shared/fonts/baloo-da-2-latin-700.woff2?url";
import balooDa2LatinExt from "@scalius/shared/fonts/baloo-da-2-latin-ext-700.woff2?url";
import frauncesLatin from "@scalius/shared/fonts/fraunces-latin-400.woff2?url";
import frauncesLatinExt from "@scalius/shared/fonts/fraunces-latin-ext-400.woff2?url";
import gloockLatin from "@scalius/shared/fonts/gloock-latin-400.woff2?url";
import gloockLatinExt from "@scalius/shared/fonts/gloock-latin-ext-400.woff2?url";
import jostLatin from "@scalius/shared/fonts/jost-latin-400-600.woff2?url";
import jostLatinExt from "@scalius/shared/fonts/jost-latin-ext-400-600.woff2?url";
import figtreeLatin from "@scalius/shared/fonts/figtree-latin-400-600.woff2?url";
import figtreeLatinExt from "@scalius/shared/fonts/figtree-latin-ext-400-600.woff2?url";
import hindSiliguriBengali400 from "@scalius/shared/fonts/hind-siliguri-bengali-400.woff2?url";
import hindSiliguriBengali600 from "@scalius/shared/fonts/hind-siliguri-bengali-600.woff2?url";
import hindSiliguriLatin400 from "@scalius/shared/fonts/hind-siliguri-latin-400.woff2?url";
import hindSiliguriLatin600 from "@scalius/shared/fonts/hind-siliguri-latin-600.woff2?url";
import hindSiliguriLatinExt400 from "@scalius/shared/fonts/hind-siliguri-latin-ext-400.woff2?url";
import hindSiliguriLatinExt600 from "@scalius/shared/fonts/hind-siliguri-latin-ext-600.woff2?url";
// The Taka sign alone, cut from Hind Siliguri: under 1 KB, so the build writes it into the page.
import taka400 from "@scalius/shared/fonts/taka-400.woff2?url";
import taka600 from "@scalius/shared/fonts/taka-600.woff2?url";
import tiroBanglaBengali from "@scalius/shared/fonts/tiro-bangla-bengali-400.woff2?url";
import tiroBanglaLatin from "@scalius/shared/fonts/tiro-bangla-latin-400.woff2?url";
import tiroBanglaLatinExt from "@scalius/shared/fonts/tiro-bangla-latin-ext-400.woff2?url";
import {
  STOREFRONT_BENGALI_FALLBACKS,
  STOREFRONT_BENGALI_SYSTEM_FONT,
  STOREFRONT_FONTS,
  STOREFRONT_TAKA_FONT,
  STOREFRONT_TYPE_PAIRING_SPECS,
  storefrontPairingFonts,
  type StorefrontFontKey,
  type StorefrontTypePairing,
} from "@scalius/shared/storefront-theme";

const LATIN_RANGE =
  "U+0000-00FF,U+0131,U+0152-0153,U+02BB-02BC,U+02C6,U+02DA,U+02DC,U+2000-206F,U+20AC,U+2122,U+2190-2193,U+2212,U+2215,U+FEFF,U+FFFD";
const LATIN_EXT_RANGE =
  "U+0100-02BA,U+02BD-02C5,U+02C7-02CC,U+02CE-02D7,U+02DD-02FF,U+0304,U+0308,U+0329,U+1D00-1DBF,U+1E00-1E9F,U+1EF2-1EFF,U+20A0-20AB,U+20AD-20C0,U+2113,U+2C60-2C7F,U+A720-A7FF";
/**
 * Bengali script without the Taka sign (U+09F3): prices ("৳2,500") appear on
 * nearly every page, and they should not download a Bengali face on English
 * pages. The sign has a face of its own (TAKA_FILES).
 */
const BENGALI_RANGE =
  "U+0951-0952,U+0964-0965,U+0980-09F2,U+09F4-09FE,U+1CD0,U+1CD2,U+1CD5-1CD6,U+1CD8,U+1CE1,U+1CEA,U+1CED,U+1CF2,U+1CF5-1CF7,U+200C-200D,U+25CC,U+A8F1";
/** The whole Bengali block, Taka sign included, for the device's own faces. */
const BENGALI_SYSTEM_RANGE = "U+0980-09FF";

interface FontFile {
  url: string;
  unicodeRange: string;
  /** The weights this file serves. */
  weights: string;
  /** The file buyers see first (preloaded when it is the heading face's). */
  primary?: true;
}

const REGULAR = "100 500";
const HEAVY = "600 900";

const FONT_FILES: Record<StorefrontFontKey, readonly FontFile[]> = {
  "hind-siliguri": [
    { url: hindSiliguriLatin600, unicodeRange: LATIN_RANGE, weights: HEAVY, primary: true },
    { url: hindSiliguriLatin400, unicodeRange: LATIN_RANGE, weights: REGULAR },
    { url: hindSiliguriLatinExt600, unicodeRange: LATIN_EXT_RANGE, weights: HEAVY },
    { url: hindSiliguriLatinExt400, unicodeRange: LATIN_EXT_RANGE, weights: REGULAR },
    { url: hindSiliguriBengali600, unicodeRange: BENGALI_RANGE, weights: HEAVY },
    { url: hindSiliguriBengali400, unicodeRange: BENGALI_RANGE, weights: REGULAR },
  ],
  // One file for its three weights.
  figtree: [
    { url: figtreeLatin, unicodeRange: LATIN_RANGE, weights: "400 600", primary: true },
    { url: figtreeLatinExt, unicodeRange: LATIN_EXT_RANGE, weights: "400 600" },
  ],
  "tiro-bangla": [
    { url: tiroBanglaLatin, unicodeRange: LATIN_RANGE, weights: "400", primary: true },
    { url: tiroBanglaLatinExt, unicodeRange: LATIN_EXT_RANGE, weights: "400" },
    { url: tiroBanglaBengali, unicodeRange: BENGALI_RANGE, weights: "400" },
  ],
  "anek-bangla": [
    { url: anekBanglaLatin, unicodeRange: LATIN_RANGE, weights: "800", primary: true },
    { url: anekBanglaLatinExt, unicodeRange: LATIN_EXT_RANGE, weights: "800" },
    { url: anekBanglaBengali, unicodeRange: BENGALI_RANGE, weights: "800" },
  ],
  "baloo-da-2": [
    { url: balooDa2Latin, unicodeRange: LATIN_RANGE, weights: "700", primary: true },
    { url: balooDa2LatinExt, unicodeRange: LATIN_EXT_RANGE, weights: "700" },
    { url: balooDa2Bengali, unicodeRange: BENGALI_RANGE, weights: "700" },
  ],
  jost: [
    { url: jostLatin, unicodeRange: LATIN_RANGE, weights: "400 600", primary: true },
    { url: jostLatinExt, unicodeRange: LATIN_EXT_RANGE, weights: "400 600" },
  ],
  archivo: [
    { url: archivoLatin, unicodeRange: LATIN_RANGE, weights: "400 600", primary: true },
    { url: archivoLatinExt, unicodeRange: LATIN_EXT_RANGE, weights: "400 600" },
  ],
  "archivo-wide": [
    { url: archivoWideLatin, unicodeRange: LATIN_RANGE, weights: "600", primary: true },
    { url: archivoWideLatinExt, unicodeRange: LATIN_EXT_RANGE, weights: "600" },
  ],
  fraunces: [
    { url: frauncesLatin, unicodeRange: LATIN_RANGE, weights: "400", primary: true },
    { url: frauncesLatinExt, unicodeRange: LATIN_EXT_RANGE, weights: "400" },
  ],
  gloock: [
    { url: gloockLatin, unicodeRange: LATIN_RANGE, weights: "400", primary: true },
    { url: gloockLatinExt, unicodeRange: LATIN_EXT_RANGE, weights: "400" },
  ],
};

/** The Taka sign for every pair (STOREFRONT_TAKA_FONT): the sign of a price is never the device's. */
const TAKA_FILES: readonly FontFile[] = [
  { url: taka400, unicodeRange: "U+09F3", weights: REGULAR },
  { url: taka600, unicodeRange: "U+09F3", weights: HEAVY },
];
/** The sign at the height of the digits beside it: each text face's digits over the sign's own (0.67em). */
const TAKA_SIZE_ADJUST: Partial<Record<StorefrontFontKey, string>> = { figtree: "104%", jost: "104%", archivo: "102%" };

/** Names a device may know a font by, stretched to a family: `size` of its widths, then the family's own ascent, descent and line gap over it. */
interface Fallback {
  local: readonly string[];
  /** Left out: every weight. */
  weights?: string;
  size: number;
  ascent: number;
  descent: number;
  gap?: number;
}

// Measured on the files that ship with sentences of a shop, shaped as a browser shapes them (cut.py --metrics).
// Arial's widths hold for Liberation Sans (Linux has no Arial) and, within one in a hundred, for Roboto (Android has neither).
const SANS = ["Arial", "Liberation Sans", "Roboto"] as const;
const SANS_BOLD = ["Arial Bold", "Arial-BoldMT", "Liberation Sans Bold", "Roboto Bold", ...SANS] as const;
const FALLBACKS: Record<StorefrontFontKey, readonly Fallback[]> = {
  "hind-siliguri": [
    { local: SANS, weights: REGULAR, size: 95.38, ascent: 117.01, descent: 52.53 },
    { local: SANS_BOLD, weights: HEAVY, size: 92.63, ascent: 120.48, descent: 54.09 },
  ],
  figtree: [
    { local: SANS, weights: REGULAR, size: 100.4, ascent: 94.6, descent: 24.9 },
    { local: SANS_BOLD, weights: HEAVY, size: 94.83, ascent: 100.18, descent: 26.36 },
  ],
  "tiro-bangla": [{ local: ["Georgia", "Noto Serif"], size: 100.46, ascent: 75.15, descent: 24.39, gap: 32.85 }],
  "anek-bangla": [{ local: SANS_BOLD, size: 93.78, ascent: 133.29, descent: 65.69 }],
  "baloo-da-2": [{ local: SANS_BOLD, size: 92.92, ascent: 117.84, descent: 63.39 }],
  jost: [
    { local: SANS, weights: REGULAR, size: 96.35, ascent: 111.05, descent: 38.92 },
    { local: SANS_BOLD, weights: HEAVY, size: 96, ascent: 111.45, descent: 39.06 },
  ],
  archivo: [
    { local: SANS, weights: REGULAR, size: 97.62, ascent: 89.94, descent: 21.51 },
    { local: SANS_BOLD, weights: HEAVY, size: 94.32, ascent: 93.08, descent: 22.26 },
  ],
  "archivo-wide": [{ local: SANS_BOLD, size: 113.67, ascent: 77.24, descent: 18.48 }],
  fraunces: [{ local: ["Georgia", "Noto Serif"], size: 102, ascent: 95.89, descent: 25 }],
  gloock: [{ local: ["Georgia", "Noto Serif"], size: 101.94, ascent: 95.65, descent: 22.07 }],
};

/** Android's and most Linux systems' Bengali font, and Apple's, in this order (STOREFRONT_BENGALI_FALLBACKS). */
const NOTO = ["Noto Sans Bengali", "Noto Sans Bengali Regular", "NotoSansBengali-Regular"] as const;
const NOTO_BOLD = ["Noto Sans Bengali Bold", "NotoSansBengali-Bold", ...NOTO] as const;
const SANGAM = ["Bangla Sangam MN"] as const;
const SANGAM_BOLD = ["Bangla Sangam MN Bold", "BanglaSangamMN-Bold", ...SANGAM] as const;
type BengaliFallbacks = readonly [noto: readonly Fallback[], sangam: readonly Fallback[]];
const BENGALI_FALLBACKS: Partial<Record<StorefrontFontKey, BengaliFallbacks>> = {
  "hind-siliguri": [
    [{ local: NOTO, weights: REGULAR, size: 91.43, ascent: 122.06, descent: 54.79 }, { local: NOTO_BOLD, weights: HEAVY, size: 90.97, ascent: 122.68, descent: 55.07 }],
    [{ local: SANGAM, weights: REGULAR, size: 100.14, ascent: 111.44, descent: 50.03 }, { local: SANGAM_BOLD, weights: HEAVY, size: 99.2, ascent: 112.5, descent: 50.51 }],
  ],
  "tiro-bangla": [
    [{ local: NOTO, size: 96.62, ascent: 78.14, descent: 25.36, gap: 34.15 }],
    [{ local: SANGAM, size: 105.83, ascent: 71.34, descent: 23.15, gap: 31.18 }],
  ],
  "anek-bangla": [
    [{ local: NOTO_BOLD, size: 100.87, ascent: 123.92, descent: 61.07 }],
    [{ local: SANGAM_BOLD, size: 110, ascent: 113.64, descent: 56 }],
  ],
  "baloo-da-2": [
    [{ local: NOTO_BOLD, size: 96.93, ascent: 112.97, descent: 60.77 }],
    [{ local: SANGAM_BOLD, size: 105.7, ascent: 103.6, descent: 55.72 }],
  ],
};

/**
 * The device's Bengali font under one name, last in every stack
 * (STOREFRONT_BENGALI_SYSTEM_FONT): Windows' and any other the measured ones
 * leave out. With no named face the text took the platform's font search on
 * the first layout: 35-40 ms of the main thread on a laptop, four times that
 * on a phone. A named `local()` face resolves at once.
 */
const BENGALI_SYSTEM_FACES = [
  { weights: REGULAR, names: ["Nirmala UI", "Kohinoor Bangla", "Noto Sans Bengali UI", "Vrinda"] },
  { weights: HEAVY, names: ["Nirmala UI Bold", "Kohinoor Bangla Bold", "Noto Sans Bengali UI Bold", "Vrinda Bold", "Nirmala UI", "Kohinoor Bangla", "Noto Sans Bengali UI", "Vrinda"] },
] as const;

const local = (names: readonly string[]) => names.map((name) => `local("${name}")`).join(",");

function fontFace(family: string, file: FontFile, more = ""): string {
  return `@font-face{font-family:"${family}";font-weight:${file.weights};font-display:swap;src:url("${file.url}") format("woff2");unicode-range:${file.unicodeRange};${more}}`;
}

function fallbackFaces(family: string, faces: readonly Fallback[], range = ""): string[] {
  return faces.map(({ local: names, weights, size, ascent, descent, gap = 0 }) =>
    `@font-face{font-family:"${family}";${weights ? `font-weight:${weights};` : ""}src:${local(names)};size-adjust:${size}%;ascent-override:${ascent}%;descent-override:${descent}%;line-gap-override:${gap}%;${range}}`);
}

export interface ThemeFontAssets {
  /** `@font-face` rules for the pair's families and their fallbacks. */
  css: string;
  /** Font files to preload (the heading's Latin face). */
  preload: string[];
}

const cache = new Map<StorefrontTypePairing, ThemeFontAssets>();

/** The @font-face CSS and preloads a pair of lettering needs. Values are constants. */
export function themeFontAssets(pairing: StorefrontTypePairing): ThemeFontAssets {
  const cached = cache.get(pairing);
  if (cached) return cached;
  const { heading, text } = STOREFRONT_TYPE_PAIRING_SPECS[pairing];
  const rules: string[] = [];
  for (const key of storefrontPairingFonts(pairing)) {
    const { family } = STOREFRONT_FONTS[key];
    // A family that is there for its Bangla alone is never asked for a Latin letter.
    const latin = key === heading || key === text;
    for (const file of FONT_FILES[key]) if (latin || file.unicodeRange === BENGALI_RANGE) rules.push(fontFace(family, file));
    if (latin) rules.push(...fallbackFaces(`${family} Fallback`, FALLBACKS[key]));
    BENGALI_FALLBACKS[key]?.forEach((faces, at) => rules.push(...fallbackFaces(`${family} ${STOREFRONT_BENGALI_FALLBACKS[at]}`, faces, `unicode-range:${BENGALI_SYSTEM_RANGE};`)));
  }
  for (const file of TAKA_FILES) rules.push(fontFace(STOREFRONT_TAKA_FONT, file, `size-adjust:${TAKA_SIZE_ADJUST[text] ?? "100%"};`));
  for (const { weights, names } of BENGALI_SYSTEM_FACES) rules.push(`@font-face{font-family:"${STOREFRONT_BENGALI_SYSTEM_FONT}";font-weight:${weights};src:${local(names)};unicode-range:${BENGALI_SYSTEM_RANGE};}`);
  const assets = { css: rules.join(""), preload: FONT_FILES[heading].filter((file) => file.primary).map((file) => file.url) };
  cache.set(pairing, assets);
  return assets;
}
