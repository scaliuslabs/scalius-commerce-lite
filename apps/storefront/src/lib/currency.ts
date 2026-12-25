// src/lib/currency.ts
// Currency utilities from @scalius/shared, with money written in the page's
// digits: a Bangla page shows ৳১,৭৫০, an English one ৳1,750. Storefront code
// formats money through these, never the shared formatters directly.
import { formatMoney as formatMoneyIn } from "@scalius/shared/currency";
import { getDecimalPlaces } from "@scalius/shared/currency";
import { fromMinor } from "@scalius/shared/money";
import { pageLanguage } from "./store-time-zone";

export {
  getCurrencyCode,
  getDecimalPlaces,
  getPriceIncrementMinor,
  DEFAULT_CURRENCY,
} from "@scalius/shared/currency";

type MoneyOptions = NonNullable<Parameters<typeof formatMoneyIn>[1]>;

/** The buyer-facing money format (`@scalius/shared/currency`), in the page's digits. */
export function formatMoney(amount: number | string, opts?: MoneyOptions): string {
  return formatMoneyIn(amount, { ...opts, language: opts?.language ?? pageLanguage() });
}

/** Wire money (`{ amountMinor, currency }`, integer minor units) in the buyer format of its own currency. */
export function formatMinorMoney(money: { amountMinor: number; currency: string }, opts?: Omit<MoneyOptions, "code">): string {
  return formatMoney(fromMinor(money.amountMinor, getDecimalPlaces(money.currency)), { ...opts, code: money.currency });
}

/** Formats the page's amounts with its own symbol, and an amount that came in another currency (a delivery rate's, a quote's) in that one. */
export function pageMoney(page: { code: string; symbol?: string }): (amount: number, code?: string) => string {
  return (amount, code) => formatMoney(amount, code && code !== page.code ? { code } : page);
}
