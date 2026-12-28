import { useCallback } from "react";
import { useSuspenseQuery } from "@tanstack/react-query";
import { currencySettingsQueryOptions } from "~/lib/api-query-options/currency";
import { getDecimalPlaces } from "@scalius/shared/currency";
import { resolvePriceIncrementMinor } from "@scalius/shared/currency-policy";
import { moneyPrefix } from "@scalius/shared/money-format";
import { discountedPriceMinor, fromMinor, percentToBps, toMinor } from "@scalius/shared/money";
import { formatNumber, useLocale } from "~/i18n";

/**
 * Store currency, its price increment, and a money formatter for the dashboard
 * language. There is no currency to fall back to: until the store's is read the
 * component waits, and when the read fails the page says so and offers a retry.
 * Another currency's decimals would show 500 yen as 5, and a form would save it.
 */
export function useCurrency() {
  const { data: settings } = useSuspenseQuery(currencySettingsQueryOptions());
  const locale = useLocale();

  const symbol = settings.currencySymbol;
  const code: string = settings.currencyCode;
  // The backup market's price increment (Settings → Markets): whole units or minor units.
  const priceIncrementMinor = resolvePriceIncrementMinor(code, settings.priceIncrementMinor);

  const fmt = useCallback(
    (price: number | string) => {
      const value = Number(price);
      const amount = Number.isFinite(value) ? value : 0;
      const digits = getDecimalPlaces(code);
      const formatted = formatNumber(Math.abs(amount), {
        minimumFractionDigits: digits,
        maximumFractionDigits: digits,
      });
      return `${amount < 0 ? "-" : ""}${moneyPrefix(symbol)}${formatted}`;
    },
    // `locale` changes the output of formatNumber.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [symbol, code, locale],
  );

  /** An amount in minor units of the store currency, as the API answers it. */
  const fmtMinor = useCallback((minor: number) => fmt(fromMinor(minor, getDecimalPlaces(code))), [fmt, code]);

  /** What customers pay after a catalog discount, or null when nothing is off. */
  const salePrice = useCallback(
    (price: number, discount: { discountType?: string | null; discountPercentage?: number | null; discountAmount?: number | null }) => {
      const digits = getDecimalPlaces(code);
      try {
        const priceMinor = toMinor(price, digits);
        const sale = discountedPriceMinor(
          priceMinor,
          discount.discountType ?? "percentage",
          percentToBps(discount.discountPercentage ?? 0),
          toMinor(discount.discountAmount ?? 0, digits),
          priceIncrementMinor,
        );
        return sale < priceMinor ? fromMinor(sale, digits) : null;
      } catch {
        // A draft number outside the money range (being typed) has no sale price yet.
        return null;
      }
    },
    [code, priceIncrementMinor],
  );

  return { symbol, code, priceIncrementMinor, fmt, fmtMinor, formatPrice: fmt, salePrice };
}
