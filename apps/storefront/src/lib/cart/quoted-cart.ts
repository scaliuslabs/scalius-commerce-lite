// The cart page's quote, loaded with the first one and never with the page: its
// client (checkout/tax-quote-client.ts), the tax and the apps' charges, what the next step
// asks now and after it, and whether the store moved a line's price.
import { dueParts } from "@/lib/checkout/due-parts";
import type { CheckoutTaxQuote } from "@/lib/checkout/tax-quote-contract";
import { formatMoney } from "@/lib/currency";
import { redraw } from "@/lib/redraw";
import { fromMinor } from "@scalius/shared/money";
import type { CartItem } from "@/store/cart";
import type { CheckoutLanguageData } from "@scalius/shared/checkout-language";

export * from "@/lib/checkout/tax-quote-client";
// What a refused quote or check says about the delivery and the rules, and the codes and offers of a cart that has any.
export { cartRuleRefusal, isDeliveryRateUnavailable, refusedDeliveryRates, refusedForItems, unavailableDeliveryLocation } from "@/lib/checkout/tax-quote-error-contract";
export { describeRejectedCode, isPendingCodeReason, renderDiscountPanel } from "./discount-panel";

/** The checkout button says a part due now and the rest in place of the total (`data-deposit`, cart.astro's styles). */
function drawButtonDue(quote: CheckoutTaxQuote, copy: CheckoutLanguageData): void {
  const slot = document.getElementById("submitButtonDue");
  if (!slot) return;
  const parts = dueParts(quote, copy);
  document.getElementById("cartPageRoot")?.toggleAttribute("data-deposit", parts.length > 0);
  redraw(slot, parts.map(([label, amount], index) => {
    const part = document.createElement("span");
    if (index === 0) part.className = "font-semibold";
    part.textContent = `${label} ${formatMoney(amount, { code: quote.currencyCode })}`;
    return part;
  }));
}

/** The store apps' charges on the quoted total, each its own row; none hides them. */
function drawChargeRows({ charges = [], decimalPlaces, currencyCode }: CheckoutTaxQuote): void {
  const container = document.getElementById("chargeRows");
  if (!container) return;
  redraw(container, charges.map((charge) => {
    const row = document.createElement("div");
    row.className = "flex justify-between gap-field text-sm text-muted-foreground";
    const title = document.createElement("span");
    title.textContent = charge.title;
    const amount = document.createElement("span");
    amount.className = "text-end font-normal tabular-nums text-foreground";
    amount.textContent = formatMoney(fromMinor(charge.amountMinor, decimalPlaces), { code: currencyCode });
    row.append(title, amount);
    return row;
  }));
  container.hidden = charges.length === 0;
}

/** The summary's tax row and the total's label, as they stand on the page. */
type QuotedRows = Partial<Record<"taxRow" | "taxLabel" | "taxAmount" | "totalLabel", HTMLElement | null>>;

/** Tells the delivery options what this quote says of them. */
function tellDeliveryOptions({ shippingMethod, shippingRates = null, decimalPlaces }: CheckoutTaxQuote): void {
  // The merchant changed this rate since the options were read: the options re-read the rates and say "Delivery fee
  // changed…" now, so the option label and the summary never disagree. A store app's options carry this quote's own fees.
  const chosen = window.lastShippingEventDetail;
  if (shippingMethod && !shippingRates && chosen && !chosen.quoted && chosen.id === shippingMethod.id && chosen.fee !== shippingMethod.baseAmountMinor / 10 ** decimalPlaces) {
    window.dispatchEvent(new CustomEvent("delivery-rate-changed"));
  }
  // The options as a store app left them for this cart; null keeps the store's own (and takes back an earlier app change).
  window.dispatchEvent(new CustomEvent("delivery-rates-quoted", { detail: { shippingRates } }));
}

/** What only a quote says, drawn with it. */
export function drawQuoted(quote: CheckoutTaxQuote, copy: CheckoutLanguageData, { taxRow, taxLabel, taxAmount, totalLabel }: QuotedRows): void {
  if (totalLabel) totalLabel.textContent = totalLabel.dataset.finalLabel || copy.totalText;
  taxRow?.classList.toggle("hidden", quote.taxMinor === 0);
  if (taxLabel) taxLabel.textContent = quote.pricesIncludeTax ? `${quote.displayLabel} (${copy.includedText})` : quote.displayLabel;
  if (taxAmount) taxAmount.textContent = formatMoney(quote.taxAmount, { code: quote.currencyCode });
  drawChargeRows(quote);
  drawButtonDue(quote, copy);
  tellDeliveryOptions(quote);
}

/** Each line's share of the quote's discounts, by cart key. */
export const quotedLineShares = (quote: CheckoutTaxQuote) =>
  new Map(quote.items.flatMap((line) => (typeof line.discountMinor === "number"
    ? [[line.cartKey, { discountMinor: line.discountMinor, quantity: line.quantity, currency: quote.currencyCode }] as const]
    : [])));

/** The quote prices a line otherwise than the cart does: only the cart check can name it. */
export const quoteMovesPrices = (quote: CheckoutTaxQuote, items: Readonly<Record<string, CartItem>>, currency: string): boolean =>
  quote.currencyCode === currency && quote.items.some(({ cartKey, unitPrice }) => {
    const item = cartKey ? items[cartKey] : undefined;
    return item !== undefined && !item.repricing && item.price !== unitPrice;
  });
