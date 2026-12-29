import { cspHashSource } from "@scalius/shared/http-security";
import { THEME_PREVIEW_EMBED_PATH } from "@scalius/shared/theme-editor-bridge";
import { getRuntimeStoreLanguage } from "./api/runtime";
import { continuationCopy, continuationLanguage } from "./continuation-copy";

const RELAY_PATHS = new Set([
  "/checkout/continue",
  "/agent/continue",
  "/theme-preview/continue",
  THEME_PREVIEW_EMBED_PATH,
]);
const READY_MESSAGE = "scalius-continuation-ready-v1";
const FIELDS_MESSAGE = "scalius-continuation-fields-v1";
const ACCEPTED_MESSAGE = "scalius-continuation-accepted-v1";

export function isTrustedBrowserContinuationPostOrigin(request: Request): boolean {
  const rawOrigin = request.headers.get("Origin");
  if (!rawOrigin) return false;
  try {
    const origin = new URL(rawOrigin);
    const target = new URL(request.url);
    return rawOrigin === origin.origin && origin.origin === target.origin;
  } catch {
    return false;
  }
}

export interface BrowserContinuationRelayField {
  name: string;
  pattern: string;
  maxBytes: number;
}

export function isBrowserContinuationRelayPathname(pathname: string): boolean {
  return RELAY_PATHS.has(pathname);
}

/** The one relay a parent window frames (the theme editor's, theme-preview-embed.ts): it sets its own frame-ancestors. */
export function isFramedBrowserContinuationRelayPathname(pathname: string): boolean {
  return pathname === THEME_PREVIEW_EMBED_PATH;
}

const PRIVATE_HEADERS = {
  "Cache-Control": "private, no-cache, no-store, must-revalidate",
  "Cross-Origin-Resource-Policy": "same-origin",
  "Referrer-Policy": "no-referrer",
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "X-Robots-Tag": "noindex, nofollow, noarchive",
} as const;

function scriptJson(value: unknown): string {
  return JSON.stringify(value)
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/&/g, "\\u0026")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

export async function browserContinuationRelayResponse(
  fields: readonly BrowserContinuationRelayField[],
  additionalParentOrigins: readonly string[] = [],
): Promise<Response> {
  const language = continuationLanguage(getRuntimeStoreLanguage());
  const copy = continuationCopy(language);
  const spec = scriptJson(fields);
  const allowed = scriptJson(additionalParentOrigins);
  const script = `(() => {
  const fail = () => { document.body.textContent = ${scriptJson(copy.relayInvalid)}; };
  const trustedParentOrigin = (rawOrigin) => {
    try {
      const origin = new URL(rawOrigin);
      if (rawOrigin !== origin.origin) return false;
      if (origin.origin === window.location.origin) return true;
      if (origin.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(origin.hostname)) return true;
      return ${allowed}.includes(origin.origin);
    } catch { return false; }
  };
  const receive = async (event) => {
    if (event.source !== window.opener || !trustedParentOrigin(event.origin)) return;
    const message = event.data;
    if (!message || typeof message !== "object" || message.type !== ${scriptJson(FIELDS_MESSAGE)}) return;
    try {
      const payload = message.fields;
      const fields = ${spec};
      if (!payload || typeof payload !== "object" || Array.isArray(payload)) return fail();
      const keys = Object.keys(payload);
      if (keys.length !== fields.length || !fields.every((field) => keys.includes(field.name))) return fail();
      const body = new URLSearchParams();
      for (const field of fields) {
        const value = payload[field.name];
        if (typeof value !== "string" || new TextEncoder().encode(value).byteLength > field.maxBytes || !(new RegExp(field.pattern)).test(value)) return fail();
        body.set(field.name, value);
      }
      const response = await fetch(window.location.pathname, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded;charset=UTF-8" },
        body,
        cache: "no-store",
        credentials: "same-origin",
        redirect: "follow",
        referrerPolicy: "no-referrer",
      });
      const destination = new URL(response.url);
      if (!response.ok || !response.redirected || destination.origin !== window.location.origin) return fail();
      window.opener.postMessage({ type: ${scriptJson(ACCEPTED_MESSAGE)} }, event.origin);
      window.removeEventListener("message", receive);
      window.location.replace(destination.toString());
    } catch { fail(); }
  };
  if (!window.opener) return fail();
  window.addEventListener("message", receive);
  window.opener.postMessage({ type: ${scriptJson(READY_MESSAGE)} }, "*");
})();`;
  const html = `<!doctype html><html lang="${language}"><head><meta charset="utf-8"><meta name="referrer" content="no-referrer"><meta name="robots" content="noindex,nofollow,noarchive"><title>${copy.relayTitle}</title></head><body><noscript>${copy.javascriptRequired}</noscript><script>${script}</script></body></html>`;
  const headers = new Headers({ ...PRIVATE_HEADERS, "Content-Type": "text/html; charset=utf-8" });
  // Its one script, by its hash: nothing else runs, loads or posts.
  headers.set(
    "Content-Security-Policy",
    `default-src 'none'; script-src ${await cspHashSource(script)}; connect-src 'self'; form-action 'none'; base-uri 'none'; frame-ancestors 'none'`,
  );
  return new Response(html, { status: 200, headers });
}
