/**
 * A file somebody took says where, when and with what. A shop's photo is
 * public, so these go before it is stored, while the picture stays as it came:
 * nothing is decoded, and its own data is copied, never written again. What a
 * picture is drawn with stays too: its colour profile (without it a photo in
 * wide colours turns dull) and how it is turned.
 *
 * Runs in the dashboard's browser and in the API. `still-photo.ts` is the
 * stricter road for a photo of a stranger: it refuses what is no whole picture
 * and keeps no profile.
 */
type Bytes = Uint8Array<ArrayBuffer>;

/**
 * The same photo without what says where, when and with what it was taken, as
 * the parts to write one after the other. They are views of `bytes`, so a file
 * of 20 MB is never in memory twice. A file that is no whole JPEG, PNG or WebP
 * comes back as it is.
 */
export function photoWithoutPlace(bytes: Bytes): Bytes[] {
  return jpegParts(bytes) ?? pngParts(bytes) ?? webpParts(bytes) ?? [bytes];
}

export const ascii = (bytes: Uint8Array, offset: number, length: number) =>
  String.fromCharCode(...bytes.subarray(offset, offset + length));
const letters = (text: string) => [...text].map((letter) => letter.charCodeAt(0));
const viewOf = (bytes: Uint8Array) => new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

/** Collects what stays; neighbours become one part. */
function keeper(bytes: Bytes) {
  const parts: Bytes[] = [];
  let from = 0;
  let to = 0;
  const close = () => { if (to > from) parts.push(bytes.subarray(from, to)); };
  return {
    keep(start: number, end: number) {
      if (start !== to) { close(); from = start; }
      to = end;
    },
    /** A block written here, in the place of one that goes. */
    add(block: Bytes) { close(); from = to = 0; parts.push(block); },
    done() { close(); return parts; },
  };
}

// ── The turn (EXIF orientation) ────────────────────────────────────────────

/** The orientation (1 to 8) an EXIF block names, from its TIFF header on, or null. */
export function exifTurn(view: DataView, tiff: number, end: number): number | null {
  if (tiff + 8 > end) return null;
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

/** An EXIF that says how to turn the picture and nothing else. */
const turnExif = (turn: number) => [
  0x4d, 0x4d, 0, 42, 0, 0, 0, 8,
  0, 1, 0x01, 0x12, 0, 3, 0, 0, 0, 1, 0, turn, 0, 0,
  0, 0, 0, 0,
];

// ── JPEG ───────────────────────────────────────────────────────────────────

const SOI = 0xd8;
const EOI = 0xd9;
const SOS = 0xda;
const EXIF_MARK = "Exif\0\0";

export const jpegTurnBlock = (turn: number): Bytes => Uint8Array.from([0xff, 0xe1, 0, 34, ...letters(EXIF_MARK), ...turnExif(turn)]);

/** Where the TIFF header of a JPEG's EXIF block starts; null for any other block. */
export const jpegExifAt = (bytes: Uint8Array, offset: number) =>
  bytes[offset + 1] === 0xe1 && ascii(bytes, offset + 4, 6) === EXIF_MARK ? offset + 10 : null;

/** Where the marker after a scan's data starts; -1 when the file ends inside it. */
export function scanEnd(bytes: Uint8Array, start: number): number {
  for (let at = bytes.indexOf(0xff, start); at >= 0 && at + 1 < bytes.byteLength; at = bytes.indexOf(0xff, at)) {
    const next = bytes[at + 1]!;
    if (next === 0xff) at += 1;
    else if (next === 0 || (next >= 0xd0 && next <= 0xd7)) at += 2; // a stuffed byte, a restart
    else return at;
  }
  return -1;
}

/** An application's block the colours are read with: how they are stored (JFIF, Adobe), and the profile. */
const isColourBlock = (bytes: Uint8Array, offset: number) =>
  (bytes[offset + 1] === 0xe0 && ascii(bytes, offset + 4, 5) === "JFIF\0")
  || (bytes[offset + 1] === 0xe2 && ascii(bytes, offset + 4, 12) === "ICC_PROFILE\0")
  || (bytes[offset + 1] === 0xee && ascii(bytes, offset + 4, 5) === "Adobe");

function jpegParts(bytes: Bytes): Bytes[] | null {
  if (bytes[0] !== 0xff || bytes[1] !== SOI) return null;
  const view = viewOf(bytes);
  const { keep, add, done } = keeper(bytes);
  keep(0, 2);
  let turn: number | null = null;
  let scanned = false;
  for (let offset = 2; offset + 2 <= bytes.byteLength;) {
    if (bytes[offset] !== 0xff) return null;
    const marker = bytes[offset + 1]!;
    if (marker === 0xff) { offset += 1; continue; } // a fill byte
    if (marker === EOI) {
      if (!scanned) return null;
      // Behind it a phone puts a second picture or a short film, each with a place of its own.
      keep(offset, offset + 2);
      return done();
    }
    if (offset + 4 > bytes.byteLength) return null;
    const length = view.getUint16(offset + 2);
    const end = offset + 2 + length;
    if (length < 2 || end > bytes.byteLength) return null;
    const next = marker === SOS ? scanEnd(bytes, end) : end;
    if (next < 0) return null;
    if (marker === SOS) scanned = true;
    const ofAnApp = marker === 0xfe || (marker >= 0xe0 && marker <= 0xef);
    if (!ofAnApp || isColourBlock(bytes, offset)) keep(offset, next);
    else if (turn === null) {
      const exif = jpegExifAt(bytes, offset);
      turn = exif === null ? null : exifTurn(view, exif, end);
      if (turn !== null && turn > 1) add(jpegTurnBlock(turn));
    }
    offset = next;
  }
  return null;
}

// ── PNG ────────────────────────────────────────────────────────────────────

export const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
/** What a PNG is drawn from: the picture, its colours, its measure and, in an animation, its frames. */
const PNG_DRAWN: ReadonlySet<string> = new Set([
  "IHDR", "PLTE", "IDAT", "IEND", "tRNS", "cHRM", "gAMA", "iCCP", "sBIT", "sRGB", "cICP", "mDCV", "cLLI", "bKGD", "hIST", "pHYs", "sPLT",
  "acTL", "fcTL", "fdAT",
]);

/** A PNG's checksum; only ever of the few bytes written here (`node:zlib` has it, a browser does not). */
function crc32(data: readonly number[]): number {
  let crc = -1;
  for (const byte of data) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
  }
  return ~crc >>> 0;
}

function pngTurnChunk(turn: number): Bytes {
  const data = [...letters("eXIf"), ...turnExif(turn)];
  const chunk = new Uint8Array(data.length + 8);
  const view = viewOf(chunk);
  view.setUint32(0, data.length - 4);
  chunk.set(data, 4);
  view.setUint32(data.length + 4, crc32(data));
  return chunk;
}

function pngParts(bytes: Bytes): Bytes[] | null {
  if (PNG_SIGNATURE.some((byte, index) => bytes[index] !== byte)) return null;
  const view = viewOf(bytes);
  const { keep, add, done } = keeper(bytes);
  keep(0, 8);
  let turn: number | null = null;
  for (let offset = 8; offset + 12 <= bytes.byteLength;) {
    const kind = ascii(bytes, offset + 4, 4);
    const end = offset + 12 + view.getUint32(offset);
    if (end > bytes.byteLength) return null;
    if (PNG_DRAWN.has(kind)) keep(offset, end);
    // An unknown chunk with a capital first letter is one the picture cannot be drawn without.
    else if (/^[A-Z]/.test(kind)) return null;
    else if (kind === "eXIf" && turn === null) {
      turn = exifTurn(view, offset + 8, end - 4);
      if (turn !== null && turn > 1) add(pngTurnChunk(turn));
    }
    if (kind === "IEND") return done();
    offset = end;
  }
  return null;
}

// ── WebP ───────────────────────────────────────────────────────────────────

const WEBP_DRAWN: ReadonlySet<string> = new Set(["VP8X", "ICCP", "ALPH", "VP8 ", "VP8L", "ANIM", "ANMF"]);
const WEBP_HAS_EXIF = 0x08;
const WEBP_HAS_XMP = 0x04;

function webpParts(bytes: Bytes): Bytes[] | null {
  if (bytes.byteLength < 20 || ascii(bytes, 0, 4) !== "RIFF" || ascii(bytes, 8, 4) !== "WEBP") return null;
  const view = viewOf(bytes);
  const whole = view.getUint32(4, true) + 8;
  if (whole > bytes.byteLength) return null;
  const head = bytes.slice(0, 12);
  /** The header that says what else the file holds; only a file with one may hold anything else. */
  let features: Bytes | null = null;
  let turn: number | null = null;
  const { keep, add, done } = keeper(bytes);
  add(head);
  let offset = 12;
  while (offset + 8 <= whole) {
    const kind = ascii(bytes, offset, 4);
    const data = offset + 8;
    const length = view.getUint32(offset + 4, true);
    const end = data + length + (length & 1);
    if (end > whole) return null;
    if (kind === "VP8X") {
      if (features || length < 10) return null;
      features = bytes.slice(offset, end);
      features[8]! &= ~(WEBP_HAS_EXIF | WEBP_HAS_XMP);
      add(features);
    } else if (WEBP_DRAWN.has(kind)) keep(offset, end);
    else if (kind === "EXIF" && features && turn === null) {
      // Some writers put a JPEG's mark before the block.
      turn = exifTurn(view, ascii(bytes, data, 6) === EXIF_MARK ? data + 6 : data, data + length);
      if (turn !== null && turn > 1) {
        const exif = turnExif(turn);
        features[8]! |= WEBP_HAS_EXIF;
        add(Uint8Array.from([...letters("EXIF"), exif.length, 0, 0, 0, ...exif]));
      }
    }
    offset = end;
  }
  if (offset !== whole) return null;
  const parts = done();
  viewOf(head).setUint32(4, parts.reduce((total, part) => total + part.byteLength, 0) - 8, true);
  return parts;
}

// ── MP4 ────────────────────────────────────────────────────────────────────

/** Where an MP4 keeps the place, the phone's name and other notes: under the film's box, or under one track's. */
const MP4_NOTES: ReadonlySet<string> = new Set(["udta", "meta"]);
/** Far above the index of any film of 100 MB. */
const MP4_INDEX_MAX_BYTES = 16 * 1024 * 1024;

/**
 * Where the names of the boxes stand in which an MP4 notes its place. Written
 * over with "free", each is a gap every player passes over, and no other byte
 * of the film moves. Reads the boxes' heads and the index, never the film.
 */
export async function mp4PlaceBoxes(size: number, read: (from: number, to: number) => Promise<Uint8Array>): Promise<number[]> {
  for (let at = 0; at + 8 <= size;) {
    const head = await read(at, Math.min(size, at + 16));
    const box = boxAt(viewOf(head), 0, size - at);
    if (!box) return [];
    if (ascii(head, 4, 4) !== "moov") { at += box.size; continue; }
    return box.size > MP4_INDEX_MAX_BYTES ? [] : notesIn(await read(at, at + box.size), box.head).map((name) => at + name);
  }
  return [];
}

/** The size of the box at `at`, with its head, when it lies within `end`. */
function boxAt(view: DataView, at: number, end: number): { size: number; head: number } | null {
  const short = view.getUint32(at);
  const head = short === 1 ? 16 : 8;
  if (at + head > view.byteLength) return null;
  const size = short === 1 ? Number(view.getBigUint64(at + 8)) : short === 0 ? end - at : short;
  return size >= head && at + size <= end ? { size, head } : null;
}

function notesIn(index: Uint8Array, start: number, end = index.byteLength): number[] {
  const view = viewOf(index);
  const names: number[] = [];
  for (let at = start; at + 8 <= end;) {
    const box = boxAt(view, at, end);
    if (!box) break;
    const kind = ascii(index, at + 4, 4);
    if (MP4_NOTES.has(kind)) names.push(at + 4);
    else if (kind === "trak") names.push(...notesIn(index, at + box.head, at + box.size));
    at += box.size;
  }
  return names;
}
