/** The one thing this package takes from Node: a checksum the runtime computes itself (still-photo.ts, on the server only). */
declare module "node:zlib" {
  export function crc32(data: Uint8Array, value?: number): number;
}
