// The payment page's card form: the same Stripe handler as the checkout's,
// mounted when the buyer picks the card. Every other method is a plain form
// post, so nothing here runs for it.
import { stripeHandler } from "@/lib/checkout/handlers/stripe";
import type { PaymentContext } from "@/lib/checkout/types";
import type { CheckoutLanguageData } from "@scalius/shared/checkout-language";

export function setupPayCard(form: HTMLFormElement): void {
  const section = document.getElementById("stripeSection");
  const button = document.getElementById("payButton") as HTMLButtonElement | null;
  const message = document.getElementById("payMessage");
  if (!section || !button) return;
  const copy = (window.__CHECKOUT_LANGUAGE__ as { languageData: CheckoutLanguageData }).languageData;
  const { orderId = "", paymentType = "full", amount = "0", currency = "", done = "" } = form.dataset;

  const isCard = () => new FormData(form).get("gateway") === "stripe";
  const say = (text: string) => { if (message) message.textContent = text; };

  const show = async () => {
    const card = isCard();
    section.classList.toggle("hidden", !card);
    button.disabled = card && stripeHandler.isReady?.() !== true;
    if (!card) return say("");
    say(copy.orderReceiptLoadingCardText);
    try {
      await stripeHandler.onSelect?.(section, copy);
      say(copy.orderReceiptEnterCardText);
    } catch {
      say(copy.orderReceiptCardLoadFailedText);
    }
  };

  form.addEventListener("change", (event) => {
    if ((event.target as HTMLInputElement).name === "gateway") void show();
  });
  form.addEventListener("submit", (event) => {
    if (!isCard()) return;
    event.preventDefault();
    button.disabled = true;
    say(copy.orderReceiptConfirmingCardText);
    void stripeHandler.processPayment({
      checkoutData: {}, copy, orderId, totalAmount: Number(amount), advanceAmount: Number(amount), currency,
      paymentType, depositAmount: paymentType === "deposit" ? Number(amount) : undefined,
      replaceExistingAttempt: paymentType !== "balance",
    } as PaymentContext).then((result) => {
      if (result.success) {
        // The amount changed meanwhile: the page opens again and says so.
        location.assign(result.errorCode && result.redirectUrl ? result.redirectUrl : done);
        return;
      }
      button.disabled = stripeHandler.isReady?.() !== true;
      say(result.error ?? copy.orderReceiptCardPaymentFailedText);
    });
  });
  // Now: this script may arrive after the page has shown (a slow phone), and the card form must not wait for a
  // change that never comes. Then whenever the page shows: a reload puts the buyer's choice back without a word,
  // and back from a payment page the form must be usable again.
  void show();
  window.addEventListener("pageshow", () => void show());
}
