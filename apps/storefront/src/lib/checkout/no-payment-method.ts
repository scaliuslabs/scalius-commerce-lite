// Reads why no payment method can take an order; the words are cart-payment-copy.ts's (`noMethodText`).
import { NO_PAYMENT_METHOD_REASONS, type NoPaymentMethodReason } from "@scalius/shared/checkout-payment";

/** Why no method can pay an order, as the cart check and the quote say it (`noPaymentMethod`). */
export interface NoMethodFacts {
  reason: NoPaymentMethodReason;
  /** The smallest and largest payment a method takes, in the order's currency, when that is the reason. */
  atLeast: number | null;
  atMost: number | null;
}

/** The answer's reason, or null for none (or one this page does not know: the neutral words). */
export function readNoPaymentMethod(value: unknown): NoMethodFacts | null {
  const facts = value as Partial<NoMethodFacts> | null | undefined;
  const reason = NO_PAYMENT_METHOD_REASONS.find((known) => known === facts?.reason);
  const amount = (limit: unknown) => typeof limit === "number" && Number.isFinite(limit) ? limit : null;
  return reason ? { reason, atLeast: amount(facts?.atLeast), atMost: amount(facts?.atMost) } : null;
}
