import { STANDARD_UNITS_PER_WINDOW, rateLimitIpSubject, storeRateLimitKey } from "@scalius/shared/rate-limit";

/**
 * Pages with a query (a search, a filter, a sort, a page number) that one
 * address may make the storefront render in a minute. Anyone can invent such
 * an address, and each new one costs a render and its database reads. Stored
 * pages cost nothing here, and neither do pages without a query, whose number
 * the catalogue bounds: a search engine reading the whole shop is never
 * counted. Five a second leaves room for the many phones a mobile network
 * puts behind one address.
 */
export const QUERY_RENDERS_PER_MINUTE = 300;

export interface RenderLimiter {
  limit(options: { key: string; delta?: number }): Promise<{ success: boolean }>;
}

const LOOPBACK = /^(?:127\.|::1$)/;

/**
 * Whether the visitor may have this page rendered. Fails open: without the
 * limiter or an address, and for a crawler Cloudflare itself verified, the
 * page is drawn.
 */
export async function mayRender(request: Request, pageUrl: URL, limiter: RenderLimiter | undefined): Promise<boolean> {
  const address = request.headers.get("cf-connecting-ip")?.trim();
  if (!limiter || !address || pageUrl.search === "" || LOOPBACK.test(address)) return true;
  if ((request as { cf?: { verifiedBotCategory?: string } }).cf?.verifiedBotCategory) return true;
  try {
    const key = await storeRateLimitKey(pageUrl.hostname, "storefront:query-render", rateLimitIpSubject(address));
    return (await limiter.limit({ key, delta: STANDARD_UNITS_PER_WINDOW / QUERY_RENDERS_PER_MINUTE })).success;
  } catch {
    return true;
  }
}
