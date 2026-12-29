// The one request limiter of every route outside the dashboard: it reads the
// matched route's class (runtime/route-limits.ts) and charges the native
// limiters before the route runs. Route groups register it first
// (runtime/route-groups.ts), so production and the contract app limit alike.
//
// A public cached read reaches a route only when it renders: a validated
// cache hit is answered before any route group loads, so hits cost nothing.
import type { Context, MiddlewareHandler } from "hono";
import { matchedRoutes } from "hono/route";
import { storeLimits } from "@scalius/shared/capacity";
import { RateLimitError } from "../utils/api-error";
import { getClientNetworkForLog, getTrustedClientAddress, getTrustedClientIp, type ClientIpRuntime } from "../utils/client-ip";
import { enforceCheckoutStepLimit } from "../utils/checkout-rate-limit";
import { isWithinRateLimit, RATE_LIMIT_WINDOW_SECONDS, rateLimitKey } from "../utils/rate-limit";
import { publicRenderCharged } from "../runtime/public-render-context";
import { routeLimitOf, routeLimitRule, type RouteLimit } from "../runtime/route-limits";

/** The wait every refusal names: both limiter namespaces count per 60 s. */
const REQUEST_LIMIT_RETRY_SECONDS = RATE_LIMIT_WINDOW_SECONDS;
/** How long a tried secret stays free to send again from the same client. */
const GUESS_MEMO_SECONDS = 60 * 60;
/** At most this many values of one guessed field are read from a body (the schemas allow five codes). */
const MAX_GUESSES_PER_REQUEST = 10;

/**
 * The secrets a client already paid a guess for. Backed by the data center's
 * Cache API, like the limiter counters themselves (both are per location);
 * without one, every value is a new guess.
 */
interface GuessMemo {
  has(key: string): Promise<boolean>;
  add(key: string): Promise<void>;
}

const MEMO_ORIGIN = "https://request-limit.invalid/guess/";

function cacheGuessMemo(cache: Pick<Cache, "match" | "put">): GuessMemo {
  return {
    has: async (key) => Boolean(await cache.match(`${MEMO_ORIGIN}${key}`).catch(() => undefined)),
    add: (key) => cache.put(
      `${MEMO_ORIGIN}${key}`,
      new Response("1", { headers: { "Cache-Control": `public, max-age=${GUESS_MEMO_SECONDS}` } }),
    ).catch(() => undefined),
  };
}

function defaultGuessMemo(): GuessMemo | null {
  return typeof caches === "undefined" ? null : cacheGuessMemo(caches.default);
}

type LimitContext = Context<{ Bindings: Env }>;

/** The route Hono will answer with: the first non-middleware handler it matched. */
function answeringRoute(c: LimitContext): { method: string; path: string } | null {
  return matchedRoutes(c).find((route) => route.method !== "ALL") ?? null;
}

/**
 * The caller's address, or null when the request carries none. Every request
 * from the internet carries `cf-connecting-ip` (Cloudflare's edge sets it, so
 * a client cannot choose it); only a service-binding caller (the storefront)
 * can set it or leave it out. The storefront forwards the buyer's address on
 * every call it makes for a buyer (lib/api/transport.ts); one with none is
 * its own work (a page render's public reads, its service token).
 */
function clientAddress(c: ClientIpRuntime): string | null {
  const address = getTrustedClientAddress(c);
  return address === "unknown" ? null : address;
}

/**
 * The subject a strict budget or a code guess charges when no address came:
 * one conservative bucket for the route, shared by every such request, so a
 * caller that forwards no address is limited, never exempt.
 */
const ADDRESSLESS_SUBJECT = "service-binding-without-address";

/** Local development's own traffic: no internet request carries a loopback client address. */
function isLoopback(address: string): boolean {
  return address === "::1" || address.startsWith("127.");
}

const TOO_MANY_REQUESTS = "Too many requests. Please try again in a minute.";

/** A refusal is never stored by any cache, and names the wait (`Retry-After`). */
function refuse(c: LimitContext, message: string): never {
  c.header("Cache-Control", "private, no-store");
  throw new RateLimitError(message, REQUEST_LIMIT_RETRY_SECONDS);
}

/**
 * The read budget fails open: browsing that misses the cache stays up when
 * the limiter binding is missing or erring (a strict budget fails closed).
 */
async function withinReadBudget(env: Env, subject: string): Promise<boolean> {
  if (!env.RL_STANDARD) return true;
  try {
    return await isWithinRateLimit(env, "RL_STANDARD", "request:read", subject, storeLimits().requests.readsPerMinute);
  } catch {
    return true;
  }
}

/**
 * Charges a public cached read that must be rendered to its client, before anything is read for it: a refused read
 * then costs the database nothing. The render's own middleware sees that it was charged (`publicRenderCharged`).
 * Throws the refusal. Nothing is charged for the storefront's own reads, which carry no address.
 */
export async function chargePublicRead(request: Request, env: Env): Promise<void> {
  const { origin, pathname } = new URL(request.url);
  // The Platform settings are not read yet: a client's request names the API's own address.
  const store = { ...env, PUBLIC_API_BASE_URL: env.PUBLIC_API_BASE_URL ?? origin } as Env;
  const runtime: ClientIpRuntime = { req: { header: (name) => request.headers.get(name) ?? undefined, url: request.url }, env: store };
  const address = clientAddress(runtime);
  if (!address) return;
  const budget = routeLimitRule("GET", pathname.replace(/\/$/, ""))?.[1].budget;
  const subject = getTrustedClientIp(runtime);
  const within = budget?.kind === "standard"
    ? await isWithinRateLimit(store, "RL_STANDARD", `request:${budget.bucket ?? `GET ${pathname}`}`, subject)
    : isLoopback(address) || await withinReadBudget(store, subject);
  if (!within) throw new RateLimitError(TOO_MANY_REQUESTS, REQUEST_LIMIT_RETRY_SECONDS);
}

/** One parameter of the matched template, read from the request's path (middleware runs before Hono names them). */
function pathParameter(template: string, path: string, name: string): string {
  return path.split("/")[template.split("/").indexOf(`:${name}`)] ?? "";
}

async function chargeBudget(c: LimitContext, limit: RouteLimit, route: { method: string; path: string }, address: string | null): Promise<void> {
  const { budget } = limit;
  switch (budget.kind) {
    case "exempt":
      return;
    case "read": {
      // Bounds what one address makes the Worker render. It does not protect
      // a small capacity store's daily request quota or D1 budget: every request,
      // cache hits and 429s included, counts against the daily quota, and an
      // attacker with many addresses meets no cap here. That needs an edge
      // rate-limit rule in front of the Worker.
      // A page render's public reads come over the service binding without
      // an address; local development reads from loopback. Neither is charged.
      if (!address || isLoopback(address)) return;
      if (!(await withinReadBudget(c.env, getTrustedClientIp(c)))) refuse(c, TOO_MANY_REQUESTS);
      return;
    }
    case "standard": {
      // The storefront's own calls (its service token) carry no address and share no bucket.
      if (!address) return;
      const purpose = `request:${budget.bucket ?? `${route.method} ${route.path}`}`;
      if (!(await isWithinRateLimit(c.env, "RL_STANDARD", purpose, getTrustedClientIp(c)))) {
        refuse(c, TOO_MANY_REQUESTS);
      }
      return;
    }
    case "strict": {
      const purpose = `request:${budget.bucket ?? `${route.method} ${route.path}`}`;
      if (!(await isWithinRateLimit(c.env, "RL_STRICT", purpose, address ? getTrustedClientIp(c) : ADDRESSLESS_SUBJECT))) {
        refuse(c, TOO_MANY_REQUESTS);
      }
      return;
    }
    case "cart":
      if (!address) return;
      // As `refuse`: a refusal is never stored by any cache.
      c.header("Cache-Control", "private, no-store");
      await enforceCheckoutStepLimit(c.env, c.req.raw, pathParameter(route.path, c.req.path, "contextId"), "save");
      return;
    case "provider":
      // Charged after the route verified the callback (chargeRefusedCallback).
      return;
  }
}

/** A callback the route refused (no such provider, a bad signature, a malformed body): its sender failed to prove itself. */
function isRefusedCallback(status: number): boolean {
  return status >= 400 && status < 500 && status !== 429;
}

/**
 * A provider callback is charged only once the route has verified it and
 * refused it: a correctly signed callback is never charged and never
 * throttled, so nobody sharing a gateway's network can make it drop an
 * event. Failed callbacks are counted per route family and sender network
 * (never per provider name in the path, which any caller can invent); past
 * the budget a failed one answers 429 instead of its refusal. The body-size
 * limit runs before the route, so a failed verification costs at most one
 * bounded body and the provider's own check.
 */
async function chargeRefusedCallback(c: LimitContext, route: { method: string; path: string }): Promise<void> {
  const perMinute = storeLimits().requests.providerCallbacksPerMinute;
  if (!(await isWithinRateLimit(c.env, "RL_STANDARD", `request:provider-refused:${route.path}`, getClientNetworkForLog(c), perMinute))) {
    refuse(c, "Too many unverified callbacks from this network. Retry later.");
  }
}

/** The distinct values of a guessed body field, compared as the route's matcher compares them. */
async function guessedValues(c: LimitContext, guesses: NonNullable<RouteLimit["guesses"]>): Promise<string[]> {
  if (!(c.req.header("Content-Type") ?? "").toLowerCase().includes("json")) return [];
  const body = await c.req.json().catch(() => null) as Record<string, unknown> | null;
  const raw = body && typeof body === "object" ? body[guesses.field] : undefined;
  const values = (Array.isArray(raw) ? raw : [raw])
    .filter((value): value is string => typeof value === "string" && value.trim() !== "")
    .map((value) => guesses.normalize(value))
    .filter(Boolean);
  return [...new Set(values)].slice(0, MAX_GUESSES_PER_REQUEST);
}

async function chargeGuesses(c: LimitContext, guesses: NonNullable<RouteLimit["guesses"]>, memo: GuessMemo | null, address: string | null): Promise<void> {
  const values = await guessedValues(c, guesses);
  if (values.length === 0) return;
  // Without an address every guess shares one bucket: never a way around the budget.
  const subject = address ? getTrustedClientIp(c) : ADDRESSLESS_SUBJECT;
  const purpose = `guess:${guesses.bucket}`;
  const keys = await Promise.all(values.map((value) => rateLimitKey(c.env, purpose, `${subject}\0${value}`)));
  const tried = memo ? await Promise.all(keys.map((key) => memo.has(key))) : keys.map(() => false);
  const fresh = keys.filter((_, index) => !tried[index]);
  if (fresh.length === 0) return;
  const allowed = await Promise.all(fresh.map(() => isWithinRateLimit(c.env, "RL_STRICT", purpose, subject)));
  if (allowed.some((ok) => !ok)) refuse(c, "Too many codes tried. Please wait a minute and try again.");
  if (memo) {
    const remembered = Promise.all(fresh.map((key) => memo.add(key)));
    try {
      c.executionCtx.waitUntil(remembered);
    } catch {
      await remembered;
    }
  }
}

/** Charges a body the route keeps by its size, to the address it came from. */
async function chargeKeptBody(c: LimitContext, route: { method: string; path: string }): Promise<void> {
  const kilobytes = Math.ceil((await c.req.arrayBuffer()).byteLength / 1_000);
  const perMinute = storeLimits().requests.savedCartKilobytesPerMinute;
  if (kilobytes > 0 && !(await isWithinRateLimit(c.env, "RL_STANDARD", `kept:${route.method} ${route.path}`, getTrustedClientIp(c), perMinute, kilobytes))) {
    refuse(c, TOO_MANY_REQUESTS);
  }
}

interface RequestLimitDeps {
  /** The tried-secret memo; defaults to the data center's Cache API (none where it is missing). */
  guessMemo?: () => GuessMemo | null;
}

function createRequestLimitMiddleware(deps: RequestLimitDeps = {}): MiddlewareHandler<{ Bindings: Env }> {
  const memoOf = deps.guessMemo ?? defaultGuessMemo;
  return async (c, next) => {
    if (c.req.method === "OPTIONS") return next();
    const route = answeringRoute(c);
    const limit = route ? routeLimitOf(route.method, route.path) : null;
    if (!route || !limit) return next();
    const address = clientAddress(c);
    if (!publicRenderCharged()) await chargeBudget(c, limit, route, address);
    if (limit.keepsBody && address) await chargeKeptBody(c, route);
    if (limit.guesses) await chargeGuesses(c, limit.guesses, memoOf(), address);
    await next();
    // A callback always comes from the internet; one the route refused is charged now.
    if (limit.budget.kind === "provider" && address && isRefusedCallback(c.res.status)) await chargeRefusedCallback(c, route);
  };
}

export const requestLimitMiddleware = createRequestLimitMiddleware();
