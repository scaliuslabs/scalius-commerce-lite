import type { CheckoutLanguageData } from "../api/types";
import { pagePath } from "../presence-url";

const PRIMARY = "inline-flex items-center px-inside py-pair border border-transparent text-sm font-semibold rounded-button text-primary-foreground bg-primary hover:bg-primary-hover";
const SECONDARY = "inline-flex items-center px-inside py-pair border border-border text-sm font-semibold rounded-button text-foreground bg-background hover:bg-muted";

/**
 * Sets the page's empty state (`[data-cart-empty]` in cart.astro, drawn by
 * the server and shown by the cart state) for a buyer whose cart is empty
 * because they ordered: its message and a link to the payment's status, or
 * to the order just placed, before the link back to the shop. Without one it
 * is the page's plain state again. It only enhances: the message and the
 * link back to the shop are the page's markup, so a file that cannot load
 * leaves them shown.
 */
export function renderEmptyCartState(
  lang: CheckoutLanguageData,
  /** A payment that may already have been made. */
  payment?: { href: string } | null,
  /** The order this tab placed last. */
  placedOrderId?: string | null,
): void {
  const empty = document.querySelector("[data-cart-empty]");
  if (!empty) return;
  const words = lang.languageData;
  const [text, label, href] = payment ? [words.paymentRecoveryMessageText, words.viewPaymentStatusText, payment.href]
    : placedOrderId ? [words.orderAlreadyPlacedText, words.viewOrderText, pagePath(`/order-success?orderId=${encodeURIComponent(placedOrderId)}`)]
    : [words.emptyCartDescriptionText];
  const message = empty.querySelector("[data-cart-empty-message]");
  const continueLink = empty.querySelector("[data-cart-empty-continue]");
  empty.querySelector("[data-cart-empty-recovery]")?.remove();
  if (message) message.textContent = text;
  if (continueLink) continueLink.className = href ? SECONDARY : PRIMARY;
  if (href) {
    const link = document.createElement("a");
    link.href = href;
    link.dataset.astroPrefetch = "false";
    link.dataset.cartEmptyRecovery = "";
    link.className = PRIMARY;
    link.textContent = label ?? null;
    empty.querySelector("[data-cart-empty-actions]")?.prepend(link);
    // Back restores how far down the long form was scrolled: the short page would open below its own message.
    if (empty.getBoundingClientRect().top < 0) empty.scrollIntoView?.({ block: "center" });
  }
}
