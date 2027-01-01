import type { MeasuredPhoto } from "./photo-measure";
import type { PhotoTask } from "./photo-worker";

/** Images whose renditions are generated; GIFs keep their animation. */
const VARIANT_SOURCE_TYPES = new Set(["image/jpeg", "image/png", "image/webp", "image/avif"]);

export interface EncodedMediaVariants extends MeasuredPhoto {
  width: number;
  height: number;
  files: Map<number, Blob>;
}

function canEncodeMediaVariants(mimeType: string): boolean {
  return VARIANT_SOURCE_TYPES.has(mimeType);
}

/** Photos every browser knows: one it cannot open is broken, and no news of the browser's age (AVIF). */
const KNOWN_TYPES = new Set(["image/jpeg", "image/png", "image/webp", "image/gif"]);

/** The photo being worked on, if any: the next one waits for it. */
let turn: Promise<unknown> = Promise.resolve();

/**
 * One photo in a worker of its own, one photo at a time, so ten photos of 12
 * megapixels need the memory of one: what the encoder took goes back to the
 * phone when its worker ends. Null when the browser cannot run the worker,
 * "refused" when it made no picture of the photo.
 */
function inWorker<Answer>(photo: Blob, want: PhotoTask["want"]): Promise<Answer | "refused" | null> {
  const answer = turn.then(() => new Promise<Answer | "refused" | null>((resolve) => {
    const worker = new Worker(new URL("./photo-worker.ts", import.meta.url), { type: "module" });
    const end = (result: Answer | "refused" | null) => {
      worker.terminate();
      resolve(result);
    };
    worker.addEventListener("message", ({ data }: MessageEvent<Answer | "refused" | null>) => end(data));
    // A script that does not load, or a phone out of memory.
    worker.addEventListener("error", () => end(null));
    worker.postMessage({ photo, want } satisfies PhotoTask);
  })).catch(() => null);
  turn = answer;
  return answer;
}

const orNull = <Answer>(answer: Answer | "refused" | null) => answer === "refused" ? null : answer;

/**
 * Generates the fixed WebP rendition ladder in the browser and measures the
 * photo on the way. Null leaves the upload original-only until the
 * background pass of another tab or browser renders it.
 */
export async function encodeMediaVariants(source: Blob): Promise<EncodedMediaVariants | null> {
  return orNull(await inWorker<EncodedMediaVariants>(source, "sizes"));
}

/** `encodeMediaVariants` for a photo about to be stored: "broken" when nobody could open it. A GIF is only opened. */
export async function preparePhoto(photo: File): Promise<EncodedMediaVariants | "broken" | null> {
  const answer = await inWorker<EncodedMediaVariants>(photo, canEncodeMediaVariants(photo.type) ? "sizes" : "open");
  return answer === "refused" && KNOWN_TYPES.has(photo.type) && await fitsInMemory(photo) ? "broken" : orNull(answer);
}

/**
 * Whether the picture a file says it holds would fit in the memory there is:
 * then the browser refused it for what is in it. An image element reads a
 * photo's size without opening it; a file it finds none in holds no picture.
 */
async function fitsInMemory(photo: Blob): Promise<boolean> {
  const address = URL.createObjectURL(photo);
  try {
    const pixels = await new Promise<number>((resolve) => {
      const image = new Image();
      image.onload = () => resolve(image.naturalWidth * image.naturalHeight);
      image.onerror = () => resolve(0);
      image.src = address;
    });
    return new Uint8Array(pixels * 4).byteLength === pixels * 4;
  } catch {
    return false;
  } finally {
    URL.revokeObjectURL(address);
  }
}

/** Measures a photo that has its renditions, on one of them; null when the browser cannot read it. */
export async function measurePhoto(rendition: Blob): Promise<MeasuredPhoto | null> {
  return orNull(await inWorker<MeasuredPhoto>(rendition, "measure"));
}
