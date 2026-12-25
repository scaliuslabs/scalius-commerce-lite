/**
 * The market and language selectors' target (Shopify's `/localization`): a
 * buyer's explicit choice. A plain form POST, so it works without
 * JavaScript. The country picks the market; its language is the one chosen
 * (`locale_code`, the language form), else the one the buyer reads now
 * (`return_to`'s own), else their browser's, else the market's first
 * (`presenceInLanguage`): a buyer who changes country never lands in a
 * language because of the country. It saves the country, the presence and a stamp of this press in the `localization` cookie
 * and answers 303 to the same page under that presence. The gateway then keeps later navigations there
 * (lib/market-presence.ts). Never cached; never a geo decision.
 */
import type { APIRoute } from "astro";
import { formatMarketSelection, readMarketSelectionCookie } from "@scalius/shared/market-selection";
import {
  acceptedLanguages,
  backupMarket,
  marketOfCountry,
  normalizeMarketCountry,
  presenceInLanguage,
  presencePath,
} from "@scalius/shared/markets";
import { shouldRejectCrossOriginCookieRequest } from "@scalius/shared/request-origin-guard";
import { getLayoutData } from "@/lib/api/storefront";
import { marketSelectionCookieHeader } from "@/lib/market-presence";
import { returnPathLanguage, returnPathPresence, safeReturnPath } from "@/lib/market-selector";
import { readBoundedForm } from "@/lib/bounded-body";

export const prerender = false;

const MAX_FORM_BODY_BYTES = 4 * 1024;
const NO_STORE = "private, no-cache, no-store, must-revalidate";

function seeOther(location: string, cookie?: string): Response {
  const headers = new Headers({ Location: location, "Cache-Control": NO_STORE });
  if (cookie) headers.append("Set-Cookie", cookie);
  return new Response(null, { status: 303, headers });
}

export const POST: APIRoute = async ({ request, url }) => {
  if (shouldRejectCrossOriginCookieRequest(request)) return new Response("Forbidden", { status: 403 });
  if (Number(request.headers.get("Content-Length") ?? 0) > MAX_FORM_BODY_BYTES) return new Response("Payload too large", { status: 413 });
  const read = await readBoundedForm(request, MAX_FORM_BODY_BYTES);
  if (!read.ok && read.reason === "too_large") return new Response("Payload too large", { status: 413 });
  if (!read.ok) return seeOther("/");
  const form = read.value;
  const returnTo = safeReturnPath(form.get("return_to"));
  const country = normalizeMarketCountry(form.get("country_code"));
  const matrix = (await getLayoutData())?.markets;
  if (!country || !matrix) return seeOther(returnTo);
  const market = marketOfCountry(matrix, country) ?? backupMarket(matrix);
  const locale = form.get("locale_code");
  const presence = market
    ? presenceInLanguage(market, [
      typeof locale === "string" ? locale : null,
      returnPathLanguage(matrix, form.get("return_to")),
      ...acceptedLanguages(request.headers.get("Accept-Language")),
    ])
    : null;
  if (!presence) return seeOther(returnTo);
  // A language of the market the buyer is in is no choice of a country: the country he picked, and that press, stand.
  const onlyLanguage = typeof locale === "string" && market!.presences.some((own) => own.value === returnPathPresence(form.get("return_to")));
  const before = onlyLanguage ? readMarketSelectionCookie(request.headers.get("Cookie")) : null;
  const picked = !onlyLanguage ? { country, stamp: Date.now().toString(36) }
    : before && market!.countries.includes(before.country) ? before : { country };
  const cookie = marketSelectionCookieHeader(
    formatMarketSelection({ ...picked, presence: presence.value }),
    url.protocol === "https:",
  );
  return seeOther(presencePath(presence.value, returnTo), cookie);
};

export const GET: APIRoute = () => new Response("Method Not Allowed", {
  status: 405,
  headers: { Allow: "POST", "Cache-Control": NO_STORE },
});
