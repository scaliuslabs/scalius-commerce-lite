// src/lib/currency.ts
// Currency utilities from @scalius/shared, with money written in the page's
// language and country: ৳১,৭৫০ in Bangla, ৳1,750 in English, 18,99 € in German. Storefront code
// formats money through these, never the shared formatters directly.
import { formatMoney as formatMoneyIn } from "@scalius/shared/currency";
import { DEFAULT_CURRENCY, getDecimalPlaces, type CurrencyConfig } from "@scalius/shared/currency";
import { fromMinor } from "@scalius/shared/money";
import { pageLanguage, storeRegion } from "./store-time-zone";

export {
  getCurrencyCode,
  getDecimalPlaces,
  getPriceIncrementMinor,
} from "@scalius/shared/currency";

type MoneyOptions = Omit<NonNullable<Parameters<typeof formatMoneyIn>[1]>, "language" | "region">;

/** The buyer-facing money format (`@scalius/shared/currency`), in the page's language and country. */
export function formatMoney(amount: number | string, opts?: MoneyOptions): string {
  return formatMoneyIn(amount, { ...opts, language: pageLanguage(), region: storeRegion() });
}

/** Wire money (`{ amountMinor, currency }`, integer minor units) in the buyer format of its own currency. */
export function formatMinorMoney(money: { amountMinor: number; currency: string }, opts?: Omit<MoneyOptions, "code">): string {
  return formatMoney(fromMinor(money.amountMinor, getDecimalPlaces(money.currency)), { ...opts, code: money.currency });
}

/** Formats the page's amounts with its own symbol, and an amount that came in another currency (a delivery rate's, a quote's) in that one. */
export function pageMoney(page: { code: string; symbol?: string }): (amount: number, code?: string) => string {
  return (amount, code) => formatMoney(amount, code && code !== page.code ? { code } : page);
}

/**
 * The page's currency, as the layout read names it: the market's own, else the store's. The launch market's
 * (`DEFAULT_CURRENCY`) only for a page drawn without a layout (its API answered nothing): no component guesses one.
 */
export function layoutCurrency<T extends CurrencyConfig = CurrencyConfig>(layout: { currency?: T } | null | undefined): T | CurrencyConfig {
  return layout?.currency ?? DEFAULT_CURRENCY;
}
