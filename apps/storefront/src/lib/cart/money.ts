// Money of the cart: its lines, totals, delivery and discounts are in the
// currency the store last priced the cart in (`cartCurrencyCode`), which is
// not always the page's: a delivery country in another market prices the cart
// there. Code that shows the cart's amounts formats them through these, never
// through `@/lib/currency`, whose default is the page's currency.
import { formatMoney as formatPageMoney } from "@/lib/currency";
import type { ShippingMethodDetail } from "@/lib/checkout/shipping-methods";
import { cartCurrencyCode } from "@/store/cart";

export { getDecimalPlaces } from "@/lib/currency";
export { cartCurrencyCode };

/** An amount in the cart's currency, or in `code` when the amount came with one (a quote's, a line's). */
export function formatMoney(amount: number, opts?: { code?: string }): string {
  return formatPageMoney(amount, { code: opts?.code ?? cartCurrencyCode() });
}

/**
 * The chosen delivery option while its fee can be added to the cart's
 * amounts. An option read for a country in another market comes in that
 * market's currency; the cart check it starts moves the lines there next.
 */
export function chosenCartDelivery(): ShippingMethodDetail | undefined {
  const chosen = window.lastShippingEventDetail;
  return chosen?.currencyCode && chosen.currencyCode !== cartCurrencyCode() ? undefined : chosen;
}
