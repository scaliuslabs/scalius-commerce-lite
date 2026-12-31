import type { MeasuredPhoto } from "./photo-measure";
import type { PhotoTask } from "./photo-worker";

/** Images whose renditions are generated; GIFs keep their animation. */
const VARIANT_SOURCE_TYPES = new Set(["image/jpeg", "image/png", "image/webp", "image/avif"]);

export interface EncodedMediaVariants extends MeasuredPhoto {
  width: number;
  height: number;
  files: Map<number, Blob>;
}

export function canEncodeMediaVariants(mimeType: string): boolean {
  return VARIANT_SOURCE_TYPES.has(mimeType);
}

/** The photo being worked on, if any: the next one waits for it. */
let turn: Promise<unknown> = Promise.resolve();

/**
 * One photo in a worker of its own, one photo at a time, so ten photos of 12
 * megapixels need the memory of one: what the encoder took goes back to the
 * phone when its worker ends. Null when the browser cannot run the worker or
 * read the photo.
 */
function inWorker<Answer>(photo: Blob, want: PhotoTask["want"]): Promise<Answer | null> {
  const answer = turn.then(() => new Promise<Answer | null>((resolve) => {
    const worker = new Worker(new URL("./photo-worker.ts", import.meta.url), { type: "module" });
    const end = (result: Answer | null) => {
      worker.terminate();
      resolve(result);
    };
    worker.addEventListener("message", ({ data }: MessageEvent<Answer | null>) => end(data));
    // A script that does not load, or a phone out of memory.
    worker.addEventListener("error", () => end(null));
    worker.postMessage({ photo, want } satisfies PhotoTask);
  })).catch(() => null);
  turn = answer;
  return answer;
}

/**
 * Generates the fixed WebP rendition ladder in the browser and measures the
 * photo on the way. Null leaves the upload original-only until the
 * background pass of another tab or browser renders it.
 */
export function encodeMediaVariants(source: Blob): Promise<EncodedMediaVariants | null> {
  return inWorker(source, "sizes");
}

/** Measures a photo that has its renditions, on one of them; null when the browser cannot read it. */
export function measurePhoto(rendition: Blob): Promise<MeasuredPhoto | null> {
  return inWorker(rendition, "measure");
}
