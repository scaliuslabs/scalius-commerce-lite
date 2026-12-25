import { getDecimalPlaces } from "@scalius/shared/currency";
import { currencySymbol, formatAmount, moneyLocale, placeMoneySymbol } from "@scalius/shared/money-format";
import { getLocale } from "~/i18n";

/** An amount of any currency in the dashboard language: its symbol, then its digits. */
export function money(code: string, minor: number): string {
  const places = getDecimalPlaces(code);
  const locale = moneyLocale(code, getLocale());
  return placeMoneySymbol(formatAmount(Math.abs(minor) / 10 ** places, locale, places), currencySymbol(code), locale, minor < 0);
}
