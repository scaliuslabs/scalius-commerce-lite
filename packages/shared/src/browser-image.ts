/**
 * The browser image pipeline for uploads no Worker re-encodes (chat photos).
 * A Worker has no image service: the dashboard and the storefront scale a
 * photo down and encode it on the buyer's or staff member's own device before
 * it is sent, as WebP, or as JPEG where the browser cannot make WebP (every
 * browser on an iPhone: WebKit answers PNG when asked for it).
 *
 * Browser-only (needs `createImageBitmap` and a canvas). Every failure returns
 * null so the caller can send the original and let the API give its reason.
 */

/** Longest edge kept; larger photos are scaled down. */
export const BROWSER_IMAGE_MAX_EDGE_PX = 2560;
const WEBP_QUALITY = 0.82;
/** JPEG needs more bytes for the same picture: the first quality that stays under a megabyte, else the last. */
const JPEG_QUALITIES = [0.82, 0.7, 0.55] as const;
const JPEG_AIM_BYTES = 1024 * 1024;

type Surface = OffscreenCanvas | HTMLCanvasElement;

function createSurface(width: number, height: number): Surface {
  if (typeof OffscreenCanvas === "function") return new OffscreenCanvas(width, height);
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  return canvas;
}

/** The surface as `type`; null when this browser cannot encode it (it answers another type, not an error). */
async function encode(surface: Surface, type: string, quality: number): Promise<Blob | null> {
  const blob = "convertToBlob" in surface
    ? await surface.convertToBlob({ type, quality })
    : await new Promise<Blob | null>((resolve) => surface.toBlob(resolve, type, quality));
  return blob?.type === type ? blob : null;
}

async function encodeJpeg(surface: Surface, context: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D): Promise<Blob | null> {
  // JPEG has no transparency: what shows through is white, not black.
  context.globalCompositeOperation = "destination-over";
  context.fillStyle = "#fff";
  context.fillRect(0, 0, surface.width, surface.height);
  let blob: Blob | null = null;
  for (const quality of JPEG_QUALITIES) {
    blob = await encode(surface, "image/jpeg", quality);
    if (!blob || blob.size <= JPEG_AIM_BYTES) break;
  }
  return blob;
}

/**
 * `file` scaled to at most `BROWSER_IMAGE_MAX_EDGE_PX` on its longest side,
 * turned upright, and encoded as a still `<name>.webp` or `<name>.jpg` (always
 * the latter for `type`); null when the browser cannot read the picture.
 */
export async function preparePhoto(file: File, type?: "image/jpeg"): Promise<File | null> {
  if (typeof createImageBitmap !== "function") return null;
  let bitmap: ImageBitmap | null = null;
  try {
    // An older browser that does not know "from-image" refuses the option; its default is the same.
    bitmap = await createImageBitmap(file, { imageOrientation: "from-image" }).catch(() => createImageBitmap(file));
    const longest = Math.max(bitmap.width, bitmap.height);
    const scale = longest > BROWSER_IMAGE_MAX_EDGE_PX ? BROWSER_IMAGE_MAX_EDGE_PX / longest : 1;
    const width = Math.max(1, Math.round(bitmap.width * scale));
    const height = Math.max(1, Math.round(bitmap.height * scale));
    const surface = createSurface(width, height);
    const context = surface.getContext("2d") as OffscreenCanvasRenderingContext2D | CanvasRenderingContext2D | null;
    if (!context) return null;
    context.imageSmoothingEnabled = true;
    context.imageSmoothingQuality = "high";
    context.drawImage(bitmap, 0, 0, width, height);
    const blob = (type ? null : await encode(surface, "image/webp", WEBP_QUALITY)) ?? await encodeJpeg(surface, context);
    if (!blob) return null;
    const base = file.name.replace(/\.[A-Za-z0-9]{1,5}$/, "") || "photo";
    return new File([blob], `${base}.${blob.type === "image/webp" ? "webp" : "jpg"}`, { type: blob.type });
  } catch {
    return null;
  } finally {
    bitmap?.close();
  }
}
