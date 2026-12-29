/**
 * Whether the cart page places the order itself, with cash on delivery (or with nothing to pay): the buyer chooses how
 * to pay on it, and only another way goes on to a page of its own.
 *
 * - A store whose only method is cash always places it here: a cart cash
 *   can't pay for (a key, a download, a gift card) stops on the cart, whose
 *   gift card action (a live card only) is the way to the payment step.
 * - A store that takes cash among other methods places it here while cash is
 *   what the buyer chose and the quote, once there is one, allows it (the
 *   quote never gives a guest the invoice). An order that costs nothing is
 *   placed here too.
 * - A buyer who brings a gift card goes to the payment step, where its field is.
 */
export function codPaymentStep(input: {
  storeCodOnly: boolean;
  /** The store takes cash and asks no advance (`canPlaceCashHere`). */
  codPlaceable: boolean;
  giftCardChosen: boolean;
  /** The method chosen on the page (lib/cart/payment-choice.ts). */
  chosen: string | null;
  /** The current quote's methods for this buyer; null before a quote. */
  quotedMethods: readonly string[] | null;
}): boolean {
  if (input.giftCardChosen) return false;
  if (input.storeCodOnly) return true;
  if (!input.codPlaceable) return false;
  if (input.quotedMethods?.includes("none")) return true;
  return input.chosen === "cod" && (input.quotedMethods === null || input.quotedMethods.includes("cod"));
}
