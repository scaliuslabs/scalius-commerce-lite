import { isPublicApiCacheRoute } from "@scalius/shared/public-api-cache-routes";

/** Anonymous public reads eligible for dependency-validated caching. */
export interface PublicApiCachePolicy {
  canonicalUrl: string;
}

/** Internal query parameter carrying the Worker version into the key. */
const CACHE_VERSION_QUERY_PARAM = "__cv";

function hasPrivateRequestSignals(request: Request): boolean {
  return (
    request.headers.has("Authorization") ||
    request.headers.has("Cookie") ||
    request.headers.has("X-API-Token")
  );
}

function buildPublicApiCacheKey(url: URL): string {
  const pathname = url.pathname.replace(/\/$/, "") || "/";
  const entries = [...url.searchParams.entries()].sort(
    ([leftKey, leftValue], [rightKey, rightValue]) =>
      leftKey.localeCompare(rightKey) || leftValue.localeCompare(rightValue),
  );
  const params = new URLSearchParams();
  for (const [key, value] of entries) params.append(key, value);
  const query = params.toString();
  return query ? `${pathname}?${query}` : pathname;
}

export function getPublicApiCachePolicy(
  request: Request,
): PublicApiCachePolicy | null {
  if (request.method !== "GET" && request.method !== "HEAD") return null;
  if (hasPrivateRequestSignals(request)) return null;

  const url = new URL(request.url);
  // A request naming a key's version could address another deploy's entry.
  if (url.searchParams.has(CACHE_VERSION_QUERY_PARAM)) return null;
  if (!isPublicApiCacheRoute(url)) return null;

  return {
    canonicalUrl: new URL(buildPublicApiCacheKey(url), url.origin).toString(),
  };
}

/**
 * The dependency-validated key of a public read: the canonical URL and the
 * Worker version (the entry carries its own proof). Never enable a Workers
 * Cache entrypoint: its hits would skip validation.
 */
export function withDvcIdentity(canonicalUrl: string, version: string): string {
  const url = new URL(canonicalUrl);
  url.searchParams.append(CACHE_VERSION_QUERY_PARAM, version);
  return url.toString();
}

/**
 * A read's public cache headers: on a 200, and on a 404 (a "not found" is a
 * public answer too, cached with the dependencies that would make the
 * resource appear: public-read.ts). Only the API's own validating reader
 * stores it; no CDN or browser copy is ever served unvalidated.
 *
 * One stored answer serves every website, so its access headers name none of
 * them: it was read without a cookie or a token, and any page may read it.
 */
export function decoratePublicApiResponse(response: Response): Response {
  if ((!response.ok && response.status !== 404) || response.headers.get("Cache-Control")?.includes("no-store")) {
    return response;
  }

  const headers = new Headers(response.headers);
  headers.set("Cache-Control", "public, max-age=0, no-cache, must-revalidate");
  headers.set("Cloudflare-CDN-Cache-Control", "no-store");
  headers.set("CDN-Cache-Control", "no-store");
  headers.set("Access-Control-Allow-Origin", "*");
  headers.delete("Access-Control-Allow-Credentials");
  const vary = (headers.get("Vary") ?? "").split(",").map((name) => name.trim()).filter((name) => name && name.toLowerCase() !== "origin");
  if (vary.length > 0) headers.set("Vary", vary.join(", "));
  else headers.delete("Vary");
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}
