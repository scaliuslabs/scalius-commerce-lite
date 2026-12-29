// What an order owes at checkout, as the server's quote says it: the storefront
// draws it, and never works it out itself (core's `orderDue`, `payableMethods`).

export interface OrderDue {
  /** What an online payment started now is: the whole order, the advance, or what gift cards left. */
  type: "full" | "deposit" | "balance";
  nowMinor: number;
  /** Collected in cash on delivery after the store's advance; else 0. */
  onDeliveryMinor: number;
  /** Owed on the order after a deposit an app asked for, paid later and never in cash at the door; else 0. */
  laterMinor: number;
  /**
   * An app asked for a deposit, however much it came to and whatever else pays
   * (a gift card): what is due now is paid now, and nothing is left to cash at
   * the door nor to the store's own advance.
   */
  prepaid?: true;
}

/** Why no method can pay an order, by what the buyer can do about it. */
export const NO_PAYMENT_METHOD_REASONS = ["amount", "currency", "country", "lines", "buyer", "store"] as const;
export type NoPaymentMethodReason = (typeof NO_PAYMENT_METHOD_REASONS)[number];

/** Why nothing can pay; for `amount`, the smallest and largest charge a method takes (minor units), when known. */
export interface NoPaymentMethod {
  reason: NoPaymentMethodReason;
  atLeastMinor: number | null;
  atMostMinor: number | null;
}
