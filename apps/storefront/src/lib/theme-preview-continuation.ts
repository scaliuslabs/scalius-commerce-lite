/**
 * Redeems a dashboard theme preview continuation: a page of the storefront
 * receives the one-time code from the dashboard window by postMessage and
 * POSTs it here from the storefront's own origin; the code is exchanged
 * through service auth for the cookie-only preview bearer. Two places use
 * it: `/theme-preview/continue` (a new tab: the relay page, landing on the
 * preview canvas) and `/theme-preview/embed` (the theme editor's canvas,
 * theme-preview-embed.ts: a partitioned cookie its frames can carry, and
 * when it ends).
 */
import { apiFetch } from "@/lib/api/transport";
import { getRuntimeApiBaseUrl, getRuntimeDashboardUrl, getWorkerEnv } from "@/lib/api/runtime";
import { THEME_PREVIEW_COOKIE_MAX_AGE_SECONDS, createThemePreviewCookieHeader, themePreviewCookieKey } from "@/lib/theme-preview-cookie";
import {
  browserContinuationRelayResponse,
  isTrustedBrowserContinuationPostOrigin,
} from "@/lib/browser-continuation-relay";
import {
  normalizeThemePreviewDevice,
  normalizeThemePreviewRoutePath,
} from "@/lib/theme-preview-route";
import { readBoundedText } from "@/lib/bounded-body";
import { isRecord } from "@/lib/is-record";
import { THEME_PREVIEW_CODE } from "@scalius/shared/theme-editor-bridge";

const MAX_FORM_BYTES = 2_048;
const FORM_CONTENT_TYPE = "application/x-www-form-urlencoded";
const THEME_PREVIEW_PRIVATE_HEADERS = {
  "Cache-Control": "private, no-cache, no-store, must-revalidate",
  "Content-Security-Policy": "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
  "Referrer-Policy": "no-referrer",
  "X-Content-Type-Options": "nosniff",
  "X-Robots-Tag": "noindex, nofollow, noarchive",
};

function textResponse(message: string, status: number, extraHeaders?: HeadersInit): Response {
  return new Response(message, {
    status,
    headers: {
      ...THEME_PREVIEW_PRIVATE_HEADERS,
      "Content-Type": "text/plain; charset=utf-8",
      ...extraHeaders,
    },
  });
}

const invalid = () => textResponse("Invalid theme preview continuation.", 400);

function unavailable(): Response {
  return textResponse("Theme preview continuation is unavailable or expired.", 410);
}

/** The form's fields, or null when it has another set of them or one twice. */
function exactFields<Name extends string>(form: URLSearchParams, names: readonly Name[]): Record<Name, string> | null {
  if ([...form.keys()].length !== names.length || !names.every((name) => form.has(name))) return null;
  return Object.fromEntries(names.map((name) => [name, form.get(name)])) as Record<Name, string>;
}

function hasBoundedFormBody(request: Request, body: string): boolean {
  const actualLength = new TextEncoder().encode(body).byteLength;
  if (actualLength < 1 || actualLength > MAX_FORM_BYTES) return false;

  const declaredLength = request.headers.get("Content-Length");
  if (declaredLength !== null) {
    const parsedLength = Number(declaredLength);
    if (
      !Number.isInteger(parsedLength) ||
      parsedLength !== actualLength ||
      parsedLength < 1 ||
      parsedLength > MAX_FORM_BYTES
    ) {
      return false;
    }
  }
  return true;
}

function originOf(value: string | undefined): string {
  try {
    return new URL(value ?? "").origin;
  } catch {
    return "";
  }
}

const RELAY_FIELDS = [
  { name: "continuationCode", pattern: THEME_PREVIEW_CODE.source, maxBytes: 52 },
  { name: "path", pattern: "^/[^\\r\\n]{0,511}$", maxBytes: 512 },
  { name: "device", pattern: "^(?:full|desktop|mobile)$", maxBytes: 7 },
];

/** A new tab's relay page: it answers its opener, the dashboard or the API's agent flow. */
export function themePreviewRelayResponse(): Promise<Response> {
  return browserContinuationRelayResponse(RELAY_FIELDS, [originOf(getRuntimeDashboardUrl()), originOf(getRuntimeApiBaseUrl())].filter(Boolean));
}

/** The posted form, or the response that refuses the request. */
async function readForm(request: Request): Promise<URLSearchParams | Response> {
  if (!isTrustedBrowserContinuationPostOrigin(request)) return textResponse("Forbidden", 403);
  const contentType = request.headers.get("Content-Type")?.split(";", 1)[0]?.trim().toLowerCase();
  if (contentType !== FORM_CONTENT_TYPE) return invalid();
  const read = await readBoundedText(request, MAX_FORM_BYTES);
  return read.ok && hasBoundedFormBody(request, read.value) ? new URLSearchParams(read.value) : invalid();
}

/** Trades the one-time code for the signed preview cookie (null: refused, or already ended). */
async function redeemCode(code: string, origin: string, embedded: boolean): Promise<{ cookie: string; expiresAt: number } | null> {
  const upstream = await apiFetch(
    "/storefront/agent-continuations/theme-preview",
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ continuationCode: code }),
      cache: "no-store",
    },
    { retries: 0, timeout: 4_000, auth: true, logTerminalFailure: false },
  );
  if (!upstream.ok) {
    await upstream.body?.cancel();
    return null;
  }
  const payload = await upstream.json() as unknown;
  const data = isRecord(payload) && isRecord(payload.data) ? payload.data : null;
  const sessionExpiresAt = typeof data?.expiresAt === "string" ? new Date(data.expiresAt) : null;
  const latest = Date.now() + THEME_PREVIEW_COOKIE_MAX_AGE_SECONDS * 1000;
  // Signed with a key from the master secret: without it no preview starts.
  const cookie = await createThemePreviewCookieHeader(typeof data?.token === "string" ? data.token : "", await themePreviewCookieKey(getWorkerEnv()), { origin, embedded, sessionExpiresAt });
  return cookie ? { cookie, expiresAt: Math.min(latest, sessionExpiresAt?.getTime() || latest) } : null;
}

/** The new tab's POST: the code exchanged for the preview cookie, then the preview canvas. */
export async function continueThemePreview(request: Request, url: URL): Promise<Response> {
  try {
    const form = await readForm(request);
    if (form instanceof Response) return form;
    const fields = exactFields(form, ["continuationCode", "path", "device"]);
    if (!fields || !THEME_PREVIEW_CODE.test(fields.continuationCode)
      || normalizeThemePreviewRoutePath(fields.path) !== fields.path || normalizeThemePreviewDevice(fields.device) !== fields.device) return invalid();
    const session = await redeemCode(fields.continuationCode, url.origin, false);
    if (!session) return unavailable();
    const destination = new URL("/theme-preview", url.origin);
    destination.searchParams.set("path", fields.path);
    destination.searchParams.set("device", fields.device);
    return new Response(null, { status: 303, headers: { ...THEME_PREVIEW_PRIVATE_HEADERS, Location: destination.toString(), "Set-Cookie": session.cookie } });
  } catch {
    return unavailable();
  }
}

/** The editor's POST: the code exchanged for the cookie its frames carry, and when that ends (ms). */
export async function embedThemePreview(request: Request, url: URL): Promise<Response> {
  try {
    const form = await readForm(request);
    if (form instanceof Response) return form;
    const fields = exactFields(form, ["continuationCode"]);
    if (!fields || !THEME_PREVIEW_CODE.test(fields.continuationCode)) return invalid();
    const session = await redeemCode(fields.continuationCode, url.origin, true);
    if (!session) return unavailable();
    return Response.json({ expiresAt: session.expiresAt }, { headers: { ...THEME_PREVIEW_PRIVATE_HEADERS, "Set-Cookie": session.cookie } });
  } catch {
    return unavailable();
  }
}

export const themePreviewMethodNotAllowed = () => textResponse("Method not allowed", 405, {
  "Allow": "GET, POST",
});
