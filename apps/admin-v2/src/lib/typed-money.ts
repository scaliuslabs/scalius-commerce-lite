import { getDecimalPlaces } from "@scalius/shared/currency";
import { cashForDueMinor } from "@scalius/shared/currency-policy";
import { fromMinor, toMinor } from "@scalius/shared/money";
import { draftAmount } from "./money-input";

/**
 * An amount a person typed (decimal major units) as the API takes it:
 * integer minor units at the exponent of the currency the amount is in
 * (0 for JPY, 2 for BDT, 3 for KWD). The currency is required: an amount on
 * an existing order is in that order's currency, which may be a market's,
 * never silently the store's.
 */
export function typedMinor(amount: number, currencyCode: string): number {
  return toMinor(amount, getDecimalPlaces(currencyCode));
}

/** The cash to ask for a due amount: the next step cash can pay (whole taka). */
export function cashForDue(due: number, currencyCode: string): number {
  return fromMinor(cashForDueMinor(typedMinor(due, currencyCode), currencyCode), getDecimalPlaces(currencyCode));
}

/** A stored amount (minor units) as a money field's text, and that text as the amount the API takes; none is empty. */
export const minorText = (minor: number | null, currencyCode: string): string =>
  minor === null ? "" : String(fromMinor(minor, getDecimalPlaces(currencyCode)));
export function textMinor(text: string, currencyCode: string): number | null {
  const amount = draftAmount(text);
  return amount === null ? null : typedMinor(amount, currencyCode);
}
