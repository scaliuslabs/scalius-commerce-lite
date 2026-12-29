import {
  canonicalizeStorefrontHtmlCachePath,
  isStorefrontCacheIgnoredParam,
  readStorefrontSeenSeq,
} from "@scalius/shared/storefront-cache-path";
import {
  DEPENDENCY_CACHE_RETENTION_SECONDS,
  decideCacheFrontierHit,
  isCacheDepHash,
  type CacheFrontier,
  type CacheFrontierEntry,
} from "@scalius/shared/cache-frontier";
import {
  LAYOUT_FAILED_HEADER,
  isBuyerShellPathname,
  isPrivateStorefrontPathname,
  requestBypassesPublicStorefrontCache,
  toPublicCacheRequest,
} from "@/lib/cache-policy";
import { STOREFRONT_ROUTE_SEGMENTS } from "@scalius/shared/storefront-route-segments";
import { applyBrowserCachePolicyForPublicResponse, getPublicDiscoveryCacheControl, pageEntityTag } from "@/lib/public-discovery-cache";
import {
  CACHE_FRONTIER_DELTA_MS,
  countSilentAnswer,
  databaseIsSilent,
  freshFrontier,
  holdsUnchecked,
  isCacheFrontierFresh,
  singleFlight,
  storedFrontier,
  uncheckedStatus,
  unlessSilent,
  type CacheFrontierClient,
  type FrontierWatch,
} from "@scalius/shared/cache-frontier-check";
import { CACHE_FRONTIER_STALE_MS, cacheFrontierKey } from "@/lib/cache-frontier";
import {
  collectPageDependencies,
  createPageDependencies,
  notFoundReadsAdmitted,
  pageEntryFromDependencies,
} from "@/lib/page-dependencies";
import { presenceOfPath } from "@scalius/shared/markets";
import { appFormSessionOfCookie } from "@scalius/shared/plugins/app-form";
import { parseStorefrontExtensionPath } from "@scalius/shared/plugins/storefront-protocol";
import { logicalUrl, withPresencePrefix } from "@/lib/market-presence";
import { pageLanguage, storefrontBusyResponse, storeClosedResponse, storeSilentResponse, withStoreClosedNotice } from "@/lib/storefront-unavailable-response";

// Anonymous public pages carry dependency proofs and are validated against a
// frontier at most 15 seconds old (one second for a request carrying `_sv` and
// for the buyer shells). While the database is silent an anonymous visitor gets
// the page the last check proved, at most ten minutes after it. Worker versions
// separate deployed code; unchanged content has no routine age expiry.
// Cloudflare may evict storage.

/** Internal headers of a stored dependency-validated entry; never sent to a browser. */
export const PAGE_DEPENDENCY_HEADERS = {
  apiVersion: "X-Scalius-Api-Version",
  deps: "X-Scalius-Deps",
  s0: "X-Scalius-Dep-Seq",
  validUntil: "X-Scalius-Valid-Until",
  softMaxAge: "X-Scalius-Soft-Max-Age",
  renderedAt: "X-Scalius-Rendered-At",
} as const;

const MAX_PUBLIC_QUERY_ENTRIES = 30;
const MAX_PUBLIC_QUERY_KEY_LENGTH = 64;
const MAX_PUBLIC_QUERY_VALUE_LENGTH = 512;

export interface PublicStorefrontCachePolicy {
  canonicalUrl: string;
}

const PUBLIC_PRECONNECT_REL = "rel=preconnect";

function normalizeHttpsOrigin(value: string | null | undefined): string | null {
  const raw = value?.trim();
  if (!raw) return null;

  try {
    const url = new URL(/^https?:\/\//i.test(raw) ? raw : `https://${raw}`);
    if (
      url.protocol !== "https:" ||
      url.username ||
      url.password ||
      !url.hostname
    ) {
      return null;
    }
    return url.origin;
  } catch {
    return null;
  }
}

/**
 * The media CDN preconnect among a public page's Early Hints (stored pages add
 * their build files, `pageEarlyHintLinks`). A preconnect transfers no merchant
 * asset bytes, so Cloudflare's separate, URI-only 103 cache cannot serve
 * stale price, inventory, or hero content.
 */
export function applyPublicStorefrontPreconnectHint(
  response: Response,
  configuredCdnUrl: string | null | undefined,
): void {
  const origin = normalizeHttpsOrigin(configuredCdnUrl);
  if (!origin) return;

  // No `crossorigin`: images load without CORS, and a CORS preconnect warms a connection they never use.
  const candidate = `<${origin}>; ${PUBLIC_PRECONNECT_REL}`;
  const current = response.headers.get("Link");
  if (current?.includes(candidate)) return;
  response.headers.append("Link", candidate);
}

/** Build files a stored page may name in Early Hints: its stylesheets and preloaded fonts. */
const EARLY_HINT_ASSET = /^\/_astro\/[A-Za-z0-9._~/-]+\.(?:css|woff2)$/;

/**
 * A file a stored page may name in Early Hints: a build file, or a theme or
 * app release file (`/_x/<id>/<sha-256 release>/…`, content-addressed, so it
 * never changes under its URL either).
 */
function isEarlyHintAsset(href: string): boolean {
  if (EARLY_HINT_ASSET.test(href)) return true;
  return /\.(?:css|woff2)$/.test(href) && parseStorefrontExtensionPath(href) !== null;
}
const EARLY_HINT_MEDIA = /^\((?:min|max)-width: ?\d{1,4}px\)$/;
const MAX_EARLY_HINTS = 6;
/** The head is at the start of the page: only this much of a stored body is read for it. */
const EARLY_HINT_HEAD_BYTES = 64 * 1024;

function linkAttributes(tag: string): Map<string, string> {
  const attributes = new Map<string, string>();
  for (const match of tag.slice(5).matchAll(/([A-Za-z-]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?/g)) {
    attributes.set(match[1]!.toLowerCase(), match[2] ?? match[3] ?? match[4] ?? "");
  }
  return attributes;
}

/**
 * The `Link` preloads of a page's own build files, read from its head: every
 * stylesheet, and every font it preloads (with the preload's width query).
 * Cloudflare answers the next request for the URL with them as 103 Early
 * Hints before the Worker runs, so the browser fetches the render-blocking
 * CSS and the heading font while a hit waits for its frontier. Only
 * `/_astro/` files (named by their content) and content-addressed theme and app release
 * files (`/_x/<id>/<release hash>/…`) qualify: immutable under their URL,
 * so a hint remembered from an older response costs at most a wasted fetch.
 */
export function pageEarlyHintLinks(html: string): string[] {
  const headEnd = html.indexOf("</head>");
  const head = headEnd >= 0 ? html.slice(0, headEnd) : html;
  const links = new Set<string>();
  for (const [tag] of head.matchAll(/<link\b[^>]*>/gi)) {
    if (links.size >= MAX_EARLY_HINTS) break;
    const attributes = linkAttributes(tag);
    const href = attributes.get("href") ?? "";
    if (!isEarlyHintAsset(href)) continue;
    const rel = attributes.get("rel")?.toLowerCase();
    if (rel === "stylesheet" && href.endsWith(".css")) {
      links.add(`<${href}>; rel=preload; as=style`);
    } else if (rel === "preload" && attributes.get("as") === "font" && href.endsWith(".woff2")) {
      const media = attributes.get("media");
      links.add(`<${href}>; rel=preload; as=font; type="font/woff2"; crossorigin${media && EARLY_HINT_MEDIA.test(media) ? `; media="${media}"` : ""}`);
    }
  }
  return [...links];
}

function isCmsPagePath(pathname: string): boolean {
  const segments = pathname.split("/").filter(Boolean);
  return (
    segments.length === 1 &&
    !segments[0]!.includes(".") &&
    // A static route wins over the CMS page of the same slug.
    !STOREFRONT_ROUTE_SEGMENTS.has(segments[0]!)
  );
}

/**
 * The anonymous HTML pages: each is stored by the shared cache and starts its
 * layout read together with its own reads (one API batch), using no platform
 * origin before that read resolves.
 */
function isPublicHtmlPagePath(pathname: string): boolean {
  return (
    pathname === "/" ||
    /^\/(?:products|categories|brands|collections)\/[^/]+\/?$/.test(pathname) ||
    // A product's review pages (noindex, but a public page like any other).
    /^\/products\/[^/]+\/reviews\/?$/.test(pathname) ||
    /^\/pages\/[a-z0-9]+(?:-[a-z0-9]+)*\/?$/.test(pathname) ||
    // The category and collection indexes and the header's whole menu panels (a partial).
    /^\/(?:categories|collections|navigation\/panels)\/?$/.test(pathname) ||
    /^\/(?:search|compare)\/?$/.test(pathname) ||
    (pathname !== "/blog/feed.xml" && /^\/blog(?:\/[^/]+)?\/?$/.test(pathname)) ||
    // CMS shortcode reads contribute their product dependencies to the page proof.
    isCmsPagePath(pathname)
  );
}

/**
 * Anonymous pages, discovery files and the buyer shells (`isBuyerShellPathname`);
 * everything else is never cached.
 */
function isPublicCachePath(pathname: string): boolean {
  return (
    isPublicHtmlPagePath(pathname) ||
    isBuyerShellPathname(pathname) ||
    pathname === "/blog/feed.xml" ||
    pathname === "/llms.txt" ||
    pathname === "/robots.txt" ||
    pathname === "/sitemap.xml" ||
    /^\/sitemap-.*\.xml$/.test(pathname) ||
    pathname === "/api/product-feed.xml" ||
    pathname === "/api/facebook-feed.xml" ||
    pathname === "/.well-known/ucp"
  );
}

/**
 * HTML pages that start their layout read together with their own reads (one
 * API batch) and use no platform origin before that read resolves. Every
 * other route gets the layout, and so the origins, before it runs.
 */
export function isLayoutBatchedPagePath(pathname: string): boolean {
  return isPublicHtmlPagePath(pathname) || isBuyerShellPathname(pathname);
}

/**
 * The query that can shape a page stays small. Ad-click and campaign
 * parameters, and any parameter a discovery file does not read, never reach
 * the key or the render, so a long `fbclid`, a stack of `utm_*` tags or a
 * pile of unknown parameters on a feed cannot push a request off the cache.
 */
function hasBoundedPublicQuery(url: URL): boolean {
  const pathname = url.pathname.replace(/\/$/, "") || "/";
  const entries = [...url.searchParams.entries()].filter(
    ([key]) => !isStorefrontCacheIgnoredParam(pathname, key),
  );
  return (
    entries.length <= MAX_PUBLIC_QUERY_ENTRIES &&
    entries.every(
      ([key, value]) =>
        key.length <= MAX_PUBLIC_QUERY_KEY_LENGTH &&
        value.length <= MAX_PUBLIC_QUERY_VALUE_LENGTH,
    )
  );
}

/**
 * Whether a request may use the shared page cache, and its canonical URL.
 * Credentials play no part: the public render receives none
 * (`toPublicCacheRequest`), and the one that changes a page, a theme preview,
 * is decided by the gateway from its signature (`publicPolicyForRequest`).
 * A subfolder presence (`/en-in/...`) is classified by the page it renders
 * and keeps its prefix in the canonical URL, so every presence has its own
 * entries and a root URL's key is exactly what it was before presences.
 */
export function getPublicStorefrontCachePolicy(
  request: Request,
): PublicStorefrontCachePolicy | null {
  if (request.method !== "GET" && request.method !== "HEAD") return null;

  const url = new URL(request.url);
  const presence = presenceOfPath(url.pathname);
  const logical = logicalUrl(url);
  if (!hasBoundedPublicQuery(logical)) return null;
  if (!isPublicCachePath(logical.pathname)) return null;
  const normalizedPathname = logical.pathname.replace(/\/$/, "") || "/";
  // A buyer shell reads no query parameter on the server, so every /cart (or
  // /checkout) URL shares one entry and a query can neither split nor poison it.
  const canonicalCachePath = isBuyerShellPathname(normalizedPathname)
    ? normalizedPathname
    : canonicalizeStorefrontHtmlCachePath(`${normalizedPathname}${logical.search}`);
  if (!canonicalCachePath) return null;

  return { canonicalUrl: new URL(withPresencePrefix(presence, canonicalCachePath), url.origin).toString() };
}

/** Cache API key of a page entry: build and Worker version, then the canonical URL; the entry carries its proof. */
export function publicStorefrontDvcCacheKey(
  canonicalUrl: string,
  buildId: string,
  workerVersion: string,
): string {
  const url = new URL(canonicalUrl);
  return `${url.origin}/__cache/${encodeURIComponent(buildId)}/${encodeURIComponent(workerVersion)}/dvc${url.pathname}${url.search}`;
}

/**
 * A public page that says "not found": the 404 page of an anonymous request
 * for a public page address (a product, category, page handle no one has).
 * It is stored like a found page, dependency-validated by the keys its lookup
 * read, so creating that handle invalidates it, and in any case for at most
 * `NOT_FOUND_PAGE_MAX_AGE_SECONDS`. A failed read is a 503 or a degraded
 * render, never a stored 404.
 */
export function isPublicNotFoundPage(response: Response): boolean {
  return response.status === 404 && (response.headers.get("Content-Type")?.toLowerCase().includes("text/html") ?? false);
}

/** The longest a stored "not found" page is served, whatever its proof says. */
export const NOT_FOUND_PAGE_MAX_AGE_SECONDS = 30;

function isStorableResponse(response: Response): boolean {
  return (
    (response.status === 200 || isPublicNotFoundPage(response)) &&
    response.headers.get("X-Cache-Status") === "MISS" &&
    !response.headers.has("Set-Cookie")
  );
}

/**
 * A "not found" entry is served until `NOT_FOUND_PAGE_MAX_AGE_SECONDS` after
 * this storefront's own render started, and kept in storage only a little
 * longer. The bound is from the render's start, never from its oldest read:
 * the layout read is often an hour-old hit, which would make the entry
 * expire before it is stored.
 */
function boundNotFoundEntry(entry: CacheFrontierEntry, renderStartedAt: number): CacheFrontierEntry {
  const expires = renderStartedAt + NOT_FOUND_PAGE_MAX_AGE_SECONDS * 1000;
  return { ...entry, validUntil: entry.validUntil === null ? expires : Math.min(entry.validUntil, expires) };
}

function toStoredResponse(
  response: Response,
  entry: CacheFrontierEntry | null = null,
  body: BodyInit | null = response.body,
  earlyHints: readonly string[] = [],
): Response {
  const headers = new Headers(response.headers);
  for (const link of earlyHints) {
    if (!headers.get("Link")?.includes(link)) headers.append("Link", link);
  }
  const retention = response.status === 404 ? NOT_FOUND_PAGE_MAX_AGE_SECONDS * 2 : DEPENDENCY_CACHE_RETENTION_SECONDS;
  headers.set("Cache-Control", `public, max-age=${retention}`);
  headers.delete("Pragma");
  headers.delete("Expires");
  for (const name of Object.values(PAGE_DEPENDENCY_HEADERS)) headers.delete(name);
  if (entry) {
    headers.set(PAGE_DEPENDENCY_HEADERS.apiVersion, entry.apiVersion);
    headers.set(PAGE_DEPENDENCY_HEADERS.deps, entry.depHashes.join(","));
    headers.set(PAGE_DEPENDENCY_HEADERS.s0, String(entry.s0));
    headers.set(PAGE_DEPENDENCY_HEADERS.renderedAt, String(entry.renderedAt));
    if (entry.validUntil !== null) headers.set(PAGE_DEPENDENCY_HEADERS.validUntil, String(entry.validUntil));
    if (entry.softMaxAgeSeconds !== null) headers.set(PAGE_DEPENDENCY_HEADERS.softMaxAge, String(entry.softMaxAgeSeconds));
  }
  return new Response(body, { status: response.status, headers });
}

/**
 * What a request waited for before its answer, beside its lane in
 * `X-Cache-Status`: `HIT; frontier-wait=183ms` when it blocked on a frontier
 * refresh (the round trip to the API), `slow-check=95ms` on the indexed
 * check. The lane stays the first token; a wait under 1 ms is not reported.
 */
interface CacheWaits {
  frontierMs: number | null;
  slowCheckMs: number | null;
}

const NO_WAITS: CacheWaits = { frontierMs: null, slowCheckMs: null };

function cacheStatusWithWaits(lane: string, waits: CacheWaits): string {
  const token = (name: string, ms: number | null) => (ms !== null && ms >= 1 ? [`${name}=${Math.round(ms)}ms`] : []);
  return [lane, ...token("frontier-wait", waits.frontierMs), ...token("slow-check", waits.slowCheckMs)].join("; ");
}

/** The lane of an `X-Cache-Status` value (`HIT`, `STALE`, `MISS`, `BYPASS`...), without its waits. */
export function cacheStatusLane(value: string | null): string {
  return (value ?? "").split(";", 1)[0]!.trim();
}

function fromStoredResponse(stored: Response, request: Request, pathname: string, waits: CacheWaits = NO_WAITS, lane = "HIT"): Response {
  if (request.method === "HEAD") void stored.body?.cancel().catch(() => undefined);
  const response = new Response(request.method === "HEAD" ? null : stored.body, stored);
  for (const name of Object.values(PAGE_DEPENDENCY_HEADERS)) response.headers.delete(name);
  applyBrowserCachePolicyForPublicResponse(response, pathname);
  response.headers.set("X-Cache-Status", cacheStatusWithWaits(lane, waits));
  return response;
}

/**
 * A finished render other requests for the same page may take: exactly the
 * entry it stored (its bytes and stored headers, plain data), so a joiner
 * gets what a hit on that entry would give it and nothing of the leader's
 * own response (its waits, its stream, its request).
 */
interface SharedRender {
  status: number;
  headers: Array<[string, string]>;
  body: ArrayBuffer;
}

/**
 * Renders in flight in this isolate, by page cache key:
 * simultaneous misses for one page render once. A request joins a render
 * only if it started at most Δ ago, so what it gets read the database no
 * earlier than a hit could have been validated (the freshness comes from
 * that start, not from the render's proof); one carrying `_sv` (a write its
 * visitor just made) never joins. A joiner gets the leader's bytes whenever
 * the response is one the cache could store by its headers (200, a MISS, no
 * cookie), proven or not. A failed, private, degraded or cookie-setting
 * render shares nothing, and says so as soon as its headers are known, so
 * its joiners render at once; one that degrades while its body streams
 * (`markRenderDegraded`) says so when the body ends. A joiner waits at most `RENDER_JOIN_WAIT_MS`
 * and then renders alone: joining never costs more than that bound. An entry
 * leaves the map when its render settles.
 */
const rendersInFlight = new Map<string, { startedAt: number; shared: Promise<SharedRender | null> }>();

/** The longest a request waits on another request's render of its page before rendering alone. */
export const RENDER_JOIN_WAIT_MS = 1_500;

/** The shared render, or null once it shares nothing or `waitMs` passes. */
async function awaitSharedRender(shared: Promise<SharedRender | null>, waitMs: number): Promise<SharedRender | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), waitMs); });
  try {
    return await Promise.race([shared.catch(() => null), deadline]);
  } finally {
    clearTimeout(timer);
  }
}

function joinableRender(key: string, now: number) {
  const flight = rendersInFlight.get(key);
  return flight && now >= flight.startedAt && now - flight.startedAt <= CACHE_FRONTIER_DELTA_MS ? flight : null;
}

function leadRender(key: string, startedAt: number, shared: Promise<SharedRender | null>): void {
  const flight = { startedAt, shared };
  // A render whose visitor left may never settle: nobody can join it past Δ, so it goes then.
  for (const [other, { startedAt: since }] of rendersInFlight) {
    if (startedAt - since > CACHE_FRONTIER_DELTA_MS) rendersInFlight.delete(other);
  }
  rendersInFlight.set(key, flight);
  void shared.finally(() => {
    if (rendersInFlight.get(key) === flight) rendersInFlight.delete(key);
  }).catch(() => undefined);
}

/** Test hook: the number of renders this isolate is sharing now. */
export function rendersInFlightCount(): number {
  return rendersInFlight.size;
}

const isClockHeader = (value: string | null): value is string => value !== null && /^\d{1,15}$/.test(value);
const isSecondsHeader = (value: string | null): value is string => value !== null && /^\d{1,12}(?:\.\d+)?$/.test(value);

/** The proof a stored entry carries, or null when it carries none (never served). */
function readStoredPageEntry(headers: Headers): CacheFrontierEntry | null {
  const apiVersion = headers.get(PAGE_DEPENDENCY_HEADERS.apiVersion);
  const s0 = headers.get(PAGE_DEPENDENCY_HEADERS.s0);
  const renderedAt = headers.get(PAGE_DEPENDENCY_HEADERS.renderedAt);
  const deps = headers.get(PAGE_DEPENDENCY_HEADERS.deps);
  const validUntil = headers.get(PAGE_DEPENDENCY_HEADERS.validUntil);
  const softMaxAge = headers.get(PAGE_DEPENDENCY_HEADERS.softMaxAge);
  if (!apiVersion || !isClockHeader(s0) || !isClockHeader(renderedAt) || deps === null) return null;
  if (validUntil !== null && !isClockHeader(validUntil)) return null;
  if (softMaxAge !== null && !isSecondsHeader(softMaxAge)) return null;
  const depHashes = deps === "" ? [] : deps.split(",");
  if (!depHashes.every(isCacheDepHash)) return null;
  return {
    apiVersion,
    s0: Number(s0),
    depHashes,
    validUntil: validUntil === null ? null : Number(validUntil),
    softMaxAgeSeconds: softMaxAge === null ? null : Number(softMaxAge),
    renderedAt: Number(renderedAt),
  };
}

export interface PublicStorefrontCacheContext {
  /** `caches.default` in production. */
  cache: Pick<Cache, "match" | "put">;
  buildId: string;
  /**
   * This Worker's version (`readWorkerVersion`), or `null` to serve uncached:
   * an unversioned key could serve the previous deploy's HTML.
   */
  workerVersion: string | null;
  render(request: Request): Promise<Response>;
  waitUntil(promise: Promise<unknown>): void;
  /** The frontier API; without it pages render uncached. */
  frontier?: CacheFrontierClient | null;
  /** Whether this visitor may have one more made-up page rendered now (`mayRender`); asked before a render `countsAsMadeUp` names. */
  mayRender?(request: Request): Promise<boolean>;
  /** Default `RENDER_JOIN_WAIT_MS`. */
  renderJoinWaitMs?: number;
  /**
   * Whether the request's theme preview cookie carries this storefront's
   * signature (`verifyThemePreviewCookie`). Without it every preview cookie
   * is treated as forged.
   */
  verifyThemePreview?(cookieHeader: string | null): Promise<boolean>;
  now?(): number;
}

/**
 * The gateway's cache lane for a request. A theme preview cookie this
 * storefront signed renders the merchant's draft for that request alone,
 * never stored and never served from the shared cache. A forged, foreign or
 * unverifiable one, like any other credential, gets the shared anonymous page,
 * so a made-up cookie cannot force a render.
 */
async function publicPolicyForRequest(
  request: Request,
  context: PublicStorefrontCacheContext,
): Promise<PublicStorefrontCachePolicy | null> {
  const policy = getPublicStorefrontCachePolicy(request);
  if (!policy || !requestBypassesPublicStorefrontCache(request.headers)) return policy;
  const signed = await Promise.resolve(context.verifyThemePreview?.(request.headers.get("Cookie")) ?? false).catch(() => false);
  return signed ? null : policy;
}

/** Routes that draw no page of their own, or whose API reads carry their own budget. */
const NOT_A_PAGE_PATHNAME_RE = /^\/(?:api|apps|health|localization|ucp)(?:\/|$)/;

/**
 * Whether this render is of an address anyone can invent, so its visitor's
 * budget pays for it: a public page with a query, and whatever asks for a
 * public page past the cache (another method, a query too long to be a key, a
 * path nothing serves). A page the cache takes without a query is one of the
 * catalogue's, whose number is bounded: a search engine reading the whole
 * shop is never counted. A buyer's own pages read under the API's budgets.
 */
function countsAsMadeUp(request: Request, policy: PublicStorefrontCachePolicy | null): boolean {
  if (policy) return new URL(policy.canonicalUrl).search !== "";
  const { pathname } = logicalUrl(new URL(request.url));
  return !isPrivateStorefrontPathname(pathname) && !NOT_A_PAGE_PATHNAME_RE.test(pathname);
}

/** Cache storage is disposable: a failed lookup has the same authority as a miss. */
async function readCachedPage(cache: PublicStorefrontCacheContext["cache"], key: string): Promise<Response | undefined> {
  try {
    return await cache.match(key);
  } catch {
    return undefined;
  }
}

/** A cache write cannot change the outcome of the render or validated hit. */
async function storeCachedPage(cache: PublicStorefrontCacheContext["cache"], key: string, response: Response): Promise<void> {
  try {
    await cache.put(key, response);
  } catch {
    // The next request can render again.
  }
}

/**
 * Serves one storefront request. Private requests (receipts, accounts, a
 * signed theme preview) always render. Public requests and the buyer shells render
 * the canonical, cookie-less URL (variant selections are made in the browser
 * and share the product's entry), and a successful anonymous render is stored
 * for the next visitor.
 */
export async function servePublicStorefrontRequest(
  request: Request,
  context: PublicStorefrontCacheContext,
): Promise<Response> {
  const policy = await publicPolicyForRequest(request, context);
  const workerVersion = policy ? context.workerVersion : null;
  if (policy && workerVersion && context.frontier) return serveFrontierValidated(request, policy, workerVersion, context, context.frontier);
  if (countsAsMadeUp(request, policy) && !(await (context.mayRender?.(request) ?? true))) return storefrontBusyResponse(request);
  return unlessClosed(request, await context.render(request), context);
}

/** This data center's frontier for the pages of `origin`. */
function frontierWatch(origin: string, workerVersion: string, context: PublicStorefrontCacheContext, client: CacheFrontierClient): FrontierWatch {
  return {
    cache: context.cache,
    key: cacheFrontierKey(origin, context.buildId, workerVersion),
    client,
    waitUntil: (work) => context.waitUntil(work),
    now: context.now,
  };
}

/** Whether the API says that the store is closed. Asked only after a page failed, so a store that sells never pays for it. */
async function storeIsClosed(origin: string, context: PublicStorefrontCacheContext): Promise<boolean> {
  if (!context.frontier || !context.workerVersion) return false;
  const watch = frontierWatch(origin, context.workerVersion, context, context.frontier);
  const { frontier, closed } = await freshFrontier(watch, { stored: storedFrontier(watch), maxAgeMs: CACHE_FRONTIER_DELTA_MS });
  return closed || frontier?.frozen !== undefined;
}

/** A page that a closed store could not fill (a 5xx, or one drawn without the store's layout) says that it is closed. */
async function unlessClosed(request: Request, response: Response, context: PublicStorefrontCacheContext, degraded = false): Promise<Response> {
  const withoutLayout = response.headers.has(LAYOUT_FAILED_HEADER);
  if (request.method !== "GET" || !(response.status >= 500 || withoutLayout || degraded)) return response;
  const { origin, pathname } = new URL(request.url);
  const file = getPublicDiscoveryCacheControl(pathname) !== null;
  if ((file || response.headers.get("Content-Type")?.includes("text/html")) && await storeIsClosed(origin, context)) {
    void response.body?.cancel().catch(() => undefined);
    return storeClosedResponse(request, file);
  }
  if (!withoutLayout) return response;
  const page = new Response(response.body, response);
  page.headers.delete(LAYOUT_FAILED_HEADER);
  return page;
}

/**
 * How old a frontier may be to validate a hit on this request: Δ for a
 * request carrying `_sv` (its visitor's own write must show at once) and for
 * the buyer shells (cart and checkout stay strict); `CACHE_FRONTIER_STALE_MS`
 * for every other public page and file.
 */
function frontierMaxAgeMs(pathname: string, seenSeq: number | null): number {
  return seenSeq !== null || isBuyerShellPathname(pathname) ? CACHE_FRONTIER_DELTA_MS : CACHE_FRONTIER_STALE_MS;
}

/**
 * Whether this visitor may get a stored page that no check could prove just now: an anonymous one, on a public page.
 * The cart and the checkout, a signed-in buyer and any request with a credential get a checked page or none.
 */
function mayGetUnchecked(request: Request, pathname: string): boolean {
  const { headers } = request;
  return !isBuyerShellPathname(pathname)
    && appFormSessionOfCookie(headers.get("Cookie")) === null
    && !requestBypassesPublicStorefrontCache(headers)
    && !headers.has("Authorization") && !headers.has("X-API-Token");
}

/** The 503 of a silent database, in the language of the shop's own stored pages (this one, else its home page). */
async function silentStoreResponse(request: Request, policy: PublicStorefrontCachePolicy, workerVersion: string, context: PublicStorefrontCacheContext, watch: FrontierWatch): Promise<Response> {
  countSilentAnswer(watch, "refused");
  const url = new URL(policy.canonicalUrl);
  if (getPublicDiscoveryCacheControl(logicalUrl(url).pathname) !== null) return storeSilentResponse(request, null, true);
  const home = getPublicStorefrontCachePolicy(new Request(new URL(withPresencePrefix(presenceOfPath(url.pathname), "/"), url.origin)));
  for (const page of [policy, home]) {
    const stored = page ? await readCachedPage(context.cache, publicStorefrontDvcCacheKey(page.canonicalUrl, context.buildId, workerVersion)) : undefined;
    const lang = stored ? pageLanguage(await stored.text().catch(() => "")) : null;
    if (lang) return storeSilentResponse(request, lang);
  }
  return storeSilentResponse(request, null);
}

/**
 * The page cache: a stored page is served only after the
 * hit rule proves none of its dependencies changed after its s0; the slow
 * path asks the API for an entry older than the frontier's horizon. While the
 * database is silent, an anonymous visitor gets the page if the last check
 * proved it (`holdsUnchecked`, lane `STALE`), and whatever would need a render
 * is a quick 503. A miss
 * renders inside a dependency collector and is stored, once its body has
 * streamed to the end, only when every API read of the render carried a proof.
 */
async function serveFrontierValidated(
  request: Request,
  policy: PublicStorefrontCachePolicy,
  workerVersion: string,
  context: PublicStorefrontCacheContext,
  client: CacheFrontierClient,
): Promise<Response> {
  const canonical = new URL(policy.canonicalUrl);
  // Browser cache rules follow the page a presence URL renders.
  const pathname = logicalUrl(canonical).pathname;
  const key = publicStorefrontDvcCacheKey(policy.canonicalUrl, context.buildId, workerVersion);
  const waits: CacheWaits = { frontierMs: null, slowCheckMs: null };
  const watch = frontierWatch(canonical.origin, workerVersion, context, client);
  // The page and this data center's frontier are read together: a hit needs
  // both, and the second read no longer waits for the first.
  const lastFrontier = storedFrontier(watch);
  const stored = await readCachedPage(context.cache, key);
  const entry = stored ? readStoredPageEntry(stored.headers) : null;
  if (stored && entry) {
    const seenSeq = readStorefrontSeenSeq(new URL(request.url));
    const maxAgeMs = frontierMaxAgeMs(pathname, seenSeq);
    // A write its visitor made (`_sv`) and the last check did not see is a known change.
    const servable = (last: CacheFrontier) => mayGetUnchecked(request, pathname) && (seenSeq === null || last.S >= seenSeq)
      && holdsUnchecked(entry, last, (context.now ?? Date.now)());
    const { frontier, waitedMs, closed, outage } = await freshFrontier(watch, { stored: lastFrontier, seenSeq, maxAgeMs, servable });
    waits.frontierMs = waitedMs;
    const now = (context.now ?? Date.now)();
    if (outage?.last && servable(outage.last)) {
      countSilentAnswer(watch, "unchecked");
      const page = fromStoredResponse(stored, request, pathname, waits, uncheckedStatus(outage.last, now));
      return outage.last.frozen ? withStoreClosedNotice(page) : page;
    }
    const decision = frontier && isCacheFrontierFresh(frontier, now, null, maxAgeMs)
      ? decideCacheFrontierHit(entry, frontier, now) : "render";
    if (decision === "serve") {
      // Unrelated writes must not copy the HTML body. Rebase only when the
      // frontier horizon requires the indexed slow check below.
      const page = fromStoredResponse(stored, request, pathname, waits);
      return frontier?.frozen ? withStoreClosedNotice(page) : page;
    }
    if (decision === "slow") {
      // Concurrent hits of one stored entry share one check (and one D1 scan);
      // the proof is only as fresh as the check's own start.
      // A check that takes longer than Δ proves nothing, so nobody waits for one.
      const flight = singleFlight(`check:${key}:${entry.s0}:${entry.renderedAt}`, () => client.check(entry.s0, entry.depHashes), {
        now: context.now ?? Date.now,
        waitUntil: (work) => context.waitUntil(work),
        maxWaitMs: CACHE_FRONTIER_DELTA_MS,
      });
      const checkedAt = flight.startedAt;
      const check = await flight.wait().catch(() => null);
      const finishedAt = (context.now ?? Date.now)();
      waits.slowCheckMs = finishedAt - checkedAt;
      // The slow proof is only fresh from when its request started. Scheduled
      // transitions can pass while that request is in flight, without a write.
      if (check && check.apiVersion === frontier!.apiVersion && !check.changed && check.S >= entry.s0 && check.S >= check.floor
        && finishedAt >= checkedAt && finishedAt - checkedAt <= CACHE_FRONTIER_DELTA_MS
        && (entry.validUntil === null || finishedAt < entry.validUntil)
        && (frontier!.frozen || entry.softMaxAgeSeconds === null || finishedAt - entry.renderedAt < entry.softMaxAgeSeconds * 1000)) {
        // Only the request that ran the check rebases the stored entry.
        if (flight.created) {
          const copy = stored.clone();
          context.waitUntil(storeCachedPage(context.cache, key, toStoredResponse(copy, { ...entry, s0: check.S })));
        }
        const page = fromStoredResponse(stored, request, pathname, waits);
        return frontier!.frozen ? withStoreClosedNotice(page) : page;
      }
    }
    // Nothing can be rendered for a closed store.
    if (closed || frontier?.frozen) {
      void stored.body?.cancel().catch(() => undefined);
      return storeClosedResponse(request, getPublicDiscoveryCacheControl(pathname) !== null);
    }
  }
  // A rejected/unproven entry is not consumed by the live render. Do not await
  // cancellation of a tee branch: another cache reader can still own its peer.
  if (stored) void stored.body?.cancel().catch(() => undefined);

  // Two checks in a row found the database silent: a render would only wait for it too.
  if (await databaseIsSilent(watch, await lastFrontier)) return silentStoreResponse(request, policy, workerVersion, context, watch);

  const now = context.now ?? Date.now;
  const coalesce = request.method === "GET" && readStorefrontSeenSeq(new URL(request.url)) === null;
  const running = coalesce ? joinableRender(key, now()) : null;
  if (running) {
    const shared = await awaitSharedRender(running.shared, context.renderJoinWaitMs ?? RENDER_JOIN_WAIT_MS);
    if (shared) {
      // Each joiner gets its own copy of the bytes and headers.
      const page = new Response(shared.body.slice(0), { status: shared.status, headers: shared.headers });
      return fromStoredResponse(page, request, pathname, waits, "MISS; coalesced");
    }
  }

  if (countsAsMadeUp(request, policy) && !(await (context.mayRender?.(request) ?? true))) return storefrontBusyResponse(request);

  const startedAt = now();
  const dependencies = createPageDependencies();
  const rendering = collectPageDependencies(dependencies, () => context.render(
    toPublicCacheRequest(request, policy.canonicalUrl),
  ));
  let share: (page: SharedRender | null) => void = () => undefined;
  if (coalesce && !running) leadRender(key, startedAt, new Promise((resolve) => { share = resolve; }));
  let rendered: Response | null;
  try {
    rendered = await unlessSilent(rendering, watch);
  } catch (error) {
    share(null);
    throw error;
  }
  if (!rendered) {
    share(null);
    void rendering.then((late) => late.body?.cancel()).catch(() => undefined);
    return silentStoreResponse(request, policy, workerVersion, context, watch);
  }
  let response = await unlessClosed(request, rendered, context, dependencies.degraded);
  const storable = request.method === "GET" && isStorableResponse(response);
  // A rejected entry's wait still delayed this answer.
  const status = response.headers.get("X-Cache-Status");
  const withWaits = status ? cacheStatusWithWaits(status, waits) : status;
  if (storable) {
    const copy = response.clone();
    context.waitUntil((async () => {
      // The render (and every read its components made while it streamed)
      // has finished once its body has.
      const body = await copy.arrayBuffer();
      const proven = pageEntryFromDependencies(dependencies);
      // A 404 page is stored only when the API's own bounded not-found cache served its lookup.
      const provenPage = copy.status !== 404 ? proven
        : proven && notFoundReadsAdmitted(dependencies) ? boundNotFoundEntry(proven, startedAt) : null;
      const isHtml = copy.headers.get("Content-Type")?.toLowerCase().includes("text/html") ?? false;
      const html = isHtml ? new TextDecoder().decode(body) : "";
      const page = toStoredResponse(copy, provenPage, body, pageEarlyHintLinks(html.slice(0, EARLY_HINT_HEAD_BYTES)));
      const policy = page.headers.get("Content-Security-Policy");
      if (isHtml && policy) {
        // Loaded on a render only: a cache hit needs none of these scripts.
        const { policyOfWrittenPage } = await import("./inline-script-policy");
        page.headers.set("Content-Security-Policy", await policyOfWrittenPage(policy, html));
      }
      if (page.status === 200) page.headers.set("ETag", await pageEntityTag(page.headers, body));
      // Joiners take the bytes whether or not the render proved its reads (they are as fresh as its
      // start), but never a render that fell back on a failed read: that page is its buyer's only.
      share(dependencies.degraded ? null : { status: page.status, headers: [...page.headers], body: body.slice(0) });
      // Only a proven render is stored.
      if (provenPage) await storeCachedPage(context.cache, key, page);
    })().catch(() => share(null)));
  } else {
    share(null);
  }
  if (withWaits !== status) {
    response = new Response(response.body, response);
    response.headers.set("X-Cache-Status", withWaits!);
  }
  return response;
}
