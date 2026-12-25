// The language of a page (`<html lang>`), one answer for the server's render and the
// page's scripts: its amounts, counts and dates are written in it (`pageLanguage`).
import { activePresences, defaultLocale, marketOfPresence, type MarketMatrix } from "@scalius/shared/markets";
import { checkoutLanguageBaseCode } from "@scalius/shared/checkout-language-format";

/** Whether the store sells at more than one URL: the selector, hreflang and the suggestion appear only then. */
export function hasSeveralPresences(matrix: MarketMatrix | null | undefined): boolean {
  return activePresences(matrix ?? { markets: [] }).length > 1;
}

/**
 * A page's language (`<html lang>`): a subfolder presence's locale
 * (`/en-in`); on root pages the store default once the store sells at more
 * than one URL (hreflang names it), else the page's own document language.
 */
export function presencePageLanguage(matrix: MarketMatrix | null | undefined, presence: string | null, documentLanguage: string): string {
  const markets = matrix ?? { markets: [] };
  const entry = presence ? marketOfPresence(markets, presence) : null;
  return entry?.presence.locale ?? (hasSeveralPresences(markets) ? defaultLocale(markets) : null) ?? documentLanguage;
}

/**
 * A page's language from the layout read alone, by Layout's own rules: the
 * presence's locale, else the store default, else the storefront copy's
 * language (Layout's document language). Server code that runs beside a page
 * (buyer UI requests, app components) names the same language the page does.
 */
export function layoutPageLanguage(layout: { markets?: MarketMatrix | null; storefrontCopy?: { languageCode?: string | null } | null } | null | undefined, presence: string | null): string {
  return presencePageLanguage(layout?.markets, presence, checkoutLanguageBaseCode(layout?.storefrontCopy?.languageCode));
}
