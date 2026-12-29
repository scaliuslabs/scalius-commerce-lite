import type { CheckoutTaxQuote } from "./tax-quote-contract";

/** A test's quote with what the API says is due for its amounts: everything now, unless the test says otherwise. */
export function withDue(quote: Omit<CheckoutTaxQuote, "due" | "noPaymentMethod"> & Partial<CheckoutTaxQuote>): CheckoutTaxQuote {
  const nowMinor = quote.amountDueMinor ?? quote.totalMinor;
  return {
    ...quote,
    due: quote.due ?? { type: nowMinor === quote.totalMinor ? "full" : "balance", nowMinor, now: nowMinor / 10 ** quote.decimalPlaces, onDeliveryMinor: 0, onDelivery: 0, laterMinor: 0, later: 0 },
    noPaymentMethod: quote.noPaymentMethod ?? null,
  };
}

/** A deposit of `now` (decimal units) an app asks for, the rest owed on the order. */
export function depositDue(quote: CheckoutTaxQuote, now: number): CheckoutTaxQuote {
  const nowMinor = Math.round(now * 10 ** quote.decimalPlaces);
  const laterMinor = quote.totalMinor - nowMinor;
  return { ...quote, due: { type: "deposit", nowMinor, now, onDeliveryMinor: 0, onDelivery: 0, laterMinor, later: laterMinor / 10 ** quote.decimalPlaces } };
}

/** An advance of `now` (decimal units) on a quote, the rest in cash on delivery. */
export function advanceDue(quote: CheckoutTaxQuote, now: number): CheckoutTaxQuote {
  const nowMinor = Math.round(now * 10 ** quote.decimalPlaces);
  const onDeliveryMinor = quote.totalMinor - nowMinor;
  return { ...quote, due: { type: "deposit", nowMinor, now, onDeliveryMinor, onDelivery: onDeliveryMinor / 10 ** quote.decimalPlaces, laterMinor: 0, later: 0 } };
}
