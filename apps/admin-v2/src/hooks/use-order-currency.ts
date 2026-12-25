import { useCallback } from "react";
import { getDecimalPlaces } from "@scalius/shared/currency";
import { currencySymbol } from "@scalius/shared/money-format";
import { formatNumber, useLocale } from "~/i18n";
import { useCurrency } from "./use-currency";

/**
 * The money formatter for an amount of a given currency (an order in a market's own
 * currency, MARKETS-DESIGN step 6): the store's format for its own
 * currency, else that currency's symbol and places. Only the screens that show
 * another currency (orders, price lists) load it, so other pages keep their
 * first download. The currency is required: an amount the API sends without
 * its currency does not compile here.
 */
export function useOrderCurrency() {
  const { fmt, code } = useCurrency();
  const locale = useLocale();
  const fmtIn = useCallback(
    (price: number | string, currencyCode: string) => {
      const other = currencyCode.trim().toUpperCase();
      if (other === code) return fmt(price);
      const value = Number(price);
      const amount = Number.isFinite(value) ? value : 0;
      const digits = getDecimalPlaces(other);
      const formatted = formatNumber(Math.abs(amount), { minimumFractionDigits: digits, maximumFractionDigits: digits });
      return `${amount < 0 ? "-" : ""}${currencySymbol(other)}${formatted}`;
    },
    // `locale` changes the output of formatNumber.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [fmt, code, locale],
  );
  return { fmtIn, storeCurrencyCode: code };
}

/** `fmt` for the amounts of one order, in the order's own currency. */
export function useOrderMoney(order: { currencyCode: string }) {
  const { fmtIn } = useOrderCurrency();
  return { fmt: (amount: number | string) => fmtIn(amount, order.currencyCode) };
}
