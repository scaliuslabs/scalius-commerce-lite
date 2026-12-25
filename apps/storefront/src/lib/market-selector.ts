/**
 * The market and language selectors and the geo suggestion
 * (docs/MARKETS-DESIGN.md D4): which countries and languages a buyer can
 * choose, in the page's language, and what the forms and the suggestion say.
 * They appear only while the store has more than one active presence (the
 * country form: more than one market; the language form: two languages in
 * the page's market), so a single-language store's pages stay as they are.
 */
import {
  backupMarket,
  defaultLocale,
  isStorefrontPagePath,
  marketLanguagePresences,
  marketOfPresence,
  presenceMarketCountry,
  presenceOfPath,
  presencePath,
  stripPresencePath,
  type MarketMatrix,
  type PublicMarket,
} from "@scalius/shared/markets";
import { countryChoices } from "./country-name";

export interface MarketCountryOption {
  code: string;
  name: string;
  /** The currency its market sells in (MARKETS-DESIGN step 6). */
  currencyCode?: string;
}

/** Every country an active market sells to, by name in the language of the words around them (`countryName`). */
export function marketCountryOptions(matrix: MarketMatrix, words: string, shopCurrencyCode?: string): MarketCountryOption[] {
  const currencyOf = new Map(matrix.markets.flatMap((market) => market.countries.map((code) => [code, market.currencyCode ?? shopCurrencyCode] as const)));
  const codes = new Set(matrix.markets.flatMap((market) => market.countries));
  return countryChoices(codes, words).map((choice) => ({ ...choice, currencyCode: currencyOf.get(choice.code) }));
}

/** The market a page is in: its presence's, else (the root) the backup market. */
export function pageMarket(matrix: MarketMatrix, presence: string | null): PublicMarket | null {
  return presence ? marketOfPresence(matrix, presence)?.market ?? null : backupMarket(matrix);
}

/** The country form appears only when the store sells in more than one market. */
export function hasSeveralMarkets(matrix: MarketMatrix | null | undefined): boolean {
  return (matrix?.markets.length ?? 0) > 1;
}

export interface LanguageOption {
  locale: string;
  /** The language in itself ("বাংলা", "English"), as Shopify's language form names it. */
  name: string;
}

function languageName(locale: string): string {
  try {
    const name = new Intl.DisplayNames([locale, "en"], { type: "language" }).of(locale) ?? locale;
    return name.charAt(0).toLocaleUpperCase(locale) + name.slice(1);
  } catch {
    return locale;
  }
}

/**
 * The language form's typeface: the device's own. The page's stack would
 * download a whole Bengali web font (187 KB) on every English page to draw
 * the one word "বাংলা".
 */
export const LANGUAGE_FORM_FONT = "ui-sans-serif, system-ui, sans-serif";

/** The languages a market's pages are in (the root's first); the form shows them when there are two or more. */
export function languageOptions(market: PublicMarket): LanguageOption[] {
  return marketLanguagePresences(market).map(({ locale }) => ({ locale, name: languageName(locale) }));
}

/** The country the selector shows as chosen: the one the page's subfolder names, else its market's first. */
export function selectedMarketCountry(matrix: MarketMatrix, presence: string | null): string | null {
  const market = pageMarket(matrix, presence);
  return market ? presenceMarketCountry(market, presence) : null;
}

/** The page market's languages as a header or a menu offers them: one form (POST to /localization), one choice each. */
export interface LanguageChoice {
  /** The country the page's market is chosen with (`country_code`). */
  country: string;
  /** The page a choice returns to (`return_to`). */
  returnTo: string;
  options: Array<LanguageOption & { selected: boolean }>;
}

/** The language choice of a page; null while its market has one language. */
export function languageChoice(matrix: MarketMatrix | null | undefined, presence: string | null, path: string): LanguageChoice | null {
  const market = matrix ? pageMarket(matrix, presence) : null;
  const options = market ? languageOptions(market) : [];
  const country = matrix && options.length > 1 ? selectedMarketCountry(matrix, presence) : null;
  if (!market || !country) return null;
  const selected = market.presences.find((each) => each.value === (presence ?? ""))?.locale;
  return { country, returnTo: returnPath(presence, path), options: options.map((option) => ({ ...option, selected: option.locale === selected })) };
}

/** What a localization form sends as `return_to`: the page's own address, whose presence says which language the buyer reads. */
export function returnPath(presence: string | null, path: string): string {
  return presencePath(presence, stripPresencePath(path, presence));
}

/** The address prefix (`en-in`, "" at the root) of the page a localization form was sent from. */
export const returnPathPresence = (returnTo: unknown): string =>
  (typeof returnTo === "string" ? presenceOfPath(returnTo.split(/[?#]/)[0]!) : null) ?? "";

/** The language of the page a localization form was sent from. */
export function returnPathLanguage(matrix: MarketMatrix, returnTo: unknown): string | null {
  const presence = returnPathPresence(returnTo);
  return presence ? marketOfPresence(matrix, presence)?.presence.locale ?? null : defaultLocale(matrix);
}

export interface MarketSelectorCopy {
  label: string;
  languageLabel: string;
  submit: string;
  suggestion: string;
  go: string;
  dismiss: string;
}

const COPY: Record<"en" | "bn", MarketSelectorCopy> = {
  en: {
    label: "Country/region",
    languageLabel: "Language",
    submit: "Update",
    suggestion: "Shopping from {country}? See the store for your country.",
    go: "Go",
    dismiss: "Dismiss",
  },
  bn: {
    label: "দেশ/অঞ্চল",
    languageLabel: "ভাষা",
    submit: "হালনাগাদ করুন",
    suggestion: "{country} থেকে কিনছেন? আপনার দেশের দোকান দেখুন।",
    go: "যান",
    dismiss: "বন্ধ করুন",
  },
};

export function marketSelectorCopy(language: string | null | undefined): MarketSelectorCopy {
  return language?.toLowerCase().startsWith("bn") ? COPY.bn : COPY.en;
}

/** A same-origin page path (its presence removed), else the home page. */
export function safeReturnPath(value: unknown): string {
  if (typeof value !== "string" || value.length > 2_048) return "/";
  let url: URL;
  try {
    url = new URL(value, "https://store.local");
  } catch {
    return "/";
  }
  if (url.origin !== "https://store.local" || !value.startsWith("/") || value.startsWith("//")) return "/";
  const pathname = stripPresencePath(url.pathname, presenceOfPath(url.pathname));
  return isStorefrontPagePath(pathname) ? `${pathname}${url.search}` : "/";
}
