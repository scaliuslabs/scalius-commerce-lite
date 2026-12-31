/// <reference types="@jsquash/webp/emscripten-types.d.ts" />
import createEncoder from "@jsquash/webp/codec/enc/webp_enc_simd.js";
import type { EncodeOptions } from "@jsquash/webp/codec/enc/webp_enc.js";
import { defaultOptions } from "@jsquash/webp/meta.js";
import type { EncodeWebp } from "./photo-sizes";

/**
 * libwebp as WebAssembly. One encoder in every browser, because Safari's canvas
 * (every browser on an iPhone) answers PNG when asked for WebP, and a canvas
 * that does write WebP has no setting for true small colour.
 */
export async function loadWebpEncoder(wasm: { locateFile: () => string } | { wasmBinary: ArrayBuffer }): Promise<EncodeWebp> {
  const encoder = await createEncoder({ noInitialRun: true, ...wasm });
  return ({ data, width, height }, { quality, sharpColour, effort }) => {
    const options: EncodeOptions = { ...defaultOptions, quality, method: effort, use_sharp_yuv: sharpColour ? 1 : 0 };
    const file = encoder.encode(data as Uint8ClampedArray<ArrayBuffer>, width, height, options);
    if (!file) throw new Error("WebP encoding failed");
    return file as Uint8Array<ArrayBuffer>;
  };
}
