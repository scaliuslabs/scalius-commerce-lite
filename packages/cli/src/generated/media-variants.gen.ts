// Generated from packages/shared/src/media-variants.ts.
// Do not edit by hand.

/**
 * Pre-generated WebP renditions of uploaded images.
 *
 * Renditions live beside the untouched original object:
 *   media/<id>.<ext>             original upload (downloads, saved references)
 *   media/<id>.<ext>/<w>.webp    one rendition per width in mediaVariantWidths()
 *
 * The API publishes the largest rendition as the media URL. Because the width
 * ladder is fixed, that URL alone tells every consumer (storefront, admin,
 * feeds, rich content) which smaller renditions exist, so no transform service
 * and no extra metadata round-trip are needed. Any other URL is served as-is.
 *
 * On the store's own pages that URL also says what lies behind the thing on
 * the photo, as a fragment: `media/<id>.<ext>/1600.webp#white` (MEDIA_GROUNDS).
 * Every function here accepts the mark, and none passes it on: a rendition's
 * URL, a `srcset` and the original's URL never carry it.
 *
 * No Worker encodes images (there is no Cloudflare Images binding). The dashboard
 * browser and the CLI (a generated copy of this file in
 * packages/cli/src/generated, written by `pnpm generate:agent-contract`) encode
 * the ladder; an image without one is "pending" and serves its original.
 */

/**
 * A 1.2x geometric ladder: every step is at most 1.2x the one below it, so
 * any slot from 120 to 960 device pixels (a card 120-480 CSS px wide at DPR
 * 1 and 2, and at DPR 3 with the phone cap of about 2x) fetches at most 1.2x
 * the pixels it draws (the storefront's responsive-image test holds every
 * width). 1600 is the product page's zoom photo. Changing the ladder needs a
 * migration that re-renders stored images (0094 set this one): the ladder is
 * read from the published URL alone.
 */
export const MEDIA_VARIANT_WIDTHS = [144, 172, 206, 247, 296, 355, 426, 511, 613, 735, 882, 960, 1600] as const;
/** The largest (master) rendition; wider sources are scaled down to it. */
export const MEDIA_VARIANT_MAX_WIDTH = 2400;
/** Social, JSON-LD and catalog feed images: Google/Meta want ≥ 1200 px. */
export const MEDIA_DISCOVERY_IMAGE_WIDTH = 1200;

/** Widths to generate for a source image: ladder steps below the master, then the master. */
export function mediaVariantWidths(sourceWidth: number): number[] {
  const master = Math.min(Math.floor(sourceWidth), MEDIA_VARIANT_MAX_WIDTH);
  if (!Number.isSafeInteger(master) || master < 1) return [];
  return [...MEDIA_VARIANT_WIDTHS.filter((width) => width < master), master];
}

export interface MediaVariantEncoding {
  /** WebP quality, 1 to 100. */
  quality: number;
  /** Keep small coloured detail true (red print on white) where WebP halves the colour of a picture made smaller. */
  sharpColour: boolean;
  /** How hard libwebp tries, 0 to 6. */
  effort: number;
}

/** The rendition encoded first, as MEDIA_PROBE_ENCODING says: its weight tells how busy the photo is. */
export function mediaProbeWidth(widths: readonly number[]): number {
  return widths.includes(426) ? 426 : widths.at(-1)!;
}
export const MEDIA_PROBE_ENCODING: MediaVariantEncoding = { quality: 50, sharpColour: true, effort: 4 };

/**
 * How one rendition is encoded, from how many bits a pixel of the probe took.
 * Loss shows on calm photos (a soft shadow on white turns to blocks) and costs
 * them few bytes to avoid; busy ones (cloth, leaves) hide it and are heavy. So
 * calm photos get 80, busy ones 47, and the larger steps up to 960 more, since
 * a buyer looks at those closely: on 24 product photos each step weighs what
 * the same quality 75 for every photo did, and is nearer to the original. A
 * master above 1600 is half of the ladder's pixels, so it takes the quick way:
 * under half the time for 4 % more bytes.
 */
export function mediaVariantEncoding(width: number, probeBitsPerPixel: number): MediaVariantEncoding {
  if (width > 960) return { quality: 82, sharpColour: false, effort: width > 1600 ? 2 : 4 };
  const busy = Math.min(1, Math.max(0, (probeBitsPerPixel - 0.05) / 0.35));
  const least = 47 + Math.max(0, (width - 600) / 18);
  return { quality: Math.round(80 - (80 - least) * busy), sharpColour: true, effort: 4 };
}

export function mediaVariantObjectKey(objectKey: string, width: number): string {
  return `${objectKey}/${width}.webp`;
}

/**
 * What lies behind the thing on a photo, along its edge: the page's own white,
 * nothing (the edge is transparent), or anything else (a scene, a grey or
 * coloured studio wall).
 */
export const MEDIA_GROUNDS = ["white", "clear", "scene"] as const;
export type MediaGround = (typeof MEDIA_GROUNDS)[number];

const GROUND_MARK = /#(white|clear|scene)$/;

const VARIANT_PATH = /^(.*\.[A-Za-z0-9]{1,10})\/([1-9]\d{0,3})\.webp$/;

interface ParsedVariantUrl {
  base: string;
  /** The query and fragment, without the ground's mark. */
  suffix: string;
  widths: number[];
  ground: MediaGround | null;
}

function parseVariantUrl(marked: string): ParsedVariantUrl | null {
  const mark = GROUND_MARK.exec(marked);
  const url = mark ? marked.slice(0, mark.index) : marked;
  const suffixIndex = url.search(/[?#]/);
  const path = suffixIndex < 0 ? url : url.slice(0, suffixIndex);
  const match = VARIANT_PATH.exec(path);
  if (!match || !/(?:^|\/)media\//.test(match[1]!)) return null;
  const master = Number(match[2]);
  if (master > MEDIA_VARIANT_MAX_WIDTH) return null;
  return {
    base: match[1]!,
    suffix: suffixIndex < 0 ? "" : url.slice(suffixIndex),
    widths: mediaVariantWidths(master),
    ground: (mark?.[1] as MediaGround | undefined) ?? null,
  };
}

function variantAt(parsed: ParsedVariantUrl, width: number): string {
  return `${parsed.base}/${width}.webp${parsed.suffix}`;
}

/**
 * The smallest rendition at least `width` pixels wide (or the master when
 * none is). URLs without renditions are returned unchanged.
 */
export function mediaImageUrl(url: string | null | undefined, width: number): string {
  if (!url) return "";
  const parsed = parseVariantUrl(url);
  if (!parsed) return url;
  const chosen = parsed.widths.find((candidate) => candidate >= width)
    ?? parsed.widths.at(-1)!;
  return variantAt(parsed, chosen);
}

/** `srcset` for every rendition, or "" when the URL has none. */
export function mediaImageSrcSet(url: string | null | undefined): string {
  const parsed = url ? parseVariantUrl(url) : null;
  if (!parsed) return "";
  return parsed.widths
    .map((width) => `${variantAt(parsed, width)} ${width}w`)
    .join(", ");
}

/** The untouched upload behind a rendition URL (downloads, editing). */
export function mediaOriginalUrl(url: string | null | undefined): string {
  const parsed = url ? parseVariantUrl(url) : null;
  return parsed ? `${parsed.base}${parsed.suffix}` : url ?? "";
}

/** What lies behind the thing on this photo, as its URL says; null while nobody measured it, and for any other URL. */
export function mediaGroundOf(url: string | null | undefined): MediaGround | null {
  return url ? parseVariantUrl(url)?.ground ?? null : null;
}

/** The same address without the ground's mark, for whoever is not the store's own page. Any other URL is unchanged. */
export function withoutMediaGround<T extends string | null | undefined>(url: T): T {
  return (mediaGroundOf(url) ? url!.replace(GROUND_MARK, "") : url) as T;
}

/** A photo's published address with what was measured on it; an address without renditions takes no mark. */
export function withMediaGround(url: string, ground: MediaGround | null | undefined): string {
  const bare = withoutMediaGround(url);
  return ground && parseVariantUrl(bare) ? `${bare}#${ground}` : bare;
}

/** A raster file anywhere under a `media/` path segment (`media/<id>.<ext>`, older nested keys too). */
const MEDIA_RASTER_ORIGINAL = /(?:^|\/)media\/(?:[^?#]*\/)?[^/?#]+\.(?:avif|bmp|gif|jpe?g|png|tiff?|webp)$/i;

/**
 * A raster upload of our own media store served as uploaded (a legacy or
 * failed-rendition image, up to 2400px and ~1MB): a `media/` object with no
 * rendition suffix. A card shows it, loaded late and with its size kept, until
 * the render job the public read queues has made the smaller copies. External
 * URLs and vector files (SVG) are not ours to resize and return false.
 */
export function isUnrenderedMediaOriginal(url: string | null | undefined): boolean {
  if (!url || parseVariantUrl(url)) return false;
  const suffixIndex = url.search(/[?#]/);
  const path = suffixIndex < 0 ? url : url.slice(0, suffixIndex);
  // A rendition-shaped path outside the ladder is not an original either.
  return MEDIA_RASTER_ORIGINAL.test(path) && !/\.[A-Za-z0-9]{1,10}\/\d+\.webp$/.test(path);
}
