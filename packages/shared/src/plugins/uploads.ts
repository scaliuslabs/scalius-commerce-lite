// Files of an app (`ctx.files`, packages/plugin-sdk/docs/apps.md, "Files").
// Three ways in: staff give one to an admin form (a `file-field`: the
// dashboard sends it first, the platform types it from its bytes, and the form
// sends its id), the app writes one (`create`, `append`), or the store fetches
// one from the app's approved hosts (`create({ from })`). An app reads only its
// own. Every file ends: at its `ttlSeconds`, with `ctx.files.delete`, or with
// the app; the platform's sweep then removes it. What the host and the test
// harness both check is here. Free of zod. Part of the versioned plugin API.

import { BUYER_UPLOAD_ORPHAN_SECONDS, safeFilename } from "../buyer-uploads";

/** File ids, as `ctx.files` takes them: 24 URL-safe characters after `fil_` (the app made it) or `bup_` (staff gave it). */
export const PLUGIN_FILE_ID_PATTERN = /^(?:fil|bup)_[A-Za-z0-9_-]{24}$/u;
export const PLUGIN_FILE_ID_RULE = "A file id is the `id` ctx.files.create answered, or a file field's value.";
/** The most bytes one `ctx.files.read` answers (and its default `length`). */
export const PLUGIN_UPLOAD_READ_MAX_BYTES = 256 * 1024;
/** How long an upload the app never deleted is kept (the platform's sweep then deletes it). */
export const PLUGIN_UPLOAD_LIFETIME_SECONDS = BUYER_UPLOAD_ORPHAN_SECONDS;

/** What a file an app makes may be. The list only grows, at its end. */
export const PLUGIN_FILE_TYPES = [
  "text/csv", "text/plain", "application/json", "application/xml", "application/pdf",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", "image/png", "image/jpeg",
] as const;
export type PluginFileType = (typeof PLUGIN_FILE_TYPES)[number];

/** What a file an app makes is held to, on every store. Its size, and what an app's files take together, are the store's (`storeLimits().plugins`). */
export const PLUGIN_FILE_LIMITS = {
  /** The bytes one `create` or `append` takes. */
  bytesPerCall: 1024 * 1024,
  /** Times a file can be added to: write a long export in larger pieces. */
  pieces: 500,
  /** Files of one app that have not ended. */
  files: 1_000,
  /** 72 hours unless the app says otherwise. */
  ttlSeconds: { default: BUYER_UPLOAD_ORPHAN_SECONDS, min: 60, max: 365 * 86_400 },
} as const;

/** What a route may answer as text that is not JSON (`{ text }`). Saved, never shown as a page. The list only grows, at its end. */
export const PLUGIN_ROUTE_TEXT_TYPES = ["application/xml", "text/csv", "text/plain"] as const;
export type PluginRouteTextType = (typeof PLUGIN_ROUTE_TEXT_TYPES)[number];

const EXTENSIONS: Readonly<Record<PluginFileType, string>> = {
  "text/csv": "csv", "text/plain": "txt", "application/json": "json", "application/xml": "xml", "application/pdf": "pdf",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": "xlsx", "image/png": "png", "image/jpeg": "jpg",
};
/** The bytes a file of the type starts with; a type of text has none. */
const SIGNATURES: Readonly<Partial<Record<PluginFileType, readonly number[]>>> = {
  "application/pdf": [0x25, 0x50, 0x44, 0x46, 0x2d],
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": [0x50, 0x4b, 0x03, 0x04],
  "image/png": [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a],
  "image/jpeg": [0xff, 0xd8, 0xff],
};

/** Whether `ctx.files.read` reads it: slices are text. */
export const isTextFile = (mediaType: string): boolean => (PLUGIN_FILE_TYPES as readonly string[]).includes(mediaType) && !(mediaType in SIGNATURES);

/** Why a file cannot be of the type it was given, from its first bytes; null when it can. */
export function pluginFileTypeProblem(mediaType: PluginFileType, start: Uint8Array): string | null {
  const signature = SIGNATURES[mediaType];
  return !signature || signature.every((byte, index) => start[index] === byte) ? null : `What was given is no ${mediaType} file: its first bytes are something else.`;
}

/** `data` as bytes, or a message for `files_invalid`. */
export function pluginFileBytes(data: unknown): { ok: true; bytes: Uint8Array } | { ok: false; message: string } {
  const bytes = typeof data === "string" ? new TextEncoder().encode(data) : data instanceof Uint8Array ? data : null;
  if (!bytes) return { ok: false, message: "data is text or a Uint8Array." };
  if (bytes.byteLength === 0) return { ok: false, message: "data is empty." };
  if (bytes.byteLength > PLUGIN_FILE_LIMITS.bytesPerCall) {
    return { ok: false, message: "One call takes 1 MiB. Create the file with the first piece and add the rest with ctx.files.append, a piece each step of a job." };
  }
  return { ok: true, bytes };
}

export interface CheckedPluginFile {
  /** Cleaned, with the extension of its type. */
  name: string;
  mediaType: PluginFileType;
  ttlSeconds: number;
  /** What the app wrote, or null when the store fetches it (`from`). */
  bytes: Uint8Array | null;
  from: { url: string; init: { method?: string; headers?: Record<string, string>; body?: string } } | null;
}

/** What `ctx.files.create` was given, checked, or a message for `files_invalid`. */
export function checkPluginFile(input: unknown): { ok: true; file: CheckedPluginFile } | { ok: false; message: string } {
  const no = (message: string) => ({ ok: false as const, message });
  if (typeof input !== "object" || input === null || Array.isArray(input)) return no("create({ name, mediaType, data }) or create({ name, mediaType, from: { url } }).");
  const { name, mediaType, ttlSeconds = PLUGIN_FILE_LIMITS.ttlSeconds.default, data, from, ...rest } = input as Record<string, unknown>;
  const unknown = Object.keys(rest)[0];
  if (unknown !== undefined) return no(`create takes no "${unknown}": name, mediaType, ttlSeconds, and data or from.`);
  if (typeof name !== "string" || name.trim() === "") return no("name is the file's name, as whoever saves it sees it: sales-2026-12.csv.");
  if (!(PLUGIN_FILE_TYPES as readonly unknown[]).includes(mediaType)) return no(`mediaType is one of ${PLUGIN_FILE_TYPES.join(", ")}.`);
  const { min, max } = PLUGIN_FILE_LIMITS.ttlSeconds;
  if (typeof ttlSeconds !== "number" || !Number.isInteger(ttlSeconds) || ttlSeconds < min || ttlSeconds > max) return no(`ttlSeconds is a whole number from ${min} to ${max} (a year).`);
  if ((data === undefined) === (from === undefined)) return no("Give data (what you wrote) or from (where the store fetches it), one of them.");
  const type = mediaType as PluginFileType;
  const file = { name: safeFilename(name, EXTENSIONS[type]), mediaType: type, ttlSeconds };
  if (data !== undefined) {
    const read = pluginFileBytes(data);
    if (!read.ok) return read;
    const problem = pluginFileTypeProblem(type, read.bytes);
    return problem ? no(problem) : { ok: true, file: { ...file, bytes: read.bytes, from: null } };
  }
  const { url, method = "GET", headers, body, ...more } = (typeof from === "object" && from !== null ? from : {}) as Record<string, unknown>;
  if (typeof url !== "string" || (method !== "GET" && method !== "POST") || Object.keys(more).length > 0) {
    return no("from is { url, method?, headers?, body? }: an https address on one of your allowedHosts, asked with GET or POST.");
  }
  // The request itself is checked where every request of an app is.
  const init = { method, ...(headers === undefined ? {} : { headers: headers as Record<string, string> }), ...(body === undefined ? {} : { body: body as string }) };
  return { ok: true, file: { ...file, bytes: null, from: { url, init } } };
}

/** `{ text }` of a route's answer, checked: null when it is right. */
export function pluginRouteTextProblem(value: unknown): string | null {
  const { mediaType, content, ...rest } = (typeof value === "object" && value !== null ? value : {}) as Record<string, unknown>;
  if (!(PLUGIN_ROUTE_TEXT_TYPES as readonly unknown[]).includes(mediaType) || typeof content !== "string" || Object.keys(rest).length > 0) {
    return `text is { mediaType, content }: mediaType one of ${PLUGIN_ROUTE_TEXT_TYPES.join(", ")}.`;
  }
  return new TextEncoder().encode(content).byteLength > PLUGIN_FILE_LIMITS.bytesPerCall ? "text.content is at most 1 MiB: write a longer one with ctx.files and answer { file: id }." : null;
}

/** What a route answers with, beside `status` and `headers`: one of `body`, `file` and `text`; null when it is right. */
export function pluginRouteAnswerProblem(surface: "admin" | "public" | "webhooks", response: { status?: unknown; body?: unknown; file?: unknown; text?: unknown }): string | null {
  const { status = 200, body, file, text } = response;
  if (file === undefined && text === undefined) return null;
  if ([body, file, text].filter((part) => part !== undefined).length > 1) return "A route answers one of body, file and text.";
  if (surface === "admin") return "An admin route answers JSON: give staff a file with ui.to.file(id), or screen.download(id) in a full screen.";
  if (file !== undefined && (typeof file !== "string" || !PLUGIN_FILE_ID_PATTERN.test(file))) return `file: ${PLUGIN_FILE_ID_RULE}`;
  if (typeof status !== "number" || status < 200 || status > 299 || status === 204 || status === 205) return "A route that answers file or text has a status from 200 to 299, not 204 or 205.";
  return text === undefined ? null : pluginRouteTextProblem(text);
}

/** One of the app's files: given by staff, or made by the app. */
export interface PluginFile {
  id: string;
  /** Its name, cleaned, with the extension of its type. */
  name: string;
  /** A file staff gave is typed from its bytes: `text/csv` is UTF-8 text without control characters or markup. */
  mediaType: PluginFileType;
  sizeBytes: number;
  /** The admin route whose form took it; null for a file the app made. */
  route: string | null;
  /** ISO 8601. */
  createdAt: string;
  /** When the platform deletes it unless the app deleted it before (ISO 8601). */
  expiresAt: string;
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
