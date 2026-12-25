// What the tab keeps of the cart it submitted. Apart from receipt-finalization: the cart page and the payment step
// write it, and only the receipt needs the clean-up.

export const SUBMITTED_CART_KEY = "scalius_submitted_cart";
export const LAST_ORDER_KEY = "scalius_last_order";

/** The exact cart lines this tab submitted for an order, kept until its receipt. */
export function rememberSubmittedCart(cartItems: string): void {
  try {
    sessionStorage.setItem(SUBMITTED_CART_KEY, cartItems);
  } catch {
    // Without it the receipt falls back to matching the whole cart.
  }
}

export function readSessionValue(key: string): string | null {
  try {
    return sessionStorage.getItem(key);
  } catch {
    return null;
  }
}

/** The order this tab last placed, so a stale /checkout can point to it. */
export function readLastPlacedOrderId(): string | null {
  const value = readSessionValue(LAST_ORDER_KEY);
  return value && /^[A-Za-z0-9_-]{1,64}$/.test(value) ? value : null;
}
