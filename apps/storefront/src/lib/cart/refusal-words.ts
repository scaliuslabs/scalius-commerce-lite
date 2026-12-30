// What the cart page says once something can't be bought or paid for: a line's stock, and what can pay.
// Loaded with the first answer that needs it (client.ts), never with the page.
import { cartPaymentCopy, noMethodText, storeCantTakePaymentText } from "@/lib/cart-payment-copy";
import { countryName } from "@/lib/country-name";
import { storefrontLanguage } from "@/lib/storefront-language";
import type { NoMethodFacts } from "@/lib/checkout/no-payment-method";
import { whatCanPayText, type PayableGateway } from "@/lib/checkout/what-can-pay";
import { storeRegion } from "@/lib/store-time-zone";
import { numberLocale } from "@scalius/shared/locale-format";
import { formatList } from "@scalius/shared/locale-words";

export { cartLineStockText, heldInOwnOrder } from "@/lib/cart-line-stock-copy";
export { stoppedLineText, takeMovedPrices } from "./stopped-lines";
// How to put it right, and what a store app's rule says: a cart nothing is wrong with never loads them.
export { renderCartIssueAction } from "./issue-action";
export { renderBulkCartRepairActions, selectCartKeysForBulkRepair } from "./bulk-repair-actions";
export { fillCartRuleBanner, renderCartLineRuleErrors } from "./rule-messages";

/**
 * What can pay for this cart, in words that name the lines and what to do
 * (`whatCanPayText`, the payment step's words): cash can't pay for its
 * digital items and gift cards. Any other case (a delivery country cash on
 * delivery doesn't serve) keeps the general wording.
 */
export function cartPaymentText(cart: {
  copy: Parameters<typeof whatCanPayText>[0];
  language: string;
  /** The lines cash can't pay for. */
  names: readonly string[];
  /** Why the store says no method can pay, with the order's currency and, once quoted, the payment asked. */
  none: (NoMethodFacts & { currency: string; amount?: number }) | null;
  gateways: PayableGateway[];
  signedIn: boolean;
  giftCardsLive: boolean;
  country: string;
}): string {
  const { copy, language, names, none, gateways, signedIn, giftCardsLive, country } = cart;
  const closed = giftCardsLive ? null : storeCantTakePaymentText(gateways, signedIn, language);
  if (closed) return closed;
  const refused = none && noMethodText(none, none, language);
  if (refused) return refused;
  const words = cartPaymentCopy(language);
  // The buyer is on the cart: say what to change here (the delivery country cash on delivery doesn't serve).
  if (names.length === 0) return country && country !== "BD" ? words.codCountry(countryName(country, storefrontLanguage(language))) : words.noPaymentMethods;
  return whatCanPayText(copy, { items: formatList(names, numberLocale(language || "en", storeRegion())), gateways, signedIn, giftCardsLive })
    ?? words.noPaymentMethods;
}

/** Said once where the cart's lines took the prices of the country the buyer chose. */
export const pricesForCountryText = (country: string, language: string): string =>
  cartPaymentCopy(language).pricesForCountry(countryName(country, storefrontLanguage(language)));
