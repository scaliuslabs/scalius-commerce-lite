// A total paid in parts, as the cart's button and the payment step say it:
// what is due now, then what is due after it (later, for an app's deposit; at
// the door, the counter or the service, for the store's own advance).
import type { CheckoutLanguageData } from "@scalius/shared/checkout-language";
import type { CheckoutTaxQuote } from "./tax-quote-contract";

/** Each part's words and amount (decimal units); none when all of it is due now. */
export function dueParts(
  { due, shippingMethod, deliveryMethodKind }: Pick<CheckoutTaxQuote, "due" | "shippingMethod" | "deliveryMethodKind">,
  copy: CheckoutLanguageData,
): Array<[label: string, amount: number]> {
  if (due.type !== "deposit") return [];
  const atHandover = !shippingMethod ? copy.dueAtServiceText : deliveryMethodKind === "pickup" ? copy.dueAtPickupText : copy.dueOnDeliveryText;
  return [[copy.dueNowText, due.now], due.laterMinor > 0 ? [copy.dueLaterText, due.later] : [atHandover, due.onDelivery]];
}
