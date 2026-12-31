import {
  mediaVariantQuality,
  mediaVariantWidths,
  type MediaFocus,
  type MediaGround,
} from "@scalius/shared/media-variants";
import { photoFocus } from "./photo-focus";
import { photoGround } from "./photo-ground";

/** Images whose renditions are generated; GIFs keep their animation. */
const VARIANT_SOURCE_TYPES = new Set(["image/jpeg", "image/png", "image/webp", "image/avif"]);

/** What the browser reads from a photo's pixels, on one of its smaller renditions. */
export interface MeasuredPhoto {
  /** What lies behind the thing on it. */
  ground: MediaGround;
  /** The point to keep in view when a frame cuts it. */
  focus: MediaFocus;
}

export interface EncodedMediaVariants extends MeasuredPhoto {
  width: number;
  height: number;
  files: Map<number, Blob>;
}

export function canEncodeMediaVariants(mimeType: string): boolean {
  return VARIANT_SOURCE_TYPES.has(mimeType);
}

/** The rendition a photo is measured on: small, and large enough that its edge is still the photo's. */
const MEASURED_WIDTH = 355;
const MEASURED_MIN_WIDTH = 200;

export function measuredWidth(widths: readonly number[]): number {
  return widths.includes(MEASURED_WIDTH) ? MEASURED_WIDTH : widths.find((width) => width >= MEASURED_MIN_WIDTH) ?? widths.at(-1)!;
}

type Surface = OffscreenCanvas | HTMLCanvasElement;

function createSurface(width: number, height: number): Surface {
  if (typeof OffscreenCanvas === "function") return new OffscreenCanvas(width, height);
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  return canvas;
}

function drawn(source: CanvasImageSource, width: number, height: number) {
  const surface = createSurface(width, height);
  const context = surface.getContext("2d") as
    | OffscreenCanvasRenderingContext2D
    | CanvasRenderingContext2D
    | null;
  if (!context) return null;
  context.imageSmoothingEnabled = true;
  context.imageSmoothingQuality = "high";
  context.drawImage(source, 0, 0, width, height);
  return { surface, context };
}

function measured(context: OffscreenCanvasRenderingContext2D | CanvasRenderingContext2D, width: number, height: number): MeasuredPhoto {
  const pixels = context.getImageData(0, 0, width, height);
  const ground = photoGround(pixels);
  return { ground, focus: photoFocus(pixels, ground) };
}

function encodeWebp(surface: Surface, quality: number): Promise<Blob | null> {
  if ("convertToBlob" in surface) {
    return surface.convertToBlob({ type: "image/webp", quality });
  }
  return new Promise((resolve) => surface.toBlob(resolve, "image/webp", quality));
}

/**
 * Generates the fixed WebP rendition ladder in the browser. Each step is drawn
 * from the next larger one, so every downscale is at most ~2.5x and stays
 * sharp; the photo is measured on the way. Returns null when the browser cannot
 * decode the file or cannot encode WebP; the upload then stays original-only (or the server fills in).
 */
export async function encodeMediaVariants(source: Blob): Promise<EncodedMediaVariants | null> {
  if (typeof createImageBitmap !== "function") return null;
  let bitmap: ImageBitmap | null = null;
  try {
    bitmap = await createImageBitmap(source, { imageOrientation: "from-image" });
    const { width, height } = bitmap;
    const files = new Map<number, Blob>();
    const widths = mediaVariantWidths(width);
    let measurement: MeasuredPhoto | null = null;
    let previous: CanvasImageSource = bitmap;
    for (const targetWidth of [...widths].reverse()) {
      const targetHeight = Math.max(1, Math.round((height * targetWidth) / width));
      const step = drawn(previous, targetWidth, targetHeight);
      if (!step) return null;
      const blob = await encodeWebp(step.surface, mediaVariantQuality(targetWidth));
      if (!blob || blob.type !== "image/webp") return null;
      files.set(targetWidth, blob);
      if (targetWidth === measuredWidth(widths)) measurement = measured(step.context, targetWidth, targetHeight);
      previous = step.surface;
    }
    return measurement ? { width, height, files, ...measurement } : null;
  } catch {
    return null;
  } finally {
    bitmap?.close();
  }
}

/** Measures a photo that has its renditions, on one of them; null when the browser cannot read it. */
export async function measurePhoto(rendition: Blob): Promise<MeasuredPhoto | null> {
  if (typeof createImageBitmap !== "function") return null;
  let bitmap: ImageBitmap | null = null;
  try {
    bitmap = await createImageBitmap(rendition);
    const { width, height } = bitmap;
    const step = drawn(bitmap, width, height);
    return step && measured(step.context, width, height);
  } catch {
    return null;
  } finally {
    bitmap?.close();
  }
}
