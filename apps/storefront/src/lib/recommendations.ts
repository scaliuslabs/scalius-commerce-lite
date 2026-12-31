import type { ProductRecommendationReason, ProductRecommendations } from "@/lib/api/types";
import { marketApiUrl } from "@/lib/api/browser-url";
import { readInBackground } from "@/lib/background-read";
import { pageLanguage } from "@/lib/store-time-zone";
import { isProductRecommendations } from "./recommendation-shape";

const TITLES = {
  en: { also_bought: "Customers also bought", popular: "Popular right now", new_arrivals: "New arrivals", similar: "You might also like" },
  bn: { also_bought: "কাস্টমাররা এগুলোও কিনেছেন", popular: "এখন জনপ্রিয়", new_arrivals: "নতুন এসেছে", similar: "আপনার পছন্দ হতে পারে" },
} as const;

/** The arrows of a row that slides: what they bring, named by the row. */
export const RAIL_WORDS = {
  en: { previous: (title: string) => `Previous in ${title}`, next: (title: string) => `Next in ${title}` },
  bn: { previous: (title: string) => `${title}: আগেরগুলো`, next: (title: string) => `${title}: পরেরগুলো` },
} as const;

/**
 * One honest title per kind of recommendation list: "Customers also bought"
 * only when the API says the list is mostly real co-purchase data. In the
 * page's language (Bangla on a Bangla page).
 */
export function recommendationTitle(reason: ProductRecommendationReason, language: string = pageLanguage()): string {
  const titles = language.toLowerCase().startsWith("bn") ? TITLES.bn : TITLES.en;
  switch (reason) {
    case "also_bought":
      return titles.also_bought;
    case "popular":
      return titles.popular;
    case "new_arrivals":
      return titles.new_arrivals;
    default:
      return titles.similar;
  }
}

/** Most source ids a storefront surface sends (the API uses at most 20). */
const RECOMMENDATION_SOURCE_ID_LIMIT = 10;

/**
 * Sorted, de-duplicated source ids, so every surface showing the same items
 * (cart drawer, order confirmation) shares one API cache entry.
 */
export function recommendationSourceIds(productIds: readonly string[]): string[] {
  return Array.from(new Set(productIds.map((id) => id.trim()).filter(Boolean)))
    .sort()
    .slice(0, RECOMMENDATION_SOURCE_ID_LIMIT);
}

// Apart from this module's words and fetch so a product read (the first add to cart's quick add) never downloads them.
export { isProductRecommendations };

/** Query string for the public recommendations endpoint (product ids are not personal data). */
export function recommendationQuery(productIds: readonly string[], limit: number): string {
  const params = new URLSearchParams();
  const sourceIds = recommendationSourceIds(productIds);
  if (sourceIds.length > 0) params.set("productIds", sourceIds.join(","));
  params.set("limit", String(limit));
  return params.toString();
}

/**
 * Browser read for the cart drawer. A plain cookie-less GET, so the API's
 * public cache serves it; failures (and a read still throttled after its
 * waits) just leave the row out.
 */
export async function fetchRecommendationsFromBrowser(
  productIds: readonly string[],
  limit: number,
  signal?: AbortSignal,
): Promise<ProductRecommendations | null> {
  try {
    // Throttled, it waits and tries again; still throttled, the drawer simply shows no row.
    const response = await readInBackground(() => fetch(
      marketApiUrl(`/products/recommendations?${recommendationQuery(productIds, limit)}`),
      { headers: { Accept: "application/json" }, signal },
    ), { signal });
    if (!response?.ok) return null;
    const json = (await response.json().catch(() => null)) as { data?: unknown } | null;
    return isProductRecommendations(json?.data) ? json.data : null;
  } catch {
    return null;
  }
}
