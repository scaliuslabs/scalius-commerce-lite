import { formatNumber } from "@scalius/shared/locale-format";
import { currencySymbol, placeMoneySymbol } from "@scalius/shared/money-format";
import type { SavedOrderMoneySummary } from "@scalius/shared/order-money-presentation";
import { dashboardNumberLocale } from "~/i18n";

export function formatSavedMinorAmount(
  amountMinor: number,
  summary: Pick<SavedOrderMoneySummary, "currencyCode" | "decimalPlaces">,
  /** Whose numbers (`useLocaleFormat`'s `numberLocale`); absent: the dashboard's. */
  locale: string = dashboardNumberLocale(),
): string {
  const amount = formatNumber(Math.abs(amountMinor) / 10 ** summary.decimalPlaces, locale, {
    minimumFractionDigits: summary.decimalPlaces,
    maximumFractionDigits: summary.decimalPlaces,
  });
  return placeMoneySymbol(amount, currencySymbol(summary.currencyCode), locale, amountMinor < 0);
}

export function formatSavedMajorAmount(
  amountMajor: number,
  summary: Pick<SavedOrderMoneySummary, "currencyCode" | "decimalPlaces">,
  locale?: string,
): string {
  const factor = 10 ** summary.decimalPlaces;
  return formatSavedMinorAmount(Math.round(amountMajor * factor), summary, locale);
}
