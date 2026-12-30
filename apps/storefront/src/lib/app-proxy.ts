// The storefront app proxy (packages/plugin-sdk/docs/apps.md, "Extension points" 4):
// `/apps/<plugin id>/<route>[/<sub path>]` on the store's own origin forwards
// to the plugin's public route `/api/v1/plugins/<id>/public/<route>/...`
// through the API service binding. The API answers only for active plugins
// whose manifest asks for the proxy (`x-scalius-app-proxy`), so an app's
// widgets and forms can call it same-origin.
//
// What crosses: a small allowlist of request headers, the client IP for the
// API's rate limit, and, so the API can tell the app who is signed in, the
// store's own session cookie (`cs_tok`) and no other cookie: for a navigation
// or a script's fetch only (`Sec-Fetch-Dest` document, iframe or empty; never
// an image, a stylesheet, a font or any other subresource a page's markup or
// CSS can request), for unsafe methods only from this store's own pages
// (Sec-Fetch-Site same-origin/none, or an Origin equal to the store's). A
// subresource request from one of the buyer's own pages (its Referer) never
// reaches the app at all: there only a theme's inert chrome could make one. The API resolves the
// buyer and gives the app only `request.customer = { id }`; the app never
// sees the cookie. An address that names an order (`?order=`) also carries the
// receipt this browser holds for that one order, so a route may ask for a proven
// order (`needs: "order"`). No other credential or session crosses.
//
// The response keeps the API's caching decision (no-store unless the app
// opted into a short public max-age; private once a session was forwarded)
// and never sets a cookie. Bodies are capped before they are forwarded. A form
// with files (multipart, with a session or a receipt to prove who sends it) may
// be larger: it is counted as it streams through, and the API takes it only for
// a route that declares files. What could not be kept sends the buyer back to the
// form's page with the reason (`?file_problem=`), without JavaScript too.
//
// A browser navigation (a GET asking for HTML, or a plain form post) that
// the app answers with `{ page }` is drawn inside the store layout by
// pages/apps/[pluginId]/[...path].astro; `{ redirect }` becomes a 303 to a
// path on this store. Every other answer passes through unchanged.

import { resolveBackendTarget, type BackendTarget } from "@/lib/api/transport";
import { parsePluginPageOutput, type PluginPageOutput } from "@scalius/shared/plugins/storefront";
import { hasControlCharacter } from "@scalius/shared/plugins/html";
import { setOwnCsp } from "@/lib/middleware-helper/own-csp";
import { ANSWER_CSP } from "@scalius/shared/http-security";
import { limitedBodyStream, readBoundedBytes, readBoundedText, watchedBodyStream } from "@/lib/bounded-body";
import { isPrivateStorefrontPathname } from "@/lib/cache-policy";
import { readOrderReceiptCookie } from "@/lib/order-receipt-cookie";
import { STOREFRONT_CORE_ROUTES } from "@scalius/shared/storefront-routes";
import { BUYER_UPLOAD_DECLARATION_LIMITS } from "@scalius/shared/buyer-upload-value";
import { appProxyPluginOfPath, isMultipartForm } from "@scalius/shared/plugins/app-form";
import { PAGE_FILE_PROBLEM_PARAM, pageFileProblem } from "@scalius/shared/plugins/page-file-problems";
import { presenceOfPath, stripPresencePath } from "@scalius/shared/markets";
import { pathOfUrl } from "@scalius/shared/same-origin-path";

/** `vendor.name` (the platform's plugin id pattern). */
const PLUGIN_ID = /^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?\.[a-z0-9](?:[a-z0-9-]{0,58}[a-z0-9])?$/;
const ROUTE_NAME = /^[a-z][a-z0-9_-]{0,47}$/;
const METHODS = new Set(["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"]);
const FORWARDED_REQUEST_HEADERS = ["accept", "accept-language", "content-type", "if-none-match", "user-agent", "x-requested-with"];
const FORWARDED_RESPONSE_HEADERS = ["content-type", "content-disposition", "cache-control", "etag", "vary", "allow", "retry-after"];
export const APP_PROXY_MAX_BODY_BYTES = 256 * 1024;
/** A proven person's form with files: the largest upload any store takes, and the form around it. The API holds it to this store's own. */
export const APP_PROXY_MAX_FORM_BYTES = BUYER_UPLOAD_DECLARATION_LIMITS.maxBytes + 64 * 1024;
/** Largest app answer read to find a page or redirect; a larger one passes through unread. */
const APP_PROXY_MAX_PAGE_ANSWER_BYTES = 512 * 1024;
/** What the app has to answer, once it has the whole request. */
const APP_PROXY_TIMEOUT_MS = 35_000;
/** What a form with files may take to arrive: 5 MiB from a phone on a weak 3G line (150 kbit/s). */
const UPLOAD_TIMEOUT_MS = 5 * 60_000;
/** A sender silent this long is gone. */
const UPLOAD_STALL_MS = 30_000;
const MAX_PATH_LENGTH = 600;
/** The store's customer session cookie: the only cookie the proxy forwards. */
const SESSION_COOKIE = "cs_tok";
/** A cookie value (RFC 6265 cookie-octets), bounded. */
const COOKIE_VALUE = /^[\x21\x23-\x2B\x2D-\x3A\x3C-\x5B\x5D-\x7E]{1,4096}$/;
const SAME_STORE_PATH = /^\/(?![/\\])[^\s\\]*$/;

const PLAIN_CODES: Readonly<Record<number, string>> = { 404: "not_found", 408: "request_timeout", 413: "payload_too_large" };
function plain(status: number, message: string, extra: Record<string, string> = {}): Response {
  return new Response(JSON.stringify({ success: false, error: { code: PLAIN_CODES[status] ?? "app_proxy", message } }), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", ...extra },
  });
}

/** `<route>[/<sub path>]` → the API path, or null when the shape is wrong. */
export function appProxyApiPath(pluginId: string, path: string, search: string): string | null {
  if (!PLUGIN_ID.test(pluginId) || path.length > MAX_PATH_LENGTH) return null;
  const segments = path.split("/").filter((segment) => segment.length > 0);
  if (segments.length === 0 || !ROUTE_NAME.test(segments[0]!)) return null;
  if (segments.some((segment) => segment === "." || segment === "..")) return null;
  return `/api/v1/plugins/${pluginId}/public/${segments.map((segment) => encodeURIComponent(decodeSafely(segment))).join("/")}${search}`;
}

function decodeSafely(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

/** Whether a request comes from this store's own pages (for unsafe methods). */
function isSameOriginAppRequest(request: Request): boolean {
  const site = request.headers.get("sec-fetch-site");
  // A browser that states the site decides by it; same-site is another origin.
  if (site !== null) return site === "same-origin" || site === "none";
  const origin = request.headers.get("origin");
  return origin !== null && origin === new URL(request.url).origin;
}

/** The fetch destinations a buyer's identity may cross the proxy with: a page, a frame, or a script's fetch. */
const IDENTIFIED_DESTINATIONS = new Set(["document", "iframe", "frame", "empty"]);
/** A first media range a subresource asks for, for a browser that states no destination. */
const SUBRESOURCE_ACCEPT = /^\s*(?:image\/|text\/css|font\/|application\/font|video\/|audio\/)/i;

/**
 * Whether the request is a subresource (an image, a stylesheet, a font, media,
 * a script, ...): what markup or CSS requests, never a navigation or a
 * script's own fetch. Judged by `Sec-Fetch-Dest`, else by what it accepts.
 */
function isSubresourceRequest(request: Request): boolean {
  const destination = request.headers.get("sec-fetch-dest");
  if (destination !== null) return !IDENTIFIED_DESTINATIONS.has(destination.trim().toLowerCase());
  return SUBRESOURCE_ACCEPT.test(request.headers.get("accept") ?? "");
}

/** Whether a subresource request comes from one of the buyer's own pages (its same-origin Referer, under any presence). */
function isSubresourceFromBuyerPage(request: Request): boolean {
  if (!isSubresourceRequest(request)) return false;
  const referer = request.headers.get("referer");
  if (!referer) return false;
  let page: URL;
  try {
    page = new URL(referer);
  } catch {
    return false;
  }
  if (page.origin !== new URL(request.url).origin) return false;
  const path = page.pathname;
  const withoutPresence = `/${path.split("/").slice(2).join("/")}`;
  return isPrivateStorefrontPathname(path) || isPrivateStorefrontPathname(withoutPresence);
}

/**
 * The `Cookie` header the proxy forwards: the store's session cookie alone,
 * as the browser sent it, or null (no session, a malformed value, or an
 * unsafe request from another site).
 */
export function appProxySessionCookie(request: Request): string | null {
  const header = request.headers.get("cookie");
  if (!header || isSubresourceRequest(request)) return null;
  let value: string | null = null;
  for (const chunk of header.split(";")) {
    const separator = chunk.indexOf("=");
    if (separator < 0 || chunk.slice(0, separator).trim() !== SESSION_COOKIE) continue;
    value = chunk.slice(separator + 1).trim();
    break;
  }
  if (!value || !COOKIE_VALUE.test(value)) return null;
  const method = request.method.toUpperCase();
  if (method !== "GET" && method !== "HEAD" && !isSameOriginAppRequest(request)) return null;
  return `${SESSION_COOKIE}=${value}`;
}

/** The query name an app page and its forms carry the order in (`/apps/<id>/return?order=<order id>`). */
const ORDER_PARAM = "order";

/**
 * The receipt this browser holds for the order the address names, for a route
 * that asks for a proven order (`needs: "order"`); null without one. The same
 * bounds as the session: never for a subresource, nor for an unsafe request
 * from another site. A payment link's cookie has another name and never crosses.
 */
export function appProxyOrderReceipt(request: Request): string | null {
  const orderId = new URL(request.url).searchParams.get(ORDER_PARAM);
  if (!orderId || isSubresourceRequest(request)) return null;
  const method = request.method.toUpperCase();
  if (method !== "GET" && method !== "HEAD" && !isSameOriginAppRequest(request)) return null;
  const receipt = readOrderReceiptCookie(request.headers.get("cookie"), orderId);
  return /^chk_[A-Za-z0-9_-]{1,64}$/.test(receipt) ? receipt : null;
}

/** What goes on as the body, and whether it was cut off for its size while it streamed; null for one that is too large at once. */
async function boundedBody(request: Request, withFiles: boolean): Promise<{ body: BodyInit | null; exceeded: () => boolean } | null> {
  const whole = (body: BodyInit | null) => ({ body, exceeded: () => false });
  if (!request.body || request.method === "GET" || request.method === "HEAD") return whole(null);
  if (withFiles) {
    const limited = limitedBodyStream(request, APP_PROXY_MAX_FORM_BYTES);
    return limited.ok ? { body: limited.body, exceeded: limited.exceeded } : null;
  }
  const read = await readBoundedBytes(request, APP_PROXY_MAX_BODY_BYTES);
  if (!read.ok && read.reason === "invalid") throw new TypeError("The request body could not be read");
  return read.ok ? whole(read.value) : null;
}

/**
 * How long a request may take: a form with files its own time to arrive, as
 * long as something of it does, and the app its own to answer once it has it.
 */
function requestClock() {
  const over = new AbortController();
  let late = false;
  const abort = () => over.abort(new DOMException("The request took too long", "TimeoutError"));
  const gone = () => { late = true; abort(); };
  let sending: Array<ReturnType<typeof setTimeout>> = [];
  let answering: ReturnType<typeof setTimeout> | null = null;
  const sent = () => {
    sending.forEach(clearTimeout);
    sending = [];
    answering ??= setTimeout(abort, APP_PROXY_TIMEOUT_MS);
  };
  return {
    signal: over.signal,
    /** The sender was too slow, or stopped: not the app. */
    late: () => late,
    sent,
    /** The body as it passes, the clock with it. */
    timed(body: ReadableStream<Uint8Array>): ReadableStream<Uint8Array> {
      const [whole, silent] = [setTimeout(gone, UPLOAD_TIMEOUT_MS), setTimeout(gone, UPLOAD_STALL_MS)];
      sending = [whole, silent];
      return watchedBodyStream(body, () => {
        if (answering !== null) return;
        clearTimeout(sending[1]);
        sending[1] = setTimeout(gone, UPLOAD_STALL_MS);
      }, sent);
    },
  };
}

export async function proxyAppRequest(
  request: Request,
  pluginId: string,
  path: string,
  resolveTarget: (apiPath: string) => BackendTarget | null = (apiPath) => resolveBackendTarget(apiPath),
): Promise<Response> {
  const method = request.method.toUpperCase();
  if (!METHODS.has(method)) return plain(405, "Method not allowed.", { Allow: [...METHODS].join(", ") });
  const apiPath = appProxyApiPath(pluginId, path, new URL(request.url).search);
  if (!apiPath) return plain(404, "Not found.");
  // A buyer's own page sends no app a subresource request: only a theme's chrome there could, from its CSS.
  if (isSubresourceFromBuyerPage(request)) return plain(404, "Not found.");
  const target = resolveTarget(apiPath);
  if (!target) return plain(503, "The store cannot reach this app right now.");
  const session = appProxySessionCookie(request);
  const receipt = appProxyOrderReceipt(request);
  const tooLarge = () => plain(413, "The request body is too large.");
  // Only somebody who proves who they are sends files; the API judges the proof.
  const sent = await boundedBody(request, method === "POST" && Boolean(session || receipt) && isMultipartForm(request.headers.get("content-type")));
  if (!sent) return tooLarge();

  const headers = new Headers();
  for (const name of FORWARDED_REQUEST_HEADERS) {
    const value = request.headers.get(name);
    if (value !== null) headers.set(name, value);
  }
  const clientIp = request.headers.get("cf-connecting-ip");
  if (clientIp) headers.set("cf-connecting-ip", clientIp);
  if (session) headers.set("cookie", session);
  if (receipt) headers.set("x-receipt-token", receipt);
  headers.set("x-scalius-app-proxy", "1");

  const clock = requestClock();
  const body = sent.body instanceof ReadableStream ? clock.timed(sent.body) : sent.body;
  if (body === sent.body) clock.sent();
  let upstream: Response;
  try {
    upstream = await target.fetch(target.url, {
      method,
      headers,
      ...(body ? { body } : {}),
      // A stream over local HTTP says so; the service binding needs nothing.
      ...(body instanceof ReadableStream && !target.viaServiceBinding ? { duplex: "half" } : {}),
      redirect: "manual",
      signal: clock.signal,
    } as RequestInit);
    // It may answer before it has read the form (a refusal): the sender's time is over.
    clock.sent();
    // The API may have read the part before the limit as if it were the whole form: its answer is to something nobody sent.
    if (sent.exceeded()) {
      void upstream.body?.cancel().catch(() => undefined);
      return tooLarge();
    }
  } catch {
    if (clock.late()) return plain(408, "The form took too long to arrive.");
    return sent.exceeded() ? tooLarge() : plain(502, "The app could not be reached.");
  }
  const responseHeaders = new Headers();
  for (const name of FORWARDED_RESPONSE_HEADERS) {
    const value = upstream.headers.get(name);
    if (value !== null) responseHeaders.set(name, value);
  }
  // Every app answer's fixed policy, written here (never copied from upstream): the store keeps it.
  setOwnCsp(responseHeaders, ANSWER_CSP);
  if (!responseHeaders.has("cache-control")) responseHeaders.set("Cache-Control", "no-store");
  // An answer for a signed-in buyer is that buyer's alone.
  if (session || receipt) responseHeaders.set("Cache-Control", "private, no-store");
  responseHeaders.set("X-Content-Type-Options", "nosniff");
  return new Response(method === "HEAD" ? null : upstream.body, { status: upstream.status, headers: responseHeaders });
}

// ── Proxy pages ──────────────────────────────────────────────────────────

/**
 * A browser navigation: a GET asking for HTML, or a plain form post that
 * does not ask for JSON (the app forms enhancer asks for JSON).
 */
export function isAppPageNavigation(request: Request): boolean {
  const method = request.method.toUpperCase();
  const accept = (request.headers.get("accept") ?? "").toLowerCase();
  if (method === "GET") return accept.includes("text/html");
  if (method !== "POST") return false;
  const type = request.headers.get("content-type");
  return ((type ?? "").toLowerCase().startsWith("application/x-www-form-urlencoded") || isMultipartForm(type)) && !accept.includes("application/json");
}

/** A path on this store for a redirect (never `//x`, `/\x` or another origin), or null. */
export function sameStoreRedirectPath(value: string, storeOrigin: string): string | null {
  if (!SAME_STORE_PATH.test(value) || hasControlCharacter(value)) return null;
  try {
    const url = new URL(value, storeOrigin);
    return url.origin === storeOrigin ? pathOfUrl(url) : null;
  } catch {
    return null;
  }
}

async function readTextAtMost(stream: ReadableStream<Uint8Array>, max: number): Promise<string | null> {
  const read = await readBoundedText(stream, max);
  return read.ok ? read.value : null;
}

/** The platform's refusal (`{ success: false, error: { code, message } }`, apps/api/src/plugins/routes.ts), not an app's answer. */
function isPlatformFailure(value: unknown): boolean {
  const { success, error } = (value ?? {}) as { success?: unknown; error?: { code?: unknown } | null };
  return success === false && typeof error?.code === "string";
}

/** Where a buyer proves what the app's page asks for (routes.ts `PROOF_NEEDED`): Track your order, with the order filled in, or sign-in; null for any other failure. */
function proofPage(code: string, request: Request): string | null {
  if (code === "sign_in_required") return STOREFRONT_CORE_ROUTES.signIn;
  if (code !== "order_proof_required") return null;
  const orderId = new URL(request.url).searchParams.get(ORDER_PARAM);
  return `${STOREFRONT_CORE_ROUTES.trackOrder}${orderId && /^[A-Za-z0-9_-]{1,64}$/.test(orderId) ? `?order=${orderId}` : ""}`;
}

/** Where a buyer tries a failed page again: its own address, or, after a form post, the page of this store the form was on. */
export function retryPath(request: Request): string {
  const url = new URL(request.url);
  if (request.method === "GET") return `${url.pathname}${url.search}`;
  const from = request.headers.get("referer");
  return (from?.startsWith(`${url.origin}/`) && sameStoreRedirectPath(from.slice(url.origin.length), url.origin)) || "/";
}

/**
 * The page of this app the form with files was on, told what was wrong with
 * them; null when it was on none (a section of the store's page reads no
 * address), so the store's error page answers.
 */
function filesPage(code: string, request: Request): string | null {
  if (!pageFileProblem(code) || request.method !== "POST" || !isMultipartForm(request.headers.get("content-type"))) return null;
  const page = new URL(retryPath(request), request.url);
  const appOf = ({ pathname }: URL) => appProxyPluginOfPath(stripPresencePath(pathname, presenceOfPath(pathname)));
  if (appOf(page) === null || appOf(page) !== appOf(new URL(request.url))) return null;
  page.searchParams.set(PAGE_FILE_PROBLEM_PARAM, code);
  return `${page.pathname}${page.search}`;
}

type AppProxyPage = Extract<PluginPageOutput, { page: unknown }>["page"];

/** What the proxy answers: a page to draw inside the store layout, the store's own error page, or a response as it is. */
export type AppProxyAnswer =
  | { kind: "page"; page: AppProxyPage; status: number }
  | { kind: "failed"; status: number }
  | { kind: "response"; response: Response };

/**
 * Reads a navigation's answer: an app's `{ page }` becomes a page to draw,
 * `{ redirect }` a 303 to that path on this store. A page or redirect with a
 * mistake, and the platform's own failure (the app threw, is off, took too
 * long), are for the store's error page: a buyer never reads their JSON.
 * Files the store could not keep lead back to the form that sent them.
 * Anything else (the app's JSON, other requests) passes through byte for byte.
 */
export async function resolveAppProxyAnswer(request: Request, response: Response): Promise<AppProxyAnswer> {
  const asIs: AppProxyAnswer = { kind: "response", response };
  if (!isAppPageNavigation(request) || !response.body) return asIs;
  if (!(response.headers.get("content-type") ?? "").toLowerCase().includes("application/json")) return asIs;
  const [probe, rest] = response.body.tee();
  const passThrough = (): AppProxyAnswer => ({
    kind: "response",
    response: new Response(rest, { status: response.status, statusText: response.statusText, headers: response.headers }),
  });
  const text = await readTextAtMost(probe, APP_PROXY_MAX_PAGE_ANSWER_BYTES);
  if (text === null) return passThrough();
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return passThrough();
  }
  const redirectTo = (location: string): AppProxyAnswer => {
    void rest.cancel().catch(() => undefined);
    return {
      kind: "response",
      response: new Response(null, {
        status: 303,
        headers: { Location: location, "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" },
      }),
    };
  };
  const failed = (status: number): AppProxyAnswer => {
    void rest.cancel().catch(() => undefined);
    return { kind: "failed", status };
  };
  const output = parsePluginPageOutput(value);
  if (!output) {
    if (response.status >= 400 && isPlatformFailure(value)) {
      const { code } = (value as { error: { code: string } }).error;
      const lead = proofPage(code, request) ?? filesPage(code, request);
      return lead ? redirectTo(lead) : failed(response.status);
    }
    // Meant as a page or a redirect, but none the store can use.
    return typeof value === "object" && value !== null && ("page" in value || "redirect" in value) ? failed(502) : passThrough();
  }
  if ("redirect" in output) {
    const location = sameStoreRedirectPath(output.redirect, new URL(request.url).origin);
    if (!location) return failed(502);
    void rest.cancel().catch(() => undefined);
    return redirectTo(location);
  }
  void rest.cancel().catch(() => undefined);
  // The app's status stays (a "not found" page is a 404); a redirect status is not a page's.
  const status = response.status >= 300 && response.status < 400 ? 200 : response.status;
  return { kind: "page", page: output.page, status };
}

/**
 * Proxies one request and reads a navigation's answer (the proxy page's whole
 * job before it draws). Astro swaps a page's bodiless 404 or 500 for the
 * store's error page, so such an answer (a HEAD) keeps an empty body: the
 * API's answer passes through as it is.
 */
export async function answerAppProxyRequest(
  request: Request,
  pluginId: string,
  path: string,
  resolveTarget?: (apiPath: string) => BackendTarget | null,
): Promise<AppProxyAnswer> {
  const answer = await resolveAppProxyAnswer(request, await proxyAppRequest(request, pluginId, path, resolveTarget));
  if (answer.kind !== "response" || answer.response.body !== null) return answer;
  const { response } = answer;
  return response.status === 404 || response.status === 500
    ? { kind: "response", response: new Response("", { status: response.status, statusText: response.statusText, headers: response.headers }) }
    : answer;
}
