import {
  MEDIA_PROBE_ENCODING,
  mediaProbeWidth,
  mediaVariantEncoding,
  mediaVariantWidths,
  type MediaVariantEncoding,
} from "@scalius/shared/media-variants";
import { shrinker, type Pixels } from "./photo-resize";

/** A decoded photo, read a strip at a time: 12 megapixels are 48 MB as pixels. */
export interface PhotoRows {
  width: number;
  height: number;
  /** `count` whole rows from `top`. */
  read(top: number, count: number): ImageData["data"];
}

export type EncodeWebp = (pixels: Pixels, encoding: MediaVariantEncoding) => Uint8Array<ArrayBuffer>;

const STRIP_ROWS = 256;

/**
 * The photo at every width of its ladder. A size is made from the smallest one
 * at least twice as wide, or else from the original: no picture passes through
 * a chain of small steps, each of which would blur it a little more.
 */
export function photoSizes(photo: PhotoRows): Map<number, Pixels> {
  const heightAt = (width: number) => Math.max(1, Math.round((photo.height * width) / photo.width));
  const widths = mediaVariantWidths(photo.width).reverse();
  const sizes = new Map<number, Pixels>();
  const master = widths[0]!;
  const whole = master === photo.width ? new Uint8ClampedArray(photo.width * photo.height * 4) : null;
  const shrinkers = widths
    .filter((width) => width * 2 > master && width < photo.width)
    .map((width) => shrinker(photo.width, photo.height, width, heightAt(width)));
  for (let top = 0; top < photo.height; top += STRIP_ROWS) {
    const rows = photo.read(top, Math.min(STRIP_ROWS, photo.height - top));
    whole?.set(rows, top * photo.width * 4);
    for (const { add } of shrinkers) add(rows);
  }
  if (whole) sizes.set(master, { data: whole, width: photo.width, height: photo.height });
  for (const { pixels } of shrinkers) sizes.set(pixels.width, pixels);
  for (const width of widths) {
    if (sizes.has(width)) continue;
    const from = sizes.get([...sizes.keys()].filter((made) => made >= width * 2).at(-1)!)!;
    const { add, pixels } = shrinker(from.width, from.height, width, heightAt(width));
    add(from.data);
    sizes.set(width, pixels);
  }
  return sizes;
}

/** Every size as a WebP file. */
export function encodeSizes(sizes: ReadonlyMap<number, Pixels>, encode: EncodeWebp): Map<number, Blob> {
  const probe = sizes.get(mediaProbeWidth([...sizes.keys()].reverse()))!;
  const probeBits = encode(probe, MEDIA_PROBE_ENCODING).byteLength * 8;
  const bitsPerPixel = probeBits / (probe.width * probe.height);
  const files = new Map<number, Blob>();
  for (const [width, pixels] of sizes) {
    files.set(width, new Blob([encode(pixels, mediaVariantEncoding(width, bitsPerPixel))], { type: "image/webp" }));
  }
  return files;
}
