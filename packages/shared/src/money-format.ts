// Money amounts through the formatting layer (./locale-format): a currency's
// symbol, the locale its amounts are written in, where that locale puts the
// symbol, and the digits of an amount. The money formats are ./currency (buyers,
// emails) and the dashboard's `useCurrency().fmt`. Pure, browser-safe.
import { baseLanguage, formatNumber, numberFormatter, numberLocale } from "./locale-format";

/** A currency's narrow symbol (`$`, `€`, `৳`), else its code. */
export function currencySymbol(code: string): string {
  try {
    const symbol = numberFormatter("en", { style: "currency", currency: code, currencyDisplay: "narrowSymbol" })
      .formatToParts(0)
      .find((part) => part.type === "currency")?.value;
    return symbol || code;
  } catch {
    return code;
  }
}

/** A currency in a list of them: "BDT ৳", and once only where its code is all the sign it has ("KWD"). */
export function currencyCodeAndSign(code: string): string {
  const sign = currencySymbol(code);
  return sign === code ? code : `${code} ${sign}`;
}

/** What stands before an amount: a sign touches it (৳100, €3.99), letters keep a space (KWD 1.248, kr 100). */
export function moneyPrefix(symbol: string): string {
  return /\p{L}$/u.test(symbol) ? `${symbol} ` : symbol;
}

/** Currencies grouped in lakhs and crores (12,34,567): Bangladesh's and India's. */
const LAKH_CURRENCIES = new Set(["BDT", "INR"]);

/**
 * The locale a money amount is written in: the reader's language in their
 * country (`region`, when it is at hand), as every other number of the page is
 * (`numberLocale`). English alone groups lakhs by the currency, as Shopify's
 * per-currency formats do: ৳12,34,567 but $1,234,567, in Dhaka and New York.
 */
export function moneyLocale(currencyCode: string, language = "en", region?: string | null): string {
  const lang = baseLanguage(language);
  if (lang === "bn") return numberLocale("bn");
  const locale = numberLocale(lang, region);
  if (lang !== "en") return locale;
  if (LAKH_CURRENCIES.has(currencyCode.trim().toUpperCase())) return "en-IN";
  return locale === "en-IN" ? "en" : locale;
}

/**
 * An amount's text with its symbol where `locale` puts it: "€18.99" in English,
 * "18,99 €" in German, "€ 18,99" in Dutch. Bangla writes the sign first, as
 * shops in Bangladesh do (CLDR puts it last).
 */
export function placeMoneySymbol(text: string, symbol: string, locale: string, negative = false): string {
  const minus = negative ? "-" : "";
  const parts = locale.startsWith("bn") ? [] : numberFormatter(locale, { style: "currency", currency: "EUR", maximumFractionDigits: 0 }).formatToParts(1);
  const at = parts.findIndex((part) => part.type === "integer");
  const side = (some: Intl.NumberFormatPart[]) => some.map((part) => part.type === "currency" ? "¤" : part.value).join("");
  const [before, after] = at === -1 ? ["¤", ""] : [side(parts.slice(0, at)), side(parts.slice(at + 1))];
  return before.includes("¤")
    ? `${minus}${before.replace("¤", before.endsWith("¤") ? moneyPrefix(symbol) : symbol)}${text}${after}`
    : `${before}${minus}${text}${after.replace("¤", symbol)}`;
}

/**
 * An amount in major units, already at its currency's precision, in the one
 * buyer-facing money format (./currency's `formatMoney`, which rounds first).
 */
export function moneyText(amount: number, code: string, digits: number, options: { symbol?: string; language?: string; region?: string | null } = {}): string {
  const locale = moneyLocale(code, options.language, options.region);
  return placeMoneySymbol(formatAmount(Math.abs(amount), locale, digits, true), options.symbol ?? currencySymbol(code), locale, amount < 0);
}

/** Digits of a money amount: `digits` decimals (none for a whole amount when `trimWhole`). */
export function formatAmount(amount: number, locale: string, digits: number, trimWhole = false): string {
  const shown = trimWhole && Number.isInteger(Math.round(amount * 10 ** digits) / 10 ** digits) ? 0 : digits;
  return formatNumber(amount, locale, { minimumFractionDigits: shown, maximumFractionDigits: shown });
}
