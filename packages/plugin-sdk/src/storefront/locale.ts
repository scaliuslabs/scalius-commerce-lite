// Words, numbers, money and dates in the page's language and the store's
// country, through the platform's one formatting layer
// (`@scalius/shared/locale-format`): the digits, grouping and plural rules
// the store's own pages use ("১২টি রিভিউ" in Bangla, "1 review" in English).

import type { StorefrontRenderContext } from "@scalius/shared/plugins/storefront-protocol";
import { baseLanguage, dateLocale, formatDateTime, formatNumber as formatLocaleNumber, numberLocale } from "@scalius/shared/locale-format";
import { pluralCategory } from "@scalius/shared/locale-words";
import { currencyExponent } from "@scalius/shared/currency-policy";
import { commerceWallTimeToEpoch } from "@scalius/shared/commerce-time";
import { isAppText, moneyIn, type AppText } from "@scalius/shared/plugins/reader-text";
import { t as read } from "../text";

type Context = Pick<StorefrontRenderContext, "store">;

/** Words by language: English is required (the fallback), any other BCP-47 language is optional. */
export type Words<T = string> = { en: T } & { [language: string]: T | undefined };

/**
 * An `AppText` in the page's language, as text for your markup: the exact tag
 * ("pt-BR"), then its language ("pt"), then English. Anything else you keep by
 * language (a list, an image) is picked the same way.
 */
export function t(context: Context, text: AppText): string;
export function t<T = string>(context: Context, words: Words<T>): T;
export function t<T>(context: Context, words: Words<T> | AppText): T | string {
  if (typeof words === "string" || isAppText(words)) return read(context, words);
  const language = context.store.language;
  return words[language] || words[baseLanguage(language)] || words.en;
}

/** The store's country in the page locale ("BD" of "bn-BD"), if it names one. */
function region(context: Context): string | null {
  return /-([A-Z]{2})(?:-|$)/.exec(context.store.locale)?.[1] ?? null;
}

/** A number as the store writes it on this page (`{ maximumFractionDigits: 1 }`, `{ style: "percent" }`, …). */
export function formatNumber(context: Context, value: number, options?: Intl.NumberFormatOptions): string {
  return formatLocaleNumber(value, numberLocale(context.store.language, region(context)), options);
}

/**
 * An amount (integer minor units of its currency: a `StorefrontMoney` or a
 * `PluginMoney`) in the store's buyer format, the format of every
 * `StorefrontMoney.formatted`.
 */
export function formatMoney(context: Context, money: { amountMinor: number; currency: string }): string {
  return moneyIn(money, { language: context.store.language, region: region(context) });
}

/**
 * How many decimal places a currency's minor units have (ISO 4217, as the
 * platform's own money: BDT and USD 2, JPY 0): what turns an amount a
 * merchant typed in major units into a `StorefrontMoney.amountMinor`.
 */
export function currencyDecimalPlaces(currency: string): number {
  return currencyExponent(currency);
}

/**
 * A count with its words, by the page language's plural rules; `#` is the
 * count as the store writes it.
 *
 *   plural(context, count, { en: { one: "# review", other: "# reviews" }, bn: { other: "#টি রিভিউ" } })
 */
export function plural(context: Context, count: number, words: Words<Partial<Record<Intl.LDMLPluralRule, string>> & { other: string }>): string {
  const forms = t(context, words);
  const locale = numberLocale(context.store.language, region(context));
  const form = forms[pluralCategory(count, locale)] ?? forms.other;
  return form.replaceAll("#", formatLocaleNumber(count, locale));
}

/** An instant in the store's time zone and the page's language (`{ dateStyle: "medium" }`, …). */
export function formatDate(context: Context, value: Date | number, options?: Intl.DateTimeFormatOptions): string {
  return formatDateTime(value, dateLocale(context.store.language, region(context)), { ...options, timeZone: context.store.timeZone });
}

/** The instant (epoch ms) a merchant's wall-clock time names in the store's time zone ("2026-12-31", 18, 0); null when it is not a real time. */
export function storeTime(context: { store: Pick<Context["store"], "timeZone"> }, date: string, hours = 0, minutes = 0): number | null {
  try {
    const seconds = commerceWallTimeToEpoch(context.store.timeZone, date, hours, minutes);
    return seconds === null ? null : seconds * 1000;
  } catch {
    return null; // not a time zone
  }
}
