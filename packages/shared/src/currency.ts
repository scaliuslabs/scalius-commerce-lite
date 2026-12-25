// packages/shared/src/currency.ts
// Pure currency type and formatting utilities.
// getCurrencyConfig lives in @scalius/core (settings service) because it requires DB access.
// Uses currency.js for precision arithmetic; per-currency facts come from ./currency-policy.

import Currency from "currency.js";
import {
  currencyExponent,
  defaultPriceIncrementMinor,
  resolvePriceIncrementMinor,
  SUPPORTED_CURRENCY_CODES,
  type SupportedCurrencyCode,
} from "./currency-policy";
import { currencySymbol, formatAmount, moneyLocale, placeMoneySymbol } from "./money-format";
import { baseLanguage } from "./locale-format";
import { DEFAULT_STORE_CURRENCY, DEFAULT_STORE_CURRENCY_SYMBOL } from "./store-defaults";

// Declare window for environments without DOM types (e.g. Cloudflare Workers).
// Uses a plain object type so it compiles without the DOM lib.
// The typeof check at runtime ensures this is only accessed in browsers.
declare const window: {
  __CURRENCY_SYMBOL__?: string;
  __CURRENCY_CODE__?: string;
  __CURRENCY_DECIMAL_PLACES__?: number;
  __CURRENCY_PRICE_INCREMENT__?: number;
} | undefined;

export interface CurrencyConfig {
  code: string;
  symbol: string;
  decimalPlaces: number;
}

export const DEFAULT_CURRENCY: CurrencyConfig = {
  code: DEFAULT_STORE_CURRENCY,
  symbol: DEFAULT_STORE_CURRENCY_SYMBOL,
  decimalPlaces: 2,
};

/**
 * Currency codes exposed by the dashboard currency picker: the single runtime
 * allowlist for settings writes and buyer-facing reads. The list and every
 * per-currency fact live in ./currency-policy.
 */
export { SUPPORTED_CURRENCY_CODES, type SupportedCurrencyCode } from "./currency-policy";

const SUPPORTED_CURRENCY_CODE_SET = new Set<string>(SUPPORTED_CURRENCY_CODES);

export function normalizeSupportedCurrencyCode(
  value: unknown,
): SupportedCurrencyCode | null {
  if (typeof value !== "string") return null;
  const normalized = value.trim().toUpperCase();
  return SUPPORTED_CURRENCY_CODE_SET.has(normalized)
    ? normalized as SupportedCurrencyCode
    : null;
}

/**
 * The ISO 4217 exponent of a currency (./currency-policy). An unknown code
 * has two; the excluded four-decimal units (CLF, UYW) have four, which
 * `toMinor` refuses.
 */
export function getDecimalPlaces(currencyCode: string): number {
  return currencyExponent(currencyCode);
}

// ---------------------------------------------------------------------------
// Client-side formatting utilities
// ---------------------------------------------------------------------------
// These read from window globals that are injected by the storefront's
// Layout.astro (window.__CURRENCY_SYMBOL__ / window.__CURRENCY_CODE__).
// They are safe to import on the server — the window checks simply fall
// through to the default values.

/** Get the currency symbol from the global window variable (set by Layout.astro) */
export function getCurrencySymbol(): string {
  if (typeof window !== "undefined" && window.__CURRENCY_SYMBOL__) {
    return window.__CURRENCY_SYMBOL__;
  }
  return DEFAULT_CURRENCY.symbol;
}

/** Get the currency code from the global window variable */
export function getCurrencyCode(): string {
  if (typeof window !== "undefined" && window.__CURRENCY_CODE__) {
    return window.__CURRENCY_CODE__;
  }
  return DEFAULT_CURRENCY.code;
}

/**
 * The page store's price increment for `code` (set by Layout.astro from the
 * layout currency): percentage prices round to it exactly as checkout
 * charges. Another currency, or a page without the global (server render),
 * gets that currency's default; server renders pass the layout value
 * explicitly.
 */
export function getPriceIncrementMinor(code: string = getCurrencyCode()): number {
  const normalized = code.trim().toUpperCase();
  if (normalized !== getCurrencyCode().trim().toUpperCase()) return defaultPriceIncrementMinor(normalized);
  const pageIncrement = typeof window !== "undefined" ? window.__CURRENCY_PRICE_INCREMENT__ : undefined;
  return resolvePriceIncrementMinor(normalized, pageIncrement);
}

/**
 * A price with the page's symbol and every decimal place: "৳1,250.00",
 * "-৳5.00". currency.js rounds it; Intl writes it.
 */
export function formatPrice(
  price: number | string,
  opts?: { symbol?: string; code?: string; precision?: number; language?: string },
): string {
  const symbol = opts?.symbol ?? getCurrencySymbol();
  const code = opts?.code ?? getCurrencyCode();
  const precision = opts?.precision ?? getDecimalPlaces(code);
  const value = Currency(price, { precision }).value;
  const locale = opts?.language && baseLanguage(opts.language) !== "en" ? moneyLocale(code, opts.language) : "en";
  return placeMoneySymbol(formatAmount(Math.abs(value), locale, precision), symbol, locale, value < 0);
}

/**
 * The one buyer-facing money format, in the reader's language and country
 * (`moneyLocale`): "৳2,30,690" in English, "18,99 €" in German, no decimals for
 * whole amounts and the currency's full precision otherwise (৳1,822.50).
 * Negative amounts read "-৳150".
 */
export function formatMoney(
  amount: number | string,
  /** `language` and `region`: the reader's ("bn" writes Bangla digits); English by default. */
  opts?: { symbol?: string; code?: string; language?: string; region?: string | null },
): string {
  const code = (opts?.code ?? getCurrencyCode()).toUpperCase();
  const value = Currency(amount, { precision: getDecimalPlaces(code) });
  const locale = moneyLocale(code, opts?.language, opts?.region);
  const grouped = formatAmount(Math.abs(value.value), locale, getDecimalPlaces(code), true);
  return placeMoneySymbol(grouped, opts?.symbol ?? currencySymbolFor(code), locale, value.value < 0);
}

/** The page's symbol for its own currency, else the narrow symbol Intl knows. */
function currencySymbolFor(code: string): string {
  if (code === getCurrencyCode() && typeof window !== "undefined" && window.__CURRENCY_SYMBOL__) {
    return window.__CURRENCY_SYMBOL__;
  }
  if (code === DEFAULT_CURRENCY.code) return DEFAULT_CURRENCY.symbol;
  return currencySymbol(code);
}
