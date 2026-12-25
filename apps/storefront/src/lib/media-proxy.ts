// The store's media on its own origin: `/media/<id>.<ext>[/<width>.webp]`.
// A page's first-screen photos (lib/first-screen-photos.ts) then reuse the
// connection that carried the page (no second DNS lookup, TLS handshake or
// HTTP/2 connection ahead of the LCP image).
// The bytes come from the API Worker over the service binding (it reads R2).
// Browsers get a year-long immutable header; this data center's cache keeps
// a copy. An object key's bytes can change (renditions are re-made under the
// same keys) or go (a permanent delete), and the Cache API cannot be purged
// across data centers, so a copy older than a day is served once more while it
// is read again (`MEDIA_EDGE_FRESH_SECONDS`): no buyer waits for the API, and
// the next one gets the new bytes or the 404. A copy nobody asked for in a
// week is gone (`MEDIA_EDGE_MAX_AGE_SECONDS`). The gateway answers these paths
// before Astro: no page render, no layout read.
//
// The path is the R2 object key, so moving a photo to this origin swaps only
// the media address before it. `/media` alone (a CMS page) and every other
// path are not this route.

import { INTERNAL_SERVICE_ORIGIN } from "@scalius/shared/platform-config";

const STOREFRONT_MEDIA_PREFIX = "/media/";

/** The longest object key (`media/<id>.<ext>/<width>.webp`) a request may name. */
const KEY_MAX_LENGTH = 200;
/** The shape the API accepts (`validateMediaObjectKey`): `media/<id>.<ext>` and its `/<width>.webp` renditions. */
const KEY_PATTERN = /^media\/[A-Za-z0-9][A-Za-z0-9/_-]*\.[A-Za-z0-9]{1,10}(?:\/[1-9]\d{0,3}\.webp)?$/;
/** Objects up to this size are kept in the data-center cache; larger ones (video) stream. */
export const MEDIA_CACHE_MAX_BYTES = 8 * 1024 * 1024;
const IMMUTABLE = "public, max-age=31536000, immutable";
/** A copy older than this is served and read again: the next request gets a replaced object's bytes, or a deleted object's 404. */
export const MEDIA_EDGE_FRESH_SECONDS = 24 * 60 * 60;
/** The longest a data center keeps a copy it could not or did not refresh. */
export const MEDIA_EDGE_MAX_AGE_SECONDS = 7 * 24 * 60 * 60;
/** When the copy was read from the API (ms); on the stored copy only, never sent to a buyer. */
const STORED_AT_HEADER = "X-Media-Stored-At";

/** The R2 object key a gateway path names; null for any other path. */
export function mediaKeyOfPath(pathname: string): string | null {
  if (!pathname.startsWith(STOREFRONT_MEDIA_PREFIX)) return null;
  const key = pathname.slice(1);
  return key.length <= KEY_MAX_LENGTH && !key.includes("//") && KEY_PATTERN.test(key) ? key : null;
}

/**
 * The data-center cache key of one object: the store's own origin (one
 * store's cache never serves another's) and the object key, nothing else,
 * so the entry outlives every deploy of either Worker (a deploy re-fetches
 * no image); it is refreshed and expires by age instead.
 */
export function mediaCacheKey(store: string, key: string): string {
  return `${INTERNAL_SERVICE_ORIGIN}/__storefront-media/${encodeURIComponent(store)}/${key}`;
}

function defaultCache(): Cache | null {
  return typeof caches === "undefined" ? null : (caches as unknown as { default?: Cache }).default ?? null;
}

const notFound = () =>
  new Response("Not Found", {
    status: 404,
    headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" },
  });

/** Request headers that change the answer from a cached copy (range and validators). */
function cacheLookupHeaders(request: Request): Headers {
  const headers = new Headers();
  for (const name of ["Range", "If-None-Match", "If-Modified-Since", "If-Range"]) {
    const value = request.headers.get(name);
    if (value) headers.set(name, value);
  }
  return headers;
}

function publicHeaders(source: Headers): Headers {
  const headers = new Headers();
  for (const name of ["Content-Type", "Content-Length", "Content-Range", "ETag", "Last-Modified"]) {
    const value = source.get(name);
    if (value) headers.set(name, value);
  }
  headers.set("Accept-Ranges", "bytes");
  headers.set("Cache-Control", IMMUTABLE);
  headers.set("X-Content-Type-Options", "nosniff");
  headers.set("Access-Control-Allow-Origin", "*");
  return headers;
}

export interface StorefrontMediaContext {
  env: { BACKEND_API?: Fetcher };
  waitUntil: (promise: Promise<unknown>) => void;
  /** The data-center cache (`caches.default`); injected in tests. */
  cache?: Cache | null;
  /** Injected in tests. */
  now?: () => number;
}

function readObject(backend: Fetcher, key: string, headers: HeadersInit): Promise<Response | null> {
  return backend
    .fetch(new Request(`${INTERNAL_SERVICE_ORIGIN}/api/v1/media/${key}`, { headers }))
    .catch(() => null);
}

/** Whether a whole object may be kept. */
function isStorableObject(upstream: Response): boolean {
  const size = Number(upstream.headers.get("Content-Length"));
  return upstream.status === 200 && Number.isFinite(size) && size > 0 && size <= MEDIA_CACHE_MAX_BYTES;
}

/** Keeps `response` as the edge copy: its own lifetime (the Cache API honours it), the buyer's stays immutable. */
function storeCopy(cache: Cache, cacheKey: string, response: Response, storedAt: number): Promise<void> {
  const stored = new Response(response.body, { status: response.status, headers: response.headers });
  stored.headers.set("Cache-Control", `public, max-age=${MEDIA_EDGE_MAX_AGE_SECONDS}`);
  stored.headers.set(STORED_AT_HEADER, String(storedAt));
  return cache.put(cacheKey, stored);
}

/** The copies this isolate is reading again: one read per copy, however many buyers ask meanwhile. */
const refreshing = new Set<string>();

/** Reads an old copy again: new bytes replace it, a deleted object removes it, a failed read leaves it. */
async function refreshCopy(cache: Cache, cacheKey: string, key: string, backend: Fetcher, now: number): Promise<void> {
  if (refreshing.has(cacheKey)) return;
  refreshing.add(cacheKey);
  try {
    const upstream = await readObject(backend, key, { Accept: "*/*" });
    if (!upstream) return;
    if (isStorableObject(upstream)) {
      await storeCopy(cache, cacheKey, new Response(upstream.body, { headers: publicHeaders(upstream.headers) }), now);
      return;
    }
    await upstream.body?.cancel();
    if (upstream.ok || upstream.status === 404) await cache.delete(cacheKey);
  } catch {
    // The copy stays until its own expiry; the next request tries again.
  } finally {
    refreshing.delete(cacheKey);
  }
}

/**
 * The gateway's answer for a `/media/…` path; null for any other path. A hit
 * is one cache read, and an old copy is read again after the answer. A miss streams the object from the API to the buyer
 * while a copy goes into the cache (never buffered whole). A range request
 * is answered from a cached copy, else passed through uncached.
 */
export async function serveStorefrontMedia(
  request: Request,
  context: StorefrontMediaContext,
): Promise<Response | null> {
  const url = new URL(request.url);
  if (!url.pathname.startsWith(STOREFRONT_MEDIA_PREFIX)) return null;
  if (request.method !== "GET" && request.method !== "HEAD") {
    return new Response(null, { status: 405, headers: { Allow: "GET, HEAD" } });
  }
  const key = mediaKeyOfPath(url.pathname);
  if (!key) return notFound();
  const head = request.method === "HEAD";

  const cache = context.cache === undefined ? defaultCache() : context.cache;
  const cacheKey = cache ? mediaCacheKey(url.origin, key) : null;
  const backend = context.env.BACKEND_API;
  const now = (context.now ?? Date.now)();
  if (cache && cacheKey) {
    const hit = await cache.match(new Request(cacheKey, { headers: cacheLookupHeaders(request) })).catch(() => undefined);
    if (hit) {
      const storedAt = Number(hit.headers.get(STORED_AT_HEADER));
      if (backend && now - storedAt >= MEDIA_EDGE_FRESH_SECONDS * 1000) {
        context.waitUntil(refreshCopy(cache, cacheKey, key, backend, now));
      }
      return new Response(head ? null : hit.body, { status: hit.status, headers: publicHeaders(hit.headers) });
    }
  }

  if (!backend) return notFound();
  const forwarded = new Headers({ Accept: request.headers.get("Accept") ?? "*/*" });
  const range = request.headers.get("Range");
  if (range) forwarded.set("Range", range);
  const upstream = await readObject(backend, key, forwarded);
  if (!upstream) return new Response("Bad Gateway", { status: 502, headers: { "Cache-Control": "no-store" } });
  if (upstream.status === 404) return notFound();
  if (!upstream.ok) {
    await upstream.body?.cancel().catch(() => undefined);
    return new Response("Bad Gateway", { status: 502, headers: { "Cache-Control": "no-store" } });
  }

  const response = new Response(head ? null : upstream.body, {
    status: upstream.status,
    headers: publicHeaders(upstream.headers),
  });
  if (cache && cacheKey && !head && isStorableObject(upstream)) {
    context.waitUntil(storeCopy(cache, cacheKey, response.clone(), now).catch(() => undefined));
  }
  return response;
}
