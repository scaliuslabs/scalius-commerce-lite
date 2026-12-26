// Plugin routes (packages/plugin-sdk/docs/apps.md, "Extension points" 4): every HTTP
// request a plugin answers enters here and goes through `PluginHost.invokeRoute`.
//
//   /api/v1/plugins/<id>/admin/<route>[/<sub path>]     dashboard session, apps.view (+ apps.use to change) or a right of
//                                                       this app that opens it (staff-in-app.ts); an `external` one also
//                                                       takes a device signed in to the app (app-sign-in.ts)
//   /api/v1/plugins/<id>/public/<route>[/<sub path>]    unauthenticated, rate-limited per client
//   /api/v1/plugins/<id>/webhooks/<name>[/<sub path>]   provider callbacks, raw body preserved
//
// The storefront mounts the public routes at `/apps/<id>/*` (its proxy sets
// `x-scalius-app-proxy`), for plugins whose manifest asks for the proxy. A
// proxied request may carry the store's own customer session cookie, which
// the storefront forwards for this alone: the platform resolves it and the
// plugin gets `request.customer = { id, roles }` (its own roles), never the cookie.
// A public route that declares `needs` runs only for a buyer who proved it: the
// order the page names, by the receipt this browser holds or the account it is
// saved to (`request.order`), or a sign-in. The store answers everybody else.
//
// The platform owns the edges: only active plugins answer; only declared
// routes and methods; bodies are capped; request headers are filtered (no
// cookie or credential ever reaches a plugin, public and admin routes get a
// small allowlist); responses are validated, always JSON, never set cookies
// and carry a deny-all CSP. Caching is conservative: admin responses are
// private and never stored; a public or webhook response may opt in only
// with exactly `public, max-age=N` (N ≤ 300), else it is `no-store`.

import { Hono, type Context } from "hono";
import type { Database } from "@scalius/database/client";
import { getActivePluginInstallation, maskPluginLogText, type PluginInstallation } from "@scalius/core/modules/plugins";
import { PLUGIN_ID_PATTERN, PLUGIN_URL_NAME_PATTERN, pluginPageOutputProblem, type PluginRouteProof } from "@scalius/shared/plugins";
import {
  APP_FORM_TOKEN_FIELD,
  APP_FORM_TOKEN_PURPOSE,
  appFormSessionOfCookie,
  isCrossSiteSendableEncoding,
  verifyAppFormToken,
} from "@scalius/shared/plugins/app-form";
import { deriveRuntimeSecret, readMasterSecret } from "@scalius/shared/runtime-secrets";
import { STOREFRONT_CORE_ROUTES } from "@scalius/shared/storefront-routes";
import { ANSWER_CSP } from "@scalius/shared/http-security";
import type { PluginRouteRequest } from "@scalius/plugin-sdk";
import type { PluginCustomerRole } from "@scalius/shared/plugins/customer-roles";
import { adminAuthMiddleware } from "../middleware/admin-auth";
import { dashboardOriginGuardMiddleware } from "../middleware/cookie-origin-guard";
import { privateNoStore } from "../middleware/private-no-store";
import { getTrustedClientIp } from "../utils/client-ip";
import { isWithinRateLimit, RATE_LIMIT_WINDOW_SECONDS } from "../utils/rate-limit";
import { PayloadTooLargeError, readLimitedText } from "@scalius/shared/request-body-limit";
import { APP_SCREEN_HEADER, isAppRouteSubpath, readAppScreenHeader } from "@scalius/shared/plugins/route-path";
import { appSignInAuth, unlessAppSignIn } from "./app-sign-in";
import type { PluginHostOptions, PluginInvocationFailure } from "./host";
import { staffInApp } from "./staff-in-app";

export type PluginRouteSurface = "admin" | "public" | "webhooks";

/** Set by the storefront's `/apps/<id>/*` proxy (never forwarded from a browser). */
const PLUGIN_APP_PROXY_HEADER = "x-scalius-app-proxy";
/** The receipt the buyer's browser holds for the order the page names (`?order=`), from the storefront's httpOnly cookie. */
const RECEIPT_TOKEN_HEADER = "x-receipt-token";
/** What a buyer who proved nothing is told; the storefront leads a page to Track your order or to sign-in by the code. */
const PROOF_NEEDED: Readonly<Record<PluginRouteProof, { code: string; message: string }>> = {
  order: { code: "order_proof_required", message: "Open your order first: find it with its number and a code." },
  customer: { code: "sign_in_required", message: "Sign in first." },
};
export const PLUGIN_ROUTE_BODY_LIMITS: Readonly<Record<PluginRouteSurface, number>> = {
  admin: 1024 * 1024,
  public: 256 * 1024,
  webhooks: 1024 * 1024,
};
const PLUGIN_PUBLIC_CACHE_MAX_AGE = 300;
const MAX_SUBPATH_LENGTH = 512;
const MAX_QUERY_ENTRIES = 50;
const MAX_QUERY_VALUE = 2048;
const MAX_HEADERS = 50;
const MAX_HEADER_VALUE = 4096;
/** Request headers admin and public routes see; everything else is dropped. */
const ALLOWED_REQUEST_HEADERS = new Set([
  "accept",
  "accept-language",
  "content-type",
  // The caller's own id for the work, the same on every try (a full screen's queued call, a device's retry).
  "idempotency-key",
  "if-none-match",
  "user-agent",
  "x-requested-with",
]);
/** Never passed to a plugin, on any surface: credentials, network and platform headers. */
const DENIED_REQUEST_HEADERS = /^(?:cookie|authorization|proxy-authorization|host|connection|content-length|transfer-encoding|keep-alive|upgrade|te|trailer|forwarded|via|x-real-ip|true-client-ip|cf-.*|x-forwarded-.*|x-scalius-.*|x-api-token|x-receipt-token)$/i;
const SAFE_PUBLIC_CACHE = /^public,\s*max-age=(\d{1,6})$/i;

interface ParsedTarget {
  surface: PluginRouteSurface;
  pluginId: string;
  name: string;
  subpath: string;
}

/** `/api/v1/plugins/<id>/<surface>/<name>[/<sub path>]`, validated; null when it is not one. */
export function parsePluginRoutePath(pathname: string): ParsedTarget | null {
  const match = /^\/api\/v1\/plugins\/([^/]+)\/(admin|public|webhooks)\/([^/]+)(\/.*)?$/.exec(pathname);
  if (!match) return null;
  const [, pluginId, surface, name, rest] = match;
  if (!PLUGIN_ID_PATTERN.test(pluginId!) || !PLUGIN_URL_NAME_PATTERN.test(name!)) return null;
  const subpath = (rest ?? "").replace(/^\/+/, "");
  if (subpath.length > MAX_SUBPATH_LENGTH) return null;
  // The dashboard builds an admin route's address by one rule: what it would not build is no route.
  if (surface === "admin" && !isAppRouteSubpath(subpath)) return null;
  // Decoded segments must stay segments: no dot segments or encoded separators.
  for (const segment of subpath.split("/")) {
    if (segment === "." || segment === "..") return null;
    let decoded: string;
    try {
      decoded = decodeURIComponent(segment);
    } catch {
      return null;
    }
    if (decoded.includes("/") || decoded.includes("\\") || decoded === "." || decoded === ".." || [...decoded].some((character) => character.charCodeAt(0) < 0x20)) return null;
  }
  return { surface: surface as PluginRouteSurface, pluginId: pluginId!, name: name!, subpath };
}

/** The methods a declared route answers, or null when the plugin does not declare it. */
function declaredPluginRouteMethods(installation: PluginInstallation, surface: PluginRouteSurface, name: string): readonly string[] | null {
  const route = installation.manifest.routes[surface].find((entry) => entry.name === name);
  return route ? route.methods : null;
}

/** The headers a plugin sees on this surface (lowercase names). */
export function filterPluginRequestHeaders(headers: Headers, surface: PluginRouteSurface): Record<string, string> {
  const result: Record<string, string> = {};
  let count = 0;
  for (const [rawName, value] of headers) {
    const name = rawName.toLowerCase();
    if (DENIED_REQUEST_HEADERS.test(name)) continue;
    if (surface !== "webhooks" && !ALLOWED_REQUEST_HEADERS.has(name)) continue;
    if (value.length > MAX_HEADER_VALUE || count >= MAX_HEADERS) continue;
    result[name] = value;
    count += 1;
  }
  return result;
}

function queryOf(url: URL): Record<string, string> {
  const query: Record<string, string> = {};
  let count = 0;
  for (const [key, value] of url.searchParams) {
    if (count >= MAX_QUERY_ENTRIES) break;
    if (Object.prototype.hasOwnProperty.call(query, key) || key.length > 128) continue;
    query[key] = value.slice(0, MAX_QUERY_VALUE);
    count += 1;
  }
  return query;
}

/** JSON bodies parse; form bodies become an object of their last values; anything else is null (webhooks keep `rawBody`). */
function parseBody(raw: string | null, contentType: string): { ok: true; body: unknown } | { ok: false } {
  if (raw === null) return { ok: true, body: null };
  const type = contentType.split(";", 1)[0]!.trim().toLowerCase();
  if (type === "application/json" || type.endsWith("+json")) {
    try {
      return { ok: true, body: JSON.parse(raw) as unknown };
    } catch {
      return { ok: false };
    }
  }
  if (type === "application/x-www-form-urlencoded") {
    const form: Record<string, string> = {};
    for (const [key, value] of new URLSearchParams(raw)) form[key] = value;
    return { ok: true, body: form };
  }
  return { ok: true, body: null };
}

function jsonError(status: number, code: string, message: string, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify({ success: false, error: { code, message } }), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      "Content-Security-Policy": ANSWER_CSP,
      ...headers,
    },
  });
}

const FAILURE_STATUS: Record<PluginInvocationFailure, { status: number; code: string; message: string }> = {
  inactive: { status: 404, code: "not_found", message: "This app is not available." },
  outdated: { status: 503, code: "app_updating", message: "The app was just updated. Try again in a few seconds." },
  unavailable: { status: 503, code: "app_unavailable", message: "The app cannot run on this store now." },
  load_failed: { status: 502, code: "app_failed", message: "The app could not be loaded." },
  settings_unreadable: { status: 503, code: "app_unavailable", message: "The app's settings cannot be read. Save them again in the dashboard." },
  timeout: { status: 504, code: "app_timeout", message: "The app took too long to answer." },
  budget: { status: 504, code: "app_timeout", message: "The app took too long to answer." },
  error: { status: 502, code: "app_failed", message: "The app could not answer." },
  invalid: { status: 502, code: "app_failed", message: "The app gave an invalid answer." },
  limited: { status: 429, code: "rate_limited", message: "The app is busy. Try again in a minute." },
  migration_failed: { status: 502, code: "app_failed", message: "The app could not update its data." },
};

/** `Cache-Control` of a plugin response on a surface: admin never stored; others only an exact, short public max-age. */
export function pluginResponseCacheControl(surface: PluginRouteSurface, requested: string | undefined): string {
  if (surface === "admin") return "private, no-store";
  const match = requested ? SAFE_PUBLIC_CACHE.exec(requested.trim()) : null;
  if (match && Number(match[1]) <= PLUGIN_PUBLIC_CACHE_MAX_AGE) return `public, max-age=${Number(match[1])}`;
  return "no-store";
}

/**
 * The signed-in buyer of a request the storefront proxied, from the store's
 * own session cookie, which the storefront forwards for this purpose alone
 * (lib/app-proxy.ts). The app gets the customer id and the roles it gave
 * them; it never sees the cookie (every route's headers drop it). Null for
 * guests and expired sessions.
 */
async function proxiedCustomer(c: Context<{ Bindings: Env }>, db: Database, pluginId: string): Promise<{ id: string; roles: PluginCustomerRole[] } | null> {
  const { getCustomerBySession, getSessionCookie } = await import("@scalius/core/modules/customers");
  const token = getSessionCookie(c.req.header("cookie") ?? null);
  if (!token) return null;
  let customerId: string | null;
  try {
    const { getCustomerSessionHashKey } = await import("../utils/encryption-key");
    const session = await getCustomerBySession(db, token, getCustomerSessionHashKey(c.env as unknown as Record<string, unknown>));
    customerId = session?.customerId ?? null;
  } catch {
    return null;
  }
  if (!customerId) return null;
  // This app's roles only (customer-roles.ts): one primary-key prefix read.
  const { pluginCustomerRolesOf } = await import("./customer-roles");
  return { id: customerId, roles: await pluginCustomerRolesOf(db, pluginId, customerId) };
}

/**
 * The platform's form check (`@scalius/shared/plugins/app-form`): an unsafe
 * proxied request that carries the buyer's session in an encoding a
 * cross-site page could send must carry this app's form token, which the
 * storefront put in the page's form. False refuses it before the app runs.
 */
async function appFormVerified(
  env: Record<string, unknown>,
  pluginId: string,
  method: string,
  cookie: string | null | undefined,
  contentType: string | null | undefined,
  body: unknown,
): Promise<boolean> {
  if (method === "GET" || method === "HEAD" || method === "OPTIONS") return true;
  const session = appFormSessionOfCookie(cookie);
  if (!session || !isCrossSiteSendableEncoding(contentType)) return true;
  const master = readMasterSecret(env);
  const token = typeof body === "object" && body !== null ? (body as Record<string, unknown>)[APP_FORM_TOKEN_FIELD] : undefined;
  if (!master || typeof token !== "string") return false;
  return verifyAppFormToken(await deriveRuntimeSecret(master, APP_FORM_TOKEN_PURPOSE), pluginId, session, token);
}

/** The body without the platform's form token (the app never sees it). */
function withoutFormToken(body: unknown): unknown {
  if (typeof body !== "object" || body === null || Array.isArray(body) || !(APP_FORM_TOKEN_FIELD in body)) return body;
  const rest = { ...(body as Record<string, unknown>) };
  delete rest[APP_FORM_TOKEN_FIELD];
  return rest;
}

export interface PluginRouteDependencies {
  /** Test seam (the host's loader choice). */
  loaderFor?: PluginHostOptions["loaderFor"];
}

export async function handlePluginRoute(c: Context<{ Bindings: Env }>, deps: PluginRouteDependencies = {}): Promise<Response> {
  const url = new URL(c.req.url);
  const target = parsePluginRoutePath(url.pathname);
  if (!target) return jsonError(404, "not_found", "Not found.");
  const db = c.get("db") as Database;
  const method = c.req.method.toUpperCase();

  const installation = await getActivePluginInstallation(db, target.pluginId);
  // Unknown and inactive apps look the same from outside.
  if (!installation?.grant) return jsonError(404, "not_found", "This app is not available.");
  const methods = declaredPluginRouteMethods(installation, target.surface, target.name);
  if (!methods) return jsonError(404, "not_found", "Not found.");
  if (!methods.includes(method)) {
    return jsonError(405, "method_not_allowed", `Use ${methods.join(", ")}.`, { Allow: methods.join(", ") });
  }
  let rights: readonly string[] = [];
  if (target.surface === "admin") {
    const route = installation.manifest.routes.admin.find((entry) => entry.name === target.name);
    if (c.get("appSignIn") && !route?.external) return jsonError(403, "forbidden", "This route answers only in the dashboard.");
    // A screen left open sends one person's work: never as whoever signed in beside it.
    const screen = c.req.header(APP_SCREEN_HEADER);
    if (screen && readAppScreenHeader(screen)?.personId !== (c.get("user") as { id?: string } | undefined)?.id) return jsonError(401, "other_person", "Another person is signed in now.");
    // Whether this person may open this route is asked before reading the body
    // or invoking either plugin loader. What the run may then do is worked out
    // again from the database (host.ts, `invokeRoute`).
    const staff = staffInApp(installation, c.get("adminPermissions") as ReadonlySet<string> | undefined);
    if (!route || !staff.opens(route, method)) return jsonError(403, "forbidden", "You do not have permission to perform this action.");
    rights = staff.rights(method);
  }
  if (target.surface !== "admin") {
    if (!installation.grant.publicRoutes) return jsonError(404, "not_found", "This app is not available.");
    if (c.req.header(PLUGIN_APP_PROXY_HEADER) && !installation.manifest.storefront.proxy) {
      return jsonError(404, "not_found", "Not found.");
    }
    const client = getTrustedClientIp(c);
    const purpose = target.surface === "public" ? `plugin-public:${target.pluginId}` : `plugin-webhook:${target.pluginId}:${target.name}`;
    if (!(await isWithinRateLimit(c.env, "RL_STANDARD", purpose, client))) {
      return jsonError(429, "rate_limited", "Too many requests. Try again in a minute.", { "Retry-After": String(RATE_LIMIT_WINDOW_SECONDS) });
    }
  }

  let raw: string | null;
  try {
    raw = (await readLimitedText(c.req.raw, PLUGIN_ROUTE_BODY_LIMITS[target.surface])) || null;
  } catch (error) {
    if (error instanceof PayloadTooLargeError) return jsonError(413, "payload_too_large", "The request body is too large.");
    throw error;
  }
  const parsed = parseBody(raw, c.req.header("content-type") ?? "");
  if (!parsed.ok) return jsonError(400, "invalid_json", "The request body is not valid JSON.");
  const user = target.surface === "admin" ? (c.get("user") as { id?: string } | undefined) : undefined;
  const proxied = target.surface === "public" && Boolean(c.req.header(PLUGIN_APP_PROXY_HEADER)) && installation.manifest.storefront.proxy;
  if (proxied && !(await appFormVerified(c.env as unknown as Record<string, unknown>, target.pluginId, method, c.req.header("cookie"), c.req.header("content-type"), parsed.body))) {
    return jsonError(403, "form_expired", "This form has expired. Reload the page and try again.");
  }
  const customer = proxied ? await proxiedCustomer(c, db, target.pluginId) : null;
  const needs = target.surface === "public" ? installation.manifest.routes.public.find((entry) => entry.name === target.name)?.needs : undefined;
  let order: string | null = null;
  if (needs) {
    if (needs === "order" && proxied) {
      const { proveBuyerOrder } = await import("@scalius/core/modules/orders");
      order = await proveBuyerOrder(db, { orderId: url.searchParams.get("order"), receiptToken: c.req.header(RECEIPT_TOKEN_HEADER), customerId: customer?.id });
    }
    if (needs === "order" ? !order : !customer) return jsonError(401, PROOF_NEEDED[needs].code, PROOF_NEEDED[needs].message, { "Cache-Control": "private, no-store" });
  }
  const request: PluginRouteRequest = {
    method,
    subpath: target.subpath,
    query: queryOf(url),
    headers: filterPluginRequestHeaders(c.req.raw.headers, target.surface),
    body: proxied ? withoutFormToken(parsed.body) : parsed.body,
    rawBody: target.surface === "webhooks" ? raw ?? "" : null,
    staffId: user?.id ?? null,
    rights,
    customer,
    ...(order ? { order: { id: order } } : {}),
    routes: target.surface === "public" ? STOREFRONT_CORE_ROUTES : null,
  };

  const { PluginHost } = await import("./host");
  const host = new PluginHost({ env: c.env, ctx: c.executionCtx as unknown as ExecutionContext, db, ...(deps.loaderFor ? { loaderFor: deps.loaderFor } : {}) });
  const outcome = await host.invokeRoute(installation, target.surface, target.name, request, user?.id ? { operator: { userId: user.id } } : {});
  if (!outcome.ok || !outcome.value) {
    const failure = FAILURE_STATUS[outcome.failure ?? "error"];
    // Staff see the app's own reason (masked like its log); buyers never do.
    const message = target.surface === "admin" && outcome.error ? maskPluginLogText(outcome.error).slice(0, 300) : failure.message;
    const retryAfter = outcome.failure === "outdated" ? "5" : outcome.failure === "limited" ? String(RATE_LIMIT_WINDOW_SECONDS) : null;
    return jsonError(failure.status, failure.code, message, retryAfter ? { "Retry-After": retryAfter } : {});
  }

  const { status, headers: pluginHeaders, body } = outcome.value;
  if (status < 300) {
    // A full screen and a signed-in device read any JSON; the dashboard itself reads UI only.
    const drawn = target.surface === "admin" ? !c.get("appSignIn") && !c.req.header(APP_SCREEN_HEADER) : proxied && request.headers.accept?.includes("text/html");
    const problem = drawn ? await undrawableAnswer(target.surface, method, body) : null;
    if (problem) host.notice(installation, `route:${target.surface}/${target.name}`, [problem]);
  }
  const headers = new Headers();
  let requestedCache: string | undefined;
  for (const [name, value] of Object.entries(pluginHeaders)) {
    const lower = name.toLowerCase();
    if (lower === "content-type") continue; // always JSON
    if (lower === "location" || lower === "refresh") continue; // never an open redirect from the store's hosts
    if (lower === "cache-control") {
      requestedCache = value;
      continue;
    }
    headers.set(name, value);
  }
  headers.set("Content-Type", "application/json; charset=utf-8");
  // What a proven buyer reads is theirs alone, whatever the app asked for.
  headers.set("Cache-Control", needs ? "private, no-store" : pluginResponseCacheControl(target.surface, requestedCache));
  headers.set("Content-Security-Policy", ANSWER_CSP);
  const empty = status === 204 || status === 205 || status === 304 || method === "HEAD";
  return new Response(empty ? null : JSON.stringify(body ?? null), { status, headers });
}

/** What the dashboard (a page, a card, an action's answer) or the store's layout (a proxy page) could not read of an answer, for the app's log. */
async function undrawableAnswer(surface: PluginRouteSurface, method: string, body: unknown): Promise<string | null> {
  if (surface !== "admin") return pluginPageOutputProblem(body);
  const { parsePluginUiActionResult, parsePluginUiDocument } = await import("@scalius/shared/plugins/ui");
  const read = method === "GET" ? parsePluginUiDocument(body) : parsePluginUiActionResult(body);
  return read.ok ? null : `The dashboard could not read this answer: ${read.issues.map((issue) => `${issue.path}: ${issue.message}`).join("; ")}`;
}

/** The plugin route family: one catch-all per surface; the dashboard surface is behind the admin stack, or a device's sign-in to the app. */
export function createPluginRoutes(deps: PluginRouteDependencies = {}) {
  const app = new Hono<{ Bindings: Env }>();
  app.use("/plugins/:pluginId/admin/*", privateNoStore);
  app.use("/plugins/:pluginId/admin/*", appSignInAuth);
  app.use("/plugins/:pluginId/admin/*", unlessAppSignIn(dashboardOriginGuardMiddleware));
  app.use("/plugins/:pluginId/admin/*", unlessAppSignIn(adminAuthMiddleware));
  app.all("/plugins/*", (c) => handlePluginRoute(c, deps));
  return app;
}
