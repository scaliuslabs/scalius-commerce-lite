/**
 * The presentment currency of a checkout (docs/MARKETS-DESIGN.md D2, D3,
 * "Step 6 implemented"): the market's currency the buyer sees and pays, the
 * shop currency the books are kept in, and the one locked rate between them.
 *
 * Shopify's rule, copied: every amount the store keeps in the shop currency
 * (a delivery fee, a free-delivery or minimum-order threshold, a fixed
 * discount, a bundle price, a buyer-input surcharge) is converted at the
 * locked rate and rounded to the market's price increment, unless a fixed
 * amount exists in the market currency (a price list price). Same-currency
 * checkouts convert nothing: every function here returns its input.
 *
 * Rates are exact decimal strings (`money-chain`): a market's rate is market
 * currency units per shop currency unit; an order's `fx_rate` is the inverse
 * (shop units per presentment unit), so the order's shop amounts are exact
 * integer conversions at the stored rate. Pure and browser-safe.
 */
import { assertMinorAmount } from "./money";
import { currencyExponent, defaultPriceIncrementMinor, type PricingCurrency } from "./currency-policy";
import {
  isFxRate,
  SAME_CURRENCY_FX_RATE,
  SAME_CURRENCY_FX_SOURCE,
  type OrderFxSnapshot,
} from "./money-chain";

/** Default window for an unpaid foreign-currency order to start a buyer payment session. */
export const DEFAULT_FX_LOCK_MINUTES = 30;
export const MIN_FX_LOCK_MINUTES = 5;
export const MAX_FX_LOCK_MINUTES = 1_440;

/** The source of a market's manual rate (`MANUAL_FX_RATE_SOURCE_ID` in market-pricing). */
export const MANUAL_FX_SOURCE = "manual";

/** How one checkout converts the store's amounts into the currency the buyer pays. */
export interface PresentmentMoney {
  /** What the buyer sees and pays (the order's currency). */
  currencyCode: string;
  decimalPlaces: number;
  /** The market's price increment: every converted amount is a multiple of it. */
  incrementMinor: number;
  /** The books' currency: the backup market's. */
  shopCurrencyCode: string;
  shopDecimalPlaces: number;
  /** Presentment units per shop unit; "1" for the shop currency. */
  rate: string;
  /** `same_currency`, `manual` or a rate provider's id. */
  fxSource: string;
  /** When the rate was set (epoch seconds), or null. */
  fxAsOf: number | null;
  /** Minutes after placement to start a new buyer payment session while wholly unpaid. */
  lockMinutes: number;
}

/** A checkout in the shop currency: nothing converts. */
export function shopPresentment(shop: PricingCurrency): PresentmentMoney {
  return {
    currencyCode: shop.code,
    decimalPlaces: shop.decimalPlaces,
    incrementMinor: shop.priceIncrementMinor,
    shopCurrencyCode: shop.code,
    shopDecimalPlaces: shop.decimalPlaces,
    rate: SAME_CURRENCY_FX_RATE,
    fxSource: SAME_CURRENCY_FX_SOURCE,
    fxAsOf: null,
    lockMinutes: DEFAULT_FX_LOCK_MINUTES,
  };
}

/** A market currency's price increment (MARKETS-DESIGN D1): whole taka for BDT, else the minor unit. */
export function marketCurrencyIncrementMinor(code: string): number {
  return defaultPriceIncrementMinor(code);
}

/** A checkout in a market currency at a market rate. */
export function marketPresentment(input: {
  shop: PricingCurrency;
  currencyCode: string;
  rate: string;
  fxSource?: string;
  fxAsOf?: number | null;
  lockMinutes?: number | null;
}): PresentmentMoney {
  const code = input.currencyCode.trim().toUpperCase();
  if (code === input.shop.code) return { ...shopPresentment(input.shop), lockMinutes: lockMinutesOf(input.lockMinutes) };
  if (!isFxRate(input.rate)) throw new RangeError(`Invalid exchange rate: ${JSON.stringify(input.rate)}.`);
  return {
    currencyCode: code,
    decimalPlaces: currencyExponent(code),
    incrementMinor: marketCurrencyIncrementMinor(code),
    shopCurrencyCode: input.shop.code,
    shopDecimalPlaces: input.shop.decimalPlaces,
    rate: input.rate,
    fxSource: input.fxSource ?? MANUAL_FX_SOURCE,
    fxAsOf: input.fxAsOf ?? null,
    lockMinutes: lockMinutesOf(input.lockMinutes),
  };
}

function lockMinutesOf(value: number | null | undefined): number {
  return Number.isSafeInteger(value) && value! >= MIN_FX_LOCK_MINUTES && value! <= MAX_FX_LOCK_MINUTES
    ? value!
    : DEFAULT_FX_LOCK_MINUTES;
}

/** True when the buyer pays in another currency than the shop's. */
export function isForeignPresentment(money: Pick<PresentmentMoney, "currencyCode" | "shopCurrencyCode">): boolean {
  return money.currencyCode !== money.shopCurrencyCode;
}

/** The pricing currency (code, places, increment) every checkout rule rounds in. */
export function presentmentPricingCurrency(money: PresentmentMoney): PricingCurrency {
  return { code: money.currencyCode, decimalPlaces: money.decimalPlaces, priceIncrementMinor: money.incrementMinor };
}

/**
 * The order's rate (shop units per presentment unit): the inverse of the
 * market rate, half-up at 12 fraction digits; "1" for the shop currency.
 */
export function orderFxRate(money: Pick<PresentmentMoney, "rate" | "currencyCode" | "shopCurrencyCode">): string {
  if (!isForeignPresentment(money)) return SAME_CURRENCY_FX_RATE;
  return invertFxRate(money.rate);
}

/** 1 / rate as a decimal string with at most 12 fraction digits, half up (never zero). */
export function invertFxRate(rate: string): string {
  return crossFxRate(SAME_CURRENCY_FX_RATE, rate);
}

/** A rate as people read it: six significant digits ("142.857", "0.00704225"). The exact one is what converts. */
export function shortFxRate(rate: string): string {
  const places = Math.min(12, Math.max(0, 5 - Math.floor(Math.log10(Number(rate)))));
  const short = Number(rate).toFixed(places).replace(/(\.\d*?)0+$/, "$1").replace(/\.$/, "");
  return isFxRate(short) ? short : rate;
}

/** What one unit at `from` is at `to`, both rates of one shop unit: `to` / `from`, at most 12 fraction digits, half up (never zero). */
export function crossFxRate(to: string, from: string): string {
  const parts = [to, from].map((rate) => {
    if (!isFxRate(rate)) throw new RangeError(`Invalid exchange rate: ${JSON.stringify(rate)}.`);
    const [whole, fraction = ""] = rate.split(".");
    return { digits: BigInt(`${whole}${fraction}`), scale: 10n ** BigInt(fraction.length) };
  });
  const top = parts[0]!.digits * parts[1]!.scale;
  const bottom = parts[1]!.digits * parts[0]!.scale;
  const scaled = (top * 10n ** 12n * 2n + bottom) / (bottom * 2n);
  const digits = (scaled === 0n ? 1n : scaled).toString().padStart(13, "0");
  const integer = digits.slice(0, -12).replace(/^0+(?=\d)/, "");
  const decimals = digits.slice(-12).replace(/0+$/, "");
  return decimals ? `${integer}.${decimals}` : integer;
}

/**
 * The order's fx snapshot (MARKETS-DESIGN D3): the shop currency, its rate,
 * where the rate came from, when it was set, and the deadline to start a new
 * buyer payment session while wholly unpaid (`placedAt` + the market's lock).
 * The placed order keeps its amounts and rate permanently. A same-currency order is
 * `sameCurrencyFx`: rate "1", no quote, no lock.
 */
export function presentmentFx(money: PresentmentMoney, placedAt: Date = new Date()): OrderFxSnapshot {
  if (!isForeignPresentment(money)) {
    return {
      shopCurrency: money.shopCurrencyCode,
      fxRate: SAME_CURRENCY_FX_RATE,
      fxSource: SAME_CURRENCY_FX_SOURCE,
      fxAsOf: null,
      fxLockedUntil: null,
    };
  }
  return {
    shopCurrency: money.shopCurrencyCode,
    fxRate: orderFxRate(money),
    fxSource: money.fxSource,
    fxAsOf: money.fxAsOf === null ? placedAt : new Date(money.fxAsOf * 1_000),
    fxLockedUntil: new Date(placedAt.getTime() + money.lockMinutes * 60_000),
  };
}

// ---------------------------------------------------------------------------
// Between two currencies of the store (gift cards, Shopify's rule)
// ---------------------------------------------------------------------------

/** A currency of the store with its rate against the shop currency (units per shop unit). */
export interface StoreCurrencyRate {
  code: string;
  decimalPlaces: number;
  /** Units of this currency per shop unit; "1" for the shop currency. */
  rate: string;
}

function fractionOf(rate: string): { numerator: bigint; scale: bigint } {
  if (!isFxRate(rate)) throw new RangeError(`Invalid exchange rate: ${JSON.stringify(rate)}.`);
  const [whole, fraction = ""] = rate.split(".");
  return { numerator: BigInt(`${whole}${fraction}`), scale: 10n ** BigInt(fraction.length) };
}

/**
 * `amountMinor` of `from` in `to` through the shop currency, exact, rounded
 * down (`down`, what a balance can pay) or up (`up`, what a payment debits).
 * The same currency returns the amount.
 */
export function convertStoreCurrencyMinor(
  amountMinor: number,
  from: StoreCurrencyRate,
  to: StoreCurrencyRate,
  mode: "down" | "up",
): number {
  assertMinorAmount(amountMinor);
  if (amountMinor < 0) throw new RangeError("Amounts are non-negative safe integers.");
  if (from.code === to.code) return amountMinor;
  // amount / 10^fromDp / fromRate × toRate × 10^toDp
  const a = fractionOf(from.rate);
  const b = fractionOf(to.rate);
  const shift = to.decimalPlaces - from.decimalPlaces;
  const top = BigInt(amountMinor) * b.numerator * a.scale * (shift > 0 ? 10n ** BigInt(shift) : 1n);
  const bottom = a.numerator * b.scale * (shift < 0 ? 10n ** BigInt(-shift) : 1n);
  const value = Number(mode === "down" ? top / bottom : (top + bottom - 1n) / bottom);
  assertMinorAmount(value);
  return value;
}

/** App quotes expire after a day; merchant-entered manual rates have no automatic expiry. */
export const MAX_APP_FX_RATE_AGE_SECONDS = 24 * 60 * 60;

/** Staff are told of an app's quote this old, with half its time left. */
export const OLD_APP_FX_RATE_AGE_SECONDS = MAX_APP_FX_RATE_AGE_SECONDS / 2;

/** Freshness gates new checkouts only. Placed orders keep their stored rate. */
export function isMarketFxRateFresh(
  money: Pick<PresentmentMoney, "fxSource" | "fxAsOf">,
  atSeconds = Math.floor(Date.now() / 1_000),
): boolean {
  if (money.fxSource === MANUAL_FX_SOURCE || money.fxSource === SAME_CURRENCY_FX_SOURCE) return true;
  return money.fxAsOf !== null && Number.isSafeInteger(money.fxAsOf)
    && money.fxAsOf <= atSeconds && atSeconds - money.fxAsOf <= MAX_APP_FX_RATE_AGE_SECONDS;
}

/** The deadline for a new wholly-unpaid foreign-currency session; undefined means unrestricted. */
export function orderPaymentRateDeadline(order: {
  currencyCode: string;
  shopCurrency: string;
  paidAmountMinor: number;
  fxLockedUntil: Date | null;
}): Date | null | undefined {
  return order.currencyCode === order.shopCurrency || order.paidAmountMinor > 0 ? undefined : order.fxLockedUntil;
}

/** Expiry refuses a new session, never changes an order or invalidates an existing payment. */
export function isOrderPaymentRateExpired(order: Parameters<typeof orderPaymentRateDeadline>[0], now = new Date()): boolean {
  const deadline = orderPaymentRateDeadline(order);
  return deadline !== undefined && (deadline === null || !Number.isFinite(deadline.getTime()) || deadline.getTime() <= now.getTime());
}
