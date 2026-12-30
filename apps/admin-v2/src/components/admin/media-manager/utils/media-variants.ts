import {
  mediaVariantQuality,
  mediaVariantWidths,
  type MediaGround,
} from "@scalius/shared/media-variants";
import { photoGround } from "./photo-ground";

/** Images whose renditions are generated; GIFs keep their animation. */
const VARIANT_SOURCE_TYPES = new Set(["image/jpeg", "image/png", "image/webp", "image/avif"]);

export interface EncodedMediaVariants {
  width: number;
  height: number;
  files: Map<number, Blob>;
  /** What lies behind the thing on the photo, measured on one of the smaller steps. */
  ground: MediaGround;
}

export function canEncodeMediaVariants(mimeType: string): boolean {
  return VARIANT_SOURCE_TYPES.has(mimeType);
}

/** The rendition a photo's ground is measured on: small, and large enough that its edge is still the photo's. */
const GROUND_WIDTH = 355;
const GROUND_MIN_WIDTH = 200;

export function groundWidth(widths: readonly number[]): number {
  return widths.includes(GROUND_WIDTH) ? GROUND_WIDTH : widths.find((width) => width >= GROUND_MIN_WIDTH) ?? widths.at(-1)!;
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

function encodeWebp(surface: Surface, quality: number): Promise<Blob | null> {
  if ("convertToBlob" in surface) {
    return surface.convertToBlob({ type: "image/webp", quality });
  }
  return new Promise((resolve) => surface.toBlob(resolve, "image/webp", quality));
}

/**
 * Generates the fixed WebP rendition ladder in the browser. Each step is drawn
 * from the next larger one, so every downscale is at most ~2.5x and stays
 * sharp; its ground is measured on the way. Returns null when the browser cannot decode the file or cannot
 * encode WebP; the upload then stays original-only (or the server fills in).
 */
export async function encodeMediaVariants(source: Blob): Promise<EncodedMediaVariants | null> {
  if (typeof createImageBitmap !== "function") return null;
  let bitmap: ImageBitmap | null = null;
  try {
    bitmap = await createImageBitmap(source, { imageOrientation: "from-image" });
    const { width, height } = bitmap;
    const files = new Map<number, Blob>();
    const widths = mediaVariantWidths(width);
    let ground: MediaGround | null = null;
    let previous: CanvasImageSource = bitmap;
    for (const targetWidth of [...widths].reverse()) {
      const targetHeight = Math.max(1, Math.round((height * targetWidth) / width));
      const step = drawn(previous, targetWidth, targetHeight);
      if (!step) return null;
      const blob = await encodeWebp(step.surface, mediaVariantQuality(targetWidth));
      if (!blob || blob.type !== "image/webp") return null;
      files.set(targetWidth, blob);
      if (targetWidth === groundWidth(widths)) ground = photoGround(step.context.getImageData(0, 0, targetWidth, targetHeight));
      previous = step.surface;
    }
    return ground ? { width, height, files, ground } : null;
  } catch {
    return null;
  } finally {
    bitmap?.close();
  }
}

/** The ground of a photo that has its renditions, from one of them; null when the browser cannot read it. */
export async function measureGround(rendition: Blob): Promise<MediaGround | null> {
  if (typeof createImageBitmap !== "function") return null;
  let bitmap: ImageBitmap | null = null;
  try {
    bitmap = await createImageBitmap(rendition);
    const { width, height } = bitmap;
    const step = drawn(bitmap, width, height);
    return step && photoGround(step.context.getImageData(0, 0, width, height));
  } catch {
    return null;
  } finally {
    bitmap?.close();
  }
}
