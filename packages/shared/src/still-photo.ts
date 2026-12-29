import { crc32 } from "node:zlib";

/**
 * What a stored photo is made of. The browser shrinks and re-encodes a photo
 * before it is sent (`browser-image.ts`); the API stores no byte it does not
 * know: it reads the container end to end and writes the photo again from the
 * parts a still picture needs. Everything else (where and when it was taken,
 * its maker's blocks, an embedded preview, anything after the picture) is
 * left out. No decoder: the picture data itself is copied as it came, so a
 * photo may still be broken inside. A PNG says so with its checksums; a JPEG
 * and a WebP have none.
 *
 * WebKit cannot encode WebP, so an iPhone sends JPEG, and Apple's encoder
 * writes an EXIF and a Photoshop block of its own into every one: a check
 * that refused such blocks would refuse every iPhone.
 */
export const STILL_PHOTO_TYPES = ["image/webp", "image/jpeg"] as const;
export type StillPhotoType = (typeof STILL_PHOTO_TYPES)[number];

export interface StillPhoto<T extends string = StillPhotoType> {
  mediaType: T;
  bytes: Uint8Array<ArrayBuffer>;
  width: number;
  height: number;
}

/** The photo written again from its own parts, or null when it is not a whole still WebP or JPEG. */
export function cleanStillPhoto(bytes: Uint8Array): StillPhoto | null {
  return sane(cleanWebp(bytes) ?? cleanJpeg(bytes));
}

/** What a chat channel may bring: no browser of ours has re-encoded it, and a screenshot is a PNG. */
export type ChannelPhotoType = StillPhotoType | "image/png";
/**
 * The most picture a phone takes by itself (50 megapixels, some 64): it opens into 260 MB, and a file of a hundred
 * bytes may say it does. More would stop the browser of whoever looks at it.
 */
const PHOTO_MAX_PIXELS = 65_000_000;
const sane = <T extends string>(photo: StillPhoto<T> | null) => photo && photo.width * photo.height <= PHOTO_MAX_PIXELS ? photo : null;

/** `cleanStillPhoto` for a photo a chat channel brought, or null when it is not a whole still JPEG, PNG or WebP of a sane size. */
export function cleanChannelPhoto(bytes: Uint8Array): StillPhoto<ChannelPhotoType> | null {
  return cleanStillPhoto(bytes) ?? sane(cleanPng(bytes));
}

const ascii = (bytes: Uint8Array, offset: number, length: number) =>
  String.fromCharCode(...bytes.subarray(offset, offset + length));

function join(parts: readonly Uint8Array[]): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(parts.reduce((total, part) => total + part.byteLength, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.byteLength;
  }
  return out;
}

// ── WebP ───────────────────────────────────────────────────────────────────

const WEBP_ALPHA = 0x10;
const WEBP_ANIMATION = 0x02;

function cleanWebp(bytes: Uint8Array): StillPhoto | null {
  if (bytes.byteLength < 30 || ascii(bytes, 0, 4) !== "RIFF" || ascii(bytes, 8, 4) !== "WEBP") return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (view.getUint32(4, true) + 8 !== bytes.byteLength) return null;
  const parts: Uint8Array[] = [];
  let size: { width: number; height: number } | null = null;
  let pictures = 0;
  for (let offset = 12; offset < bytes.byteLength;) {
    if (offset + 8 > bytes.byteLength) return null;
    const kind = ascii(bytes, offset, 4);
    const length = view.getUint32(offset + 4, true);
    const data = offset + 8;
    const end = data + length + (length & 1);
    if (end > bytes.byteLength) return null;
    let part = bytes.subarray(offset, end);
    if (kind === "VP8X") {
      if (parts.length > 0 || length !== 10 || bytes[data]! & WEBP_ANIMATION) return null;
      size = { width: 1 + u24(bytes, data + 4), height: 1 + u24(bytes, data + 7) };
      part = part.slice();
      part.set([bytes[data]! & WEBP_ALPHA, 0, 0, 0], 8); // no colour profile, EXIF or XMP follows
    } else if (kind === "VP8 " || kind === "VP8L") {
      const picture = kind === "VP8 " ? lossySize(view, data, length) : losslessSize(view, data, length);
      if (!picture || (pictures += 1) > 1) return null;
      // A still picture fills its canvas: a page must not keep room for one size and draw another.
      if (size && (size.width !== picture.width || size.height !== picture.height)) return null;
      size = picture;
    } else if (kind !== "ALPH") {
      offset = end;
      continue;
    }
    parts.push(part);
    offset = end;
  }
  if (!size || pictures !== 1 || size.width < 1 || size.height < 1) return null;
  const body = join(parts);
  const head = new Uint8Array(12);
  head.set(bytes.subarray(0, 12));
  new DataView(head.buffer).setUint32(4, body.byteLength + 4, true);
  return { mediaType: "image/webp", bytes: join([head, body]), ...size };
}

const u24 = (bytes: Uint8Array, offset: number) => bytes[offset]! | (bytes[offset + 1]! << 8) | (bytes[offset + 2]! << 16);

/** Frame tag (3 bytes), start code 9d 01 2a, then two 14-bit sizes. */
function lossySize(view: DataView, data: number, length: number) {
  if (length < 10 || view.getUint8(data + 3) !== 0x9d || view.getUint16(data + 4) !== 0x012a) return null;
  return { width: view.getUint16(data + 6, true) & 0x3fff, height: view.getUint16(data + 8, true) & 0x3fff };
}

function losslessSize(view: DataView, data: number, length: number) {
  if (length < 5 || view.getUint8(data) !== 0x2f) return null;
  const packed = view.getUint32(data + 1, true);
  return { width: (packed & 0x3fff) + 1, height: ((packed >>> 14) & 0x3fff) + 1 };
}

// ── JPEG ───────────────────────────────────────────────────────────────────

const SOI = 0xd8;
const EOI = 0xd9;
const SOS = 0xda;
/** The tables a scan is read with: Huffman, quantisation, restart interval. */
const TABLES: ReadonlySet<number> = new Set([0xc4, 0xdb, 0xdd]);
/** Baseline, extended and progressive frames: the ones every browser draws. */
const FRAMES: ReadonlySet<number> = new Set([0xc0, 0xc1, 0xc2]);
const END_OF_IMAGE = Uint8Array.of(0xff, EOI);

function cleanJpeg(bytes: Uint8Array): StillPhoto | null {
  if (bytes[0] !== 0xff || bytes[1] !== SOI) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const parts: Uint8Array[] = [];
  let size: { width: number; height: number } | null = null;
  let turn = 1;
  let scanned = false;
  for (let offset = 2; offset + 2 <= bytes.byteLength;) {
    if (bytes[offset] !== 0xff) return null;
    const marker = bytes[offset + 1]!;
    if (marker === 0xff) { offset += 1; continue; } // a fill byte
    if (marker === EOI) {
      if (!size || !scanned) return null;
      return {
        mediaType: "image/jpeg",
        bytes: join([Uint8Array.of(0xff, SOI), ...(turn === 1 ? [] : [turnBlock(turn)]), ...parts, END_OF_IMAGE]),
        // Turned by a quarter, the picture shows its height as its width.
        ...(turn > 4 ? { width: size.height, height: size.width } : size),
      };
    }
    if (offset + 4 > bytes.byteLength) return null;
    const length = view.getUint16(offset + 2);
    const end = offset + 2 + length;
    if (length < 2 || end > bytes.byteLength) return null;
    let next = end;
    if (marker === SOS) {
      if (!size) return null;
      next = scanEnd(bytes, end);
      if (next < 0) return null;
      scanned = true;
    } else if (FRAMES.has(marker)) {
      if (size || length < 8) return null;
      size = { height: view.getUint16(offset + 5), width: view.getUint16(offset + 7) };
      if (size.width < 1 || size.height < 1) return null;
    } else if (!TABLES.has(marker) && !isColourBlock(bytes, offset, length)) {
      // An application's block or a comment. The turn is all a picture needs of it.
      if (marker !== 0xfe && (marker < 0xe0 || marker > 0xef)) return null;
      if (marker === 0xe1 && !scanned) turn = exifTurn(view, offset + 4, end) ?? turn;
      offset = end;
      continue;
    }
    parts.push(bytes.subarray(offset, next));
    offset = next;
  }
  return null;
}

/** JFIF without its preview, and Adobe's: fixed blocks that say how the colours are stored. */
function isColourBlock(bytes: Uint8Array, offset: number, length: number): boolean {
  return (bytes[offset + 1] === 0xe0 && length === 16 && ascii(bytes, offset + 4, 5) === "JFIF\0")
    || (bytes[offset + 1] === 0xee && length === 14 && ascii(bytes, offset + 4, 5) === "Adobe");
}

/** Where the marker after a scan's data starts; -1 when the file ends inside it. */
function scanEnd(bytes: Uint8Array, start: number): number {
  for (let at = bytes.indexOf(0xff, start); at >= 0 && at + 1 < bytes.byteLength; at = bytes.indexOf(0xff, at)) {
    const next = bytes[at + 1]!;
    if (next === 0xff) at += 1;
    else if (next === 0 || (next >= 0xd0 && next <= 0xd7)) at += 2; // a stuffed byte, a restart
    else return at;
  }
  return -1;
}

/** The EXIF orientation (1 to 8) of a photo no browser turned upright, or null. */
function exifTurn(view: DataView, start: number, end: number): number | null {
  const tiff = start + 6;
  if (tiff + 8 > end || view.getUint32(start) !== 0x45786966) return null;
  const little = view.getUint16(tiff) === 0x4949;
  const list = tiff + view.getUint32(tiff + 4, little);
  if (list + 2 > end) return null;
  const count = view.getUint16(list, little);
  for (let entry = list + 2; entry + 12 <= end && entry < list + 2 + count * 12; entry += 12) {
    if (view.getUint16(entry, little) !== 0x0112) continue;
    const turn = view.getUint16(entry + 8, little);
    return turn >= 1 && turn <= 8 ? turn : null;
  }
  return null;
}

/** An EXIF block that says how to turn the picture and nothing else. */
function turnBlock(turn: number): Uint8Array {
  return Uint8Array.of(
    0xff, 0xe1, 0, 34, 0x45, 0x78, 0x69, 0x66, 0, 0,
    0x4d, 0x4d, 0, 42, 0, 0, 0, 8,
    0, 1, 0x01, 0x12, 0, 3, 0, 0, 0, 1, 0, turn, 0, 0,
    0, 0, 0, 0,
  );
}

// ── PNG ────────────────────────────────────────────────────────────────────

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
/** What the picture is drawn from. An animation's frames, text, time and EXIF are left out: it becomes its still picture. */
const PNG_PARTS: ReadonlySet<string> = new Set(["IHDR", "PLTE", "tRNS", "IDAT", "IEND"]);

/** A zlib header as a PNG has it: deflate, a window of at most 32 KiB, no dictionary, its own check right. */
const isPacked = (header: number) => ((header >>> 8) & 0x0f) === 8 && header >>> 12 <= 7 && (header & 0x20) === 0 && header % 31 === 0;

function cleanPng(bytes: Uint8Array): StillPhoto<"image/png"> | null {
  if (PNG_SIGNATURE.some((byte, index) => bytes[index] !== byte)) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const parts: Uint8Array[] = [bytes.subarray(0, 8)];
  let size: { width: number; height: number } | null = null;
  let picture = false;
  for (let offset = 8; offset + 12 <= bytes.byteLength;) {
    const length = view.getUint32(offset);
    const kind = ascii(bytes, offset + 4, 4);
    const end = offset + 12 + length;
    if (end > bytes.byteLength) return null;
    if ((size === null) !== (kind === "IHDR")) return null;
    if (kind === "IHDR") {
      if (length !== 13) return null;
      size = { width: view.getUint32(offset + 8), height: view.getUint32(offset + 12) };
      if (size.width < 1 || size.height < 1) return null;
    }
    // The picture is one packed stream, and its first two bytes say so.
    if (kind === "IDAT" && !picture) picture = length >= 2 && isPacked(view.getUint16(offset + 8));
    if (PNG_PARTS.has(kind)) {
      if (crc32(bytes.subarray(offset + 4, end - 4)) !== view.getUint32(end - 4)) return null;
      parts.push(bytes.subarray(offset, end));
    }
    // An unknown chunk with a capital first letter is one the picture cannot be drawn without.
    else if (/^[A-Z]/.test(kind)) return null;
    if (kind === "IEND") return size && picture && length === 0 ? { mediaType: "image/png", bytes: join(parts), ...size } : null;
    offset = end;
  }
  return null;
}
