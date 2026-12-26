/**
 * The geo hint (MARKETS-DESIGN D4): the visitor's country (`cf-ipcountry`),
 * which presets a phone field's country choice, and which market it suggests
 * for a page, or none. Only a suggestion: the
 * banner asks, the buyer chooses. Private, never cached, and never asked by
 * a buyer who already chose a market.
 */
import type { APIRoute } from "astro";
import { readMarketSelectionCookie } from "@scalius/shared/market-selection";
import {
  resolveMarket,
  normalizeMarketCountry,
} from "@scalius/shared/markets";
import { getLayoutData } from "@/lib/api/storefront";
import { countryName } from "@/lib/country-name";
import { storefrontLanguage } from "@/lib/storefront-language";
import { languageOptions } from "@/lib/market-selector";

export const prerender = false;

const HEADERS = { "Content-Type": "application/json", "Cache-Control": "private, no-store" };

export const GET: APIRoute = async ({ request, url }) => {
  const geoCountry = normalizeMarketCountry(
    (request as Request & { cf?: { country?: string } }).cf?.country ?? request.headers.get("CF-IPCountry"),
  );
  const none = new Response(JSON.stringify({ suggestion: null, country: geoCountry }), { headers: HEADERS });
  const path = url.searchParams.get("path") ?? "/";
  const matrix = (await getLayoutData())?.markets;
  if (!geoCountry || !matrix || !path.startsWith("/") || path.length > 2_048) return none;
  const resolution = resolveMarket(matrix, {
    surface: "page",
    pathname: path,
    selection: readMarketSelectionCookie(request.headers.get("Cookie")),
    geoCountry,
    crawler: false,
    navigation: false,
  });
  if (!resolution.suggestion || !resolution.market) return none;
  return new Response(JSON.stringify({
    country: geoCountry,
    suggestion: {
      market: { id: resolution.suggestion.market.id, name: resolution.suggestion.market.name },
      country: geoCountry,
      // Named in the language of the banner's sentence (`marketSelectorCopy`), which has none but these.
      countryName: countryName(geoCountry, storefrontLanguage(resolution.presence?.locale)),
      languages: languageOptions(resolution.suggestion.market),
    },
  }), { headers: HEADERS });
};
