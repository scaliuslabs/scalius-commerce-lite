// Files of an app (`ctx.files`, packages/plugin-sdk/docs/apps.md, "Files").
// Four ways in: staff give one to an admin form (a `file-field`: the
// dashboard sends it first, the platform types it from its bytes, and the form
// sends its id), a proven person gives one to a page of the app
// (page-files.ts), the app writes one (`create`, `append`), or the store fetches
// one from the app's approved hosts (`create({ from })`). An app reads only its
// own. Every file ends: at its `ttlSeconds`, with `ctx.files.delete`, or with
// the app; the platform's sweep then removes it. Here are the shapes and the
// slices of a read; what is checked when one is made is in app-files.ts. Free
// of zod. Part of the versioned plugin API.

import { BUYER_UPLOAD_ORPHAN_SECONDS } from "../buyer-uploads";
/** The most bytes one `ctx.files.read` answers (and its default `length`). */
export const PLUGIN_UPLOAD_READ_MAX_BYTES = 256 * 1024;
/** How long an upload the app never deleted is kept (the platform's sweep then deletes it). */
export const PLUGIN_UPLOAD_LIFETIME_SECONDS = BUYER_UPLOAD_ORPHAN_SECONDS;

/** What an app's file may be. The list only grows, at its end. */
export const PLUGIN_FILE_TYPES = [
  "text/csv", "text/plain", "application/json", "application/xml", "application/pdf",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", "image/png", "image/jpeg", "image/webp",
] as const;
export type PluginFileType = (typeof PLUGIN_FILE_TYPES)[number];

/** One of the app's files: given by staff or by a person on one of its pages, or made by the app. */
export interface PluginFile {
  id: string;
  /** Its name, cleaned, with the extension of its type. */
  name: string;
  /** A file somebody gave is typed from its bytes: `text/csv` is UTF-8 text without control characters or markup. */
  mediaType: PluginFileType;
  sizeBytes: number;
  /** The route whose form took it; null for a file the app made. */
  route: string | null;
  /**
   * Who gave it on one of your pages: the customer who was signed in, the
   * order they proved, or both; null for every other file. It is theirs: a
   * route hands it out to them alone. An id that comes back in a form is only
   * the form's word: act on it when this is who asks.
   */
  givenBy?: { customerId: string | null; orderId: string | null } | null;
  /** ISO 8601. */
  createdAt: string;
  /** When the platform deletes it unless the app deleted it before (ISO 8601). */
  expiresAt: string;
}

/** Whether a route may hand the file to whoever asks: one a person gave goes back to them alone, and any other is the app's to give. */
export function mayTakeFile(givenBy: PluginFile["givenBy"], asker: { customerId: string | null; orderId: string | null }): boolean {
  if (!givenBy) return true;
  return (givenBy.customerId !== null && givenBy.customerId === asker.customerId) || (givenBy.orderId !== null && givenBy.orderId === asker.orderId);
}

/** One slice of a file of text (`ctx.files.read`). */
export interface PluginFileSlice {
  /** The slice as text (a byte-order mark at the start of the file left out). */
  text: string;
  /** The byte offset the slice starts at. */
  offset: number;
  /** Where the next slice starts: pass it as `offset` (equals `sizeBytes` when `done`). */
  nextOffset: number;
  /** The slice reaches the end of the file. */
  done: boolean;
  sizeBytes: number;
}

const LINE_FEED = 0x0a;

/** Whether a byte starts a UTF-8 character (any byte but a continuation byte). */
function startsCharacter(byte: number): boolean {
  return (byte & 0xc0) !== 0x80;
}

/** The length of the UTF-8 sequence a lead byte opens. */
function sequenceLength(byte: number): number {
  if (byte < 0x80) return 1;
  if ((byte & 0xe0) === 0xc0) return 2;
  if ((byte & 0xf0) === 0xe0) return 3;
  return 4;
}

/**
 * Where a slice of `window` (the bytes from `offset`, at most the read's
 * length) ends: the whole window at the end of the file; otherwise just after
 * its last line feed, so every slice holds whole lines (a quoted CSV field
 * that spans lines is the app's to carry over); a window without a line
 * feed ends at its last whole UTF-8 character.
 */
export function pluginUploadSliceEnd(window: Uint8Array, atEnd: boolean): number {
  if (atEnd) return window.byteLength;
  const lastLineFeed = window.lastIndexOf(LINE_FEED);
  if (lastLineFeed >= 0) return lastLineFeed + 1;
  let lead = window.byteLength - 1;
  while (lead > 0 && !startsCharacter(window[lead]!)) lead -= 1;
  if (lead < 0) return 0;
  return lead + sequenceLength(window[lead]!) <= window.byteLength ? window.byteLength : lead;
}

const BYTE_ORDER_MARK = [0xef, 0xbb, 0xbf] as const;

/**
 * The slice `ctx.files.read` answers for the bytes read at `offset` (the
 * host and the test harness share it). `null` when `offset` falls inside a
 * character (never a `nextOffset` the platform answered).
 */
export function pluginUploadSlice(window: Uint8Array, offset: number, sizeBytes: number): PluginFileSlice | null {
  if (window.byteLength > 0 && !startsCharacter(window[0]!)) return null;
  const atEnd = offset + window.byteLength >= sizeBytes;
  const end = pluginUploadSliceEnd(window, atEnd);
  let body = window.subarray(0, end);
  if (offset === 0 && BYTE_ORDER_MARK.every((byte, index) => body[index] === byte)) body = body.subarray(BYTE_ORDER_MARK.length);
  const nextOffset = offset + end;
  return { text: new TextDecoder().decode(body), offset, nextOffset, done: nextOffset >= sizeBytes, sizeBytes };
}

/** The read's checked bounds, or a message for `files_invalid`. */
export function pluginUploadReadBounds(options: unknown): { ok: true; offset: number; length: number } | { ok: false; message: string } {
  const value = (options ?? {}) as { offset?: unknown; length?: unknown };
  if (typeof value !== "object" || Array.isArray(value)) return { ok: false, message: "options is { offset?, length? }." };
  const offset = value.offset ?? 0;
  const length = value.length ?? PLUGIN_UPLOAD_READ_MAX_BYTES;
  if (typeof offset !== "number" || !Number.isSafeInteger(offset) || offset < 0) return { ok: false, message: "offset is a whole number of bytes, from 0." };
  if (typeof length !== "number" || !Number.isSafeInteger(length) || length < 4 || length > PLUGIN_UPLOAD_READ_MAX_BYTES) {
    return { ok: false, message: `length is 4 to ${PLUGIN_UPLOAD_READ_MAX_BYTES} bytes.` };
  }
  return { ok: true, offset, length };
}
