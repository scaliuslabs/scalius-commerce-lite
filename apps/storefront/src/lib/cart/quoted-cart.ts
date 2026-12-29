// The cart page's quote, loaded with the first one and never with the page: its
// client (checkout/tax-quote-client.ts), what the next step asks now and after
// it, and whether the store moved a line's price.
import { dueParts } from "@/lib/checkout/due-parts";
import type { CheckoutTaxQuote } from "@/lib/checkout/tax-quote-contract";
import { formatMoney } from "@/lib/currency";
import { redraw } from "@/lib/redraw";
import type { CartItem } from "@/store/cart";
import type { CheckoutLanguageData } from "@scalius/shared/checkout-language";

export * from "@/lib/checkout/tax-quote-client";

/** The checkout button says a part due now and the rest in place of the total (`data-deposit`, cart.astro's styles). */
export function drawButtonDue(quote: CheckoutTaxQuote, copy: CheckoutLanguageData): void {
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

/** The quote prices a line otherwise than the cart does: only the cart check can name it. */
export const quoteMovesPrices = (quote: CheckoutTaxQuote, items: Readonly<Record<string, CartItem>>, currency: string): boolean =>
  quote.currencyCode === currency && quote.items.some(({ cartKey, unitPrice }) => {
    const item = cartKey ? items[cartKey] : undefined;
    return item !== undefined && !item.repricing && item.price !== unitPrice;
  });
