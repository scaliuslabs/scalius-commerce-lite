// Money in an app's blocks (table cells, chart values and axes, a money
// field, a field's limits in its messages): one way to read and write an
// amount of integer minor units. Written with its currency's symbol (the
// store's own for the store currency), grouped as that currency's country
// groups it in the dashboard's language (`moneyLocale`: lakhs for taka,
// thousands for yen), with the currency's decimals, and none for a whole
// amount in a currency the store or the currency itself takes in whole units
// (৳1,000 in a whole-taka store, ¥200,000). Read back exactly: an amount
// with more decimals than its currency has is refused, never rounded.
import { useCallback } from "react";
import { getDecimalPlaces } from "@scalius/shared/currency";
import { defaultPriceIncrementMinor, isWholeUnitIncrement, resolvePriceIncrementMinor } from "@scalius/shared/currency-policy";
import { MAX_MINOR_AMOUNT } from "@scalius/shared/money";
import { currencySymbol, formatAmount, moneyLocale } from "@scalius/shared/money-format";
import { useCurrency } from "~/hooks/use-currency";
import { useLocale } from "~/i18n";

/**
 * The minor units an amount typed in a currency of `digits` decimals is,
 * exactly; NaN when it has more decimals than that or is outside the money
 * range (25.505 dollars is not an amount of dollars, and is never 25.51).
 */
export function minorFromAmount(amount: number, digits: number): number {
  if (!Number.isFinite(amount)) return Number.NaN;
  const scaled = amount * 10 ** digits;
  const minor = Math.round(scaled);
  // Binary fractions: 0.1 + 0.2 typed as 0.3 scales to 29.999999999999996.
  if (Math.abs(scaled - minor) > 1e-6 * Math.max(1, Math.abs(scaled))) return Number.NaN;
  return Math.abs(minor) <= MAX_MINOR_AMOUNT ? minor : Number.NaN;
}

/** The amount `minor` units are, for a field to show. */
export function amountFromMinor(minor: number, digits: number): number {
  return minor / 10 ** digits;
}

/** Money in app blocks: `format(minor, currency)` and what each currency takes. */
export function useAppMoney() {
  const store = useCurrency();
  const locale = useLocale();
  /** Whether amounts of this currency are whole: the store's increment for its own currency, else the currency's own. */
  const whole = useCallback((currency: string) => {
    const code = currency.trim().toUpperCase();
    // A currency without minor units (yen) is always whole.
    if (getDecimalPlaces(code) === 0) return true;
    const increment = code === store.code ? resolvePriceIncrementMinor(code, store.priceIncrementMinor) : defaultPriceIncrementMinor(code);
    return isWholeUnitIncrement(code, increment);
  }, [store.code, store.priceIncrementMinor]);
  const symbol = useCallback((currency: string) => {
    const code = currency.trim().toUpperCase();
    return code === store.code && store.symbol ? store.symbol : currencySymbol(code);
  }, [store.code, store.symbol]);
  const format = useCallback((minor: number, currency: string) => {
    const code = currency.trim().toUpperCase();
    const digits = getDecimalPlaces(code);
    const amount = amountFromMinor(minor, digits);
    const digitsText = formatAmount(Math.abs(amount), moneyLocale(code, locale), digits, whole(code));
    return `${amount < 0 ? "-" : ""}${symbol(code)}${digitsText}`;
  }, [locale, symbol, whole]);
  return { format, whole, symbol, storeCurrency: store.code };
}
