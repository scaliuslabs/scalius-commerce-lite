// What the host and the test harness both check of a file an app makes
// (`ctx.files.create`, `append`) and of a route that answers one (uploads.ts
// has the shapes). Free of zod, and apart from what the manifest's reader loads.
import { BUYER_UPLOAD_ORPHAN_SECONDS, safeFilename } from "../buyer-uploads";
import { PLUGIN_FILE_ID_PATTERN, PLUGIN_FILE_ID_RULE } from "./ids";
import { PLUGIN_FILE_TYPES, type PluginFileType } from "./uploads";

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
  "image/webp": "webp",
};
/** The bytes a file of the type starts with (null: any byte); a type of text has none. */
const SIGNATURES: Readonly<Partial<Record<PluginFileType, readonly (number | null)[]>>> = {
  "application/pdf": [0x25, 0x50, 0x44, 0x46, 0x2d],
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": [0x50, 0x4b, 0x03, 0x04],
  "image/png": [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a],
  "image/jpeg": [0xff, 0xd8, 0xff],
  "image/webp": [0x52, 0x49, 0x46, 0x46, null, null, null, null, 0x57, 0x45, 0x42, 0x50],
};

/** Whether `ctx.files.read` reads it: slices are text. */
export const isTextFile = (mediaType: string): boolean => (PLUGIN_FILE_TYPES as readonly string[]).includes(mediaType) && !(mediaType in SIGNATURES);

/** Why a file cannot be of the type it was given, from its first bytes; null when it can. */
export function pluginFileTypeProblem(mediaType: PluginFileType, start: Uint8Array): string | null {
  const signature = SIGNATURES[mediaType];
  return !signature || signature.every((byte, index) => byte === null || start[index] === byte) ? null : `What was given is no ${mediaType} file: its first bytes are something else.`;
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
