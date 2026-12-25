import type { CheckoutTaxQuote } from "./tax-quote-contract";

/** A test's quote with what the API says is due for its amounts: everything now, unless the test says otherwise. */
export function withDue(quote: Omit<CheckoutTaxQuote, "due" | "noPaymentMethod"> & Partial<CheckoutTaxQuote>): CheckoutTaxQuote {
  const nowMinor = quote.amountDueMinor ?? quote.totalMinor;
  return {
    ...quote,
    due: quote.due ?? { type: nowMinor === quote.totalMinor ? "full" : "balance", nowMinor, now: nowMinor / 10 ** quote.decimalPlaces, onDeliveryMinor: 0, onDelivery: 0 },
    noPaymentMethod: quote.noPaymentMethod ?? null,
  };
}

/** An advance of `now` (decimal units) on a quote, the rest in cash on delivery. */
export function advanceDue(quote: CheckoutTaxQuote, now: number): CheckoutTaxQuote {
  const nowMinor = Math.round(now * 10 ** quote.decimalPlaces);
  const onDeliveryMinor = quote.totalMinor - nowMinor;
  return { ...quote, due: { type: "deposit", nowMinor, now, onDeliveryMinor, onDelivery: onDeliveryMinor / 10 ** quote.decimalPlaces } };
}
