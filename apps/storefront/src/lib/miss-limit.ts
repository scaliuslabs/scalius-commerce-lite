import { STANDARD_UNITS_PER_WINDOW, rateLimitIpSubject, storeRateLimitKey } from "@scalius/shared/rate-limit";

/**
 * Pages anyone can invent (`countsAsMadeUp`, public-worker-cache.ts) that one
 * address may make the storefront render in a minute: each new one costs a
 * render and its database reads. Five a second leaves room for the many
 * phones a mobile network puts behind one address.
 */
export const MADE_UP_RENDERS_PER_MINUTE = 300;

export interface RenderLimiter {
  limit(options: { key: string; delta?: number }): Promise<{ success: boolean }>;
}

const LOOPBACK = /^(?:127\.|::1$)/;

/**
 * Whether the visitor may have one more made-up page rendered. Fails open: without the
 * limiter or an address, and for a crawler Cloudflare itself verified, the
 * page is drawn.
 */
export async function mayRender(request: Request, limiter: RenderLimiter | undefined): Promise<boolean> {
  const address = request.headers.get("cf-connecting-ip")?.trim();
  if (!limiter || !address || LOOPBACK.test(address)) return true;
  if ((request as { cf?: { verifiedBotCategory?: string } }).cf?.verifiedBotCategory) return true;
  try {
    const key = await storeRateLimitKey(new URL(request.url).hostname, "storefront:query-render", rateLimitIpSubject(address));
    return (await limiter.limit({ key, delta: STANDARD_UNITS_PER_WINDOW / MADE_UP_RENDERS_PER_MINUTE })).success;
  } catch {
    return true;
  }
}
