/**
 * The money rows under a quick-checkout quote, as text: the review page
 * (`/checkout/quick`) draws them, and the same page answers them to a landing
 * page's order form (`intent=total`), so neither can leave out a row of the
 * total the other shows.
 */
import { addOnRowsOver, type AddOnTotalRow } from "@scalius/shared/add-on-totals";
import type { CheckoutLanguageData } from "@scalius/shared/checkout-language";
import { formatDiscountLineLabel } from "@scalius/shared/checkout-language-format";
import { fromMinor } from "@scalius/shared/money";
import type { CheckoutTaxQuote } from "./tax-quote-contract";

type QuickCheckoutSummaryRow =
  | { kind: "subtotal" | "delivery" | "discount" | "charge" | "tax" | "total"; label: string; value: string }
  | { kind: "add-on"; label: string; value: string; addOn: AddOnTotalRow };

/** What the order form asks `/checkout/quick` for (`intent=total`) is answered with. */
export interface OrderFormTotals {
  /** The review page would ask nothing the form does not: one press on this total places the order. */
  onePress: boolean;
  /** The quote the rows belong to (`expectedQuoteFingerprint`) and the choices it priced; "" without rows. */
  fingerprint: string;
  choices: string;
  /** Empty while there is no total to show (`note` then says why, when the store can). */
  rows: QuickCheckoutSummaryRow[];
  due: string;
  note: string;
  /** The delivery options of the address, and the one the rows are priced with. */
  rates: Array<{ id: string; name: string; description: string; fee: string }>;
  rateId: string;
}

export function quickCheckoutSummaryRows(
  quote: CheckoutTaxQuote,
  copy: CheckoutLanguageData,
  /** An amount of the quote, written in its currency. */
  money: (amount: number) => string,
): QuickCheckoutSummaryRow[] {
  const addOns = addOnRowsOver(quote.subtotalMinor, quote.addOns);
  const minor = (amount: number) => money(fromMinor(amount, quote.decimalPlaces));
  const deliveryDiscounts = quote.discounts.filter((line) => line.shippingAmount > 0);
  const delivery = Math.max(0, quote.shippingAmount - deliveryDiscounts.reduce((sum, line) => sum + line.shippingAmount, 0));
  const codes = deliveryDiscounts.map(({ code, title }) => code ?? title).join(", ");
  return [
    // The items alone; each app's add-on is its own row, as on the cart page for the same order.
    { kind: "subtotal", label: copy.subtotalText, value: minor(addOns.itemsSubtotalMinor) },
    ...addOns.rows.map((row) => ({ kind: "add-on" as const, label: row.title, value: minor(row.amountMinor), addOn: row })),
    ...(quote.shippingMethod
      ? [{ kind: "delivery" as const, label: copy.shippingText, value: `${delivery === 0 ? copy.freeText : money(delivery)}${codes ? ` (${codes})` : ""}` }]
      : []),
    ...quote.discounts.filter((line) => line.amount > 0).map((line) => ({
      kind: "discount" as const, label: formatDiscountLineLabel(copy.discountText, line), value: `-${money(line.amount)}`,
    })),
    ...(quote.charges ?? []).map((charge) => ({ kind: "charge" as const, label: charge.title, value: minor(charge.amountMinor) })),
    ...(quote.taxMinor > 0
      ? [{ kind: "tax" as const, label: `${quote.displayLabel}${quote.pricesIncludeTax ? ` (${copy.includedText})` : ""}`, value: money(quote.taxAmount) }]
      : []),
    { kind: "total", label: copy.totalText, value: money(quote.totalAmount) },
  ];
}
