import { currentPresence } from "@/lib/presence-url";

/**
 * Public API URL for plain browser `fetch` calls. Buyer pages use this instead
 * of the SSR transport (`transport.ts`), which would pull the generated SDK
 * client into every page bundle. Layout.astro injects `__API_BASE_URL__`, and
 * the page's CSP allows exactly that origin, so there is no other origin to
 * fall back to: a page rendered without it (the API was down) fails the call
 * and the caller shows its "try again" message.
 */
export function browserApiUrl(path: string): string {
  const base = window.__API_BASE_URL__;
  if (!base) {
    throw new Error(
      "PUBLIC_API_URL is not configured. Set the Payment return address in the dashboard under Settings > Store details > Web addresses > Advanced.",
    );
  }
  // An empty path is the base itself (callers append their own `/route`).
  if (!path) return base;
  return `${base}${path.startsWith("/") ? path : `/${path}`}`;
}

/**
 * The URL of a read whose answer is the market's (prices, its currency,
 * translated text: `PUBLIC_API_CACHE_ROUTES`, `market: { keyed: true }`),
 * with the page's presence; none at the root. Every browser read of such a
 * route is built here, so a price never arrives from another market than the
 * page it is shown on (`browser-url.test.ts` scans for one that is not).
 */
export function marketApiUrl(path: string): string {
  const url = browserApiUrl(path);
  const presence = currentPresence();
  return presence ? `${url}${url.includes("?") ? "&" : "?"}presence=${encodeURIComponent(presence)}` : url;
}
