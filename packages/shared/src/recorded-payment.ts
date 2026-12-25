// A payment staff or an app recorded: its method and how it arrived. Apart from
// `payment-terms.ts` so a page that only names them loads no schemas.
/** How a recorded (offline) payment reached the merchant. */
export const RECORDED_PAYMENT_VIAS = ["bank_transfer", "cash", "cheque", "card_terminal", "mobile_wallet", "other"] as const;
export type RecordedPaymentVia = (typeof RECORDED_PAYMENT_VIAS)[number];

/**
 * `order_payments.payment_method` of a payment staff or an app recorded (a
 * bank transfer against an invoice): not a gateway, refunded as a confirmed
 * manual settlement like cash on delivery.
 *
 * It is also `orders.payment_method` of an order paid as it was placed:
 * staff marked it paid (cash, a bank transfer, a wallet) or it was sold in
 * person (a point of sale). Such an order is never a pay-later invoice: it
 * has no terms or due date, and its money is the recorded payments of their
 * `via`, written right after the order commits.
 */
export const RECORDED_PAYMENT_METHOD = "manual";
/** The staff-facing name of an order paid as it was placed. */
export const RECORDED_PAYMENT_LABEL = "Recorded payment";
