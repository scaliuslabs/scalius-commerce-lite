import wasmUrl from "@jsquash/webp/codec/enc/webp_enc_simd.wasm?url";
import type { EncodedMediaVariants } from "./media-variants";
import { measured, measuredWidth, type MeasuredPhoto } from "./photo-measure";
import { encodeSizes, photoSizes, type PhotoRows } from "./photo-sizes";
import { loadWebpEncoder } from "./webp-encoder";

/** What the page asks of one photo: all its sizes, or only what is measured on it (of a photo that has its sizes). */
export interface PhotoTask {
  photo: Blob;
  want: "sizes" | "measure";
}

/** The browser decodes and turns the photo upright; its pixels leave the bitmap a strip at a time. */
async function opened(photo: Blob): Promise<PhotoRows & { close(): void }> {
  const bitmap = await createImageBitmap(photo, { imageOrientation: "from-image" });
  const { width, height } = bitmap;
  let strip: OffscreenCanvasRenderingContext2D | null = null;
  return {
    width,
    height,
    read(top, count) {
      strip ??= new OffscreenCanvas(width, count).getContext("2d", { willReadFrequently: true })!;
      strip.clearRect(0, 0, width, count);
      strip.drawImage(bitmap, 0, -top);
      return strip.getImageData(0, 0, width, count).data;
    },
    close: () => bitmap.close(),
  };
}

async function sizesOf(photo: Blob): Promise<EncodedMediaVariants> {
  const [rows, encode] = await Promise.all([opened(photo), loadWebpEncoder({ locateFile: () => wasmUrl })]);
  const sizes = photoSizes(rows);
  rows.close();
  const measurement = measured(sizes.get(measuredWidth([...sizes.keys()].reverse()))!);
  return { width: rows.width, height: rows.height, files: encodeSizes(sizes, encode), ...measurement };
}

async function measurementOf(photo: Blob): Promise<MeasuredPhoto> {
  const { width, height, read } = await opened(photo);
  return measured({ data: read(0, height), width, height });
}

addEventListener("message", ({ data: { photo, want } }: MessageEvent<PhotoTask>) => {
  void (want === "sizes" ? sizesOf(photo) : measurementOf(photo)).catch(() => null).then((answer) => postMessage(answer));
});
