// The store's time zone and country for buyer-facing numbers and dates
// (orders, reviews, blog posts, messages, catalog counts): server renders read
// them from the request's layout payload; browser code reads the
// `data-store-time-zone` and `data-store-region` attributes Layout.astro puts
// on <html>. Neither is the buyer's device zone or the Worker's (UTC).
// Formatting itself is `@scalius/shared/locale-format` (Intl, CLDR).
import { DEFAULT_STORE_TIME_ZONE, isValidTimeZone } from "@scalius/shared/commerce-time";
import {
  DEFAULT_STORE_REGION,
  baseLanguage,
  dateLocale,
  formatDateTime,
  formatNumber,
  numberLocale,
} from "@scalius/shared/locale-format";
import { getRuntimeStoreLanguage, getRuntimeStoreRegion, getRuntimeStoreTimeZone } from "./api/runtime";

export function storeTimeZone(): string {
  const server = getRuntimeStoreTimeZone();
  if (server) return server;
  if (typeof document !== "undefined") {
    const attribute = document.documentElement.dataset.storeTimeZone;
    if (isValidTimeZone(attribute)) return attribute;
  }
  return DEFAULT_STORE_TIME_ZONE;
}

/** The page's country (ISO 3166-1 alpha-2): the presence's, else the store's; Bangladesh by default. */
export function storeRegion(): string {
  const server = getRuntimeStoreRegion();
  if (server) return server;
  if (typeof document !== "undefined") {
    const attribute = document.documentElement.dataset.storeRegion;
    if (attribute && /^[A-Z]{2}$/.test(attribute)) return attribute;
  }
  return DEFAULT_STORE_REGION;
}

/**
 * The page's language (server renders read the request's layout payload;
 * browser code the `lang` Layout.astro puts on <html>, the same rule:
 * ./page-language). Its digits are the page's digits: Bangla on a Bangla page.
 */
export function pageLanguage(): string {
  const server = getRuntimeStoreLanguage();
  if (server) return server;
  if (typeof document !== "undefined" && document.documentElement.lang) return document.documentElement.lang;
  return "en";
}

/** The page's locale: its language in its country ("de-DE", "bn-BD"), as dates and app requests take it. */
export function pageLocale(): string {
  return dateLocale(pageLanguage(), storeRegion());
}

/**
 * A number as the page writes it, whatever language its words are in: Bangla
 * digits on a Bangla page, "1.234" on a German one, lakhs in Bangladesh. No
 * format takes a language, so a caller cannot hand in the language of the words
 * (English where a store has none of its own), which once wrote €18,99 beside
 * €3.99.
 */
export function formatCount(value: number, options?: Intl.NumberFormatOptions): string {
  return formatNumber(value, numberLocale(pageLanguage(), storeRegion()), options);
}

/** A calendar year in the page's digits, never grouped ("২০২৬", not "২,০২৬"). */
export function formatPageYear(year: number): string {
  return formatCount(year, { useGrouping: false });
}

/** A buyer-facing instant in store time, in the page's language ("Oct 7, 2026, 3:42 PM"; Bangla on the 24-hour clock). */
export function formatStoreDateTime(
  value: Date | number,
  options: Intl.DateTimeFormatOptions,
  timeZone: string = storeTimeZone(),
): string {
  // Bangla writes times on the 24-hour clock ("১৫:৪২"), never with a Latin "PM".
  const clock = baseLanguage(pageLanguage()) === "bn" && (options.timeStyle || options.hour) && options.hourCycle === undefined && options.hour12 === undefined
    ? { hourCycle: "h23" as const }
    : {};
  return formatDateTime(value, pageLocale(), { ...options, ...clock, timeZone });
}
