import wasmUrl from "@jsquash/webp/codec/enc/webp_enc_simd.wasm?url";
import type { EncodedMediaVariants } from "./media-variants";
import { groundWidth, photoGround } from "./photo-ground";
import { encodeSizes, photoSizes, type PhotoRows } from "./photo-sizes";
import { loadWebpEncoder } from "./webp-encoder";

/** What the page asks of one photo: all its sizes, or only its ground (of a photo that has its sizes). */
export interface PhotoTask {
  photo: Blob;
  want: "sizes" | "ground";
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
  const ground = photoGround(sizes.get(groundWidth([...sizes.keys()].reverse()))!);
  return { width: rows.width, height: rows.height, files: encodeSizes(sizes, encode), ground };
}

async function groundOf(photo: Blob): Promise<EncodedMediaVariants["ground"]> {
  const { width, height, read } = await opened(photo);
  return photoGround({ data: read(0, height), width, height });
}

addEventListener("message", ({ data: { photo, want } }: MessageEvent<PhotoTask>) => {
  void (want === "sizes" ? sizesOf(photo) : groundOf(photo)).catch(() => null).then((answer) => postMessage(answer));
});
