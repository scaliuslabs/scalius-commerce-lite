import { bytesToBase64Url } from "@scalius/shared/base64url";
import {
  PRIVATE_NO_STORE_CACHE_CONTROL,
  isBuyerShellPathname,
} from "./cache-policy";

// Public catalog HTML carries no personal data: browsers revalidate every
// load but may keep the page for back/forward navigation (bfcache). Private
// pages (checkout, account, receipts) are set to no-store elsewhere. The cart
// shell is stored at the edge but stays no-store in the browser: the buyer's
// typed contact details and address live in that document.
const HTML_BROWSER_CACHE_CONTROL = "no-cache";
// The gateway owns edge storage (validated by dependencies). Browser
// copies must revalidate so crawlers never outlive the edge copy.
const DISCOVERY_BROWSER_CACHE_CONTROL =
  "public, max-age=0, no-cache, must-revalidate";
const PUBLIC_DISCOVERY_CONTENT_TYPES = [
  "application/xml",
  "text/xml",
  "text/plain",
] as const;

export function getPublicDiscoveryCacheControl(
  pathname: string,
): string | null {
  if (
    pathname === "/api/product-feed.xml" ||
    pathname === "/api/facebook-feed.xml"
  ) {
    return DISCOVERY_BROWSER_CACHE_CONTROL;
  }

  if (
    pathname === "/blog/feed.xml" ||
    pathname === "/.well-known/ucp" ||
    pathname === "/llms.txt"
  ) {
    return DISCOVERY_BROWSER_CACHE_CONTROL;
  }

  if (
    pathname === "/robots.txt" ||
    pathname === "/sitemap.xml" ||
    /^\/sitemap-.*\.xml$/.test(pathname)
  ) {
    return DISCOVERY_BROWSER_CACHE_CONTROL;
  }

  return null;
}

export function applyBrowserCachePolicyForPublicResponse(
  response: Response,
  pathname: string,
): void {
  const discoveryCacheControl = getPublicDiscoveryCacheControl(pathname);
  if (discoveryCacheControl) {
    response.headers.set("Cache-Control", discoveryCacheControl);
    response.headers.delete("Set-Cookie");
    response.headers.delete("set-cookie");
    response.headers.delete("Pragma");
    response.headers.delete("Expires");
    return;
  }

  if (isBuyerShellPathname(pathname)) {
    // Kept by no browser, so there is never a copy to ask about.
    response.headers.delete("ETag");
    response.headers.set("Cache-Control", PRIVATE_NO_STORE_CACHE_CONTROL);
    response.headers.set("Pragma", "no-cache");
    response.headers.set("Expires", "0");
    return;
  }

  response.headers.set("Cache-Control", HTML_BROWSER_CACHE_CONTROL);
  response.headers.delete("Pragma");
  response.headers.delete("Expires");
}

/** What a stored page says about its own delivery and its proof (`X-Scalius-*`): never what makes it another page. */
const DELIVERY_HEADER = /^(?:cache-control|date|etag|x-cache-status|x-storefront-build|x-scalius-.*)$/;

/**
 * The tag of a stored page: its bytes and every header a browser keeps with
 * them. The headers count because a browser that hears "not modified" keeps
 * its old `Content-*` ones, the page's policy included. Weak: the edge
 * compresses the page per browser.
 */
export async function pageEntityTag(headers: Headers, body: ArrayBuffer): Promise<string> {
  const kept = [...headers].filter(([name]) => !DELIVERY_HEADER.test(name)).map(([name, value]) => `${name}: ${value}\n`).join("");
  const head = new TextEncoder().encode(`${kept}\n`);
  const bytes = new Uint8Array(head.byteLength + body.byteLength);
  bytes.set(head);
  bytes.set(new Uint8Array(body), head.byteLength);
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)).subarray(0, 12);
  return `W/"${bytesToBase64Url(hash)}"`;
}

/** All a "not modified" answer says; the browser has the rest. */
const NOT_MODIFIED_HEADERS = ["Cache-Control", "ETag", "Vary", "Strict-Transport-Security", "X-Cache-Status", "X-Storefront-Build"];

/**
 * The gateway's last step: a browser or crawler that already holds exactly
 * this page gets "not modified" instead of the page again. The page was
 * validated for this request as for any other, so a change shows at once. A
 * response without a tag (a live render, a buyer's own copy) is always sent.
 */
export function answerUnchangedPage(request: Request, response: Response): Response {
  const tag = response.headers.get("ETag");
  const held = request.headers.get("If-None-Match");
  if (!tag || !held || response.status !== 200 || !held.split(",").some((value) => value.trim() === tag)) return response;
  void response.body?.cancel().catch(() => undefined);
  const headers = new Headers();
  for (const name of NOT_MODIFIED_HEADERS) {
    const value = response.headers.get(name);
    if (value !== null) headers.set(name, value);
  }
  return new Response(null, { status: 304, headers });
}

export function isSuccessfulPublicDiscoveryResponse(
  response: Response,
  pathname: string,
): boolean {
  if (!getPublicDiscoveryCacheControl(pathname)) return false;
  if (response.status !== 200) return false;

  const contentType = response.headers.get("Content-Type")?.toLowerCase() ?? "";
  return PUBLIC_DISCOVERY_CONTENT_TYPES.some((type) => contentType.includes(type));
}
