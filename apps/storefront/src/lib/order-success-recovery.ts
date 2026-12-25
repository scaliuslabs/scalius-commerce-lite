// The receipt page without a receipt: a bad, incomplete or foreign link.
import type { CheckoutLanguageData } from "@scalius/shared/checkout-language";

export interface ReceiptRecoveryState {
  title: string;
  message: string;
  status: number;
  action: { href: string; label: string };
}

/**
 * /order-success with no usable order id, or no proof for it in this browser:
 * a friendly page that answers 404 (nothing to show here), never 400, and
 * points to Track your order.
 */
export function receiptLinkRecoveryState(
  requestedOrderId: string,
  copy: Pick<
    CheckoutLanguageData,
    "orderReceiptMissingTitleText" | "orderReceiptIncompleteTitleText" | "orderReceiptTrackOrderHelpText" | "trackOrderText"
  >,
): ReceiptRecoveryState {
  return {
    title: requestedOrderId ? copy.orderReceiptMissingTitleText : copy.orderReceiptIncompleteTitleText,
    message: copy.orderReceiptTrackOrderHelpText,
    status: 404,
    action: { href: "/track-order", label: copy.trackOrderText },
  };
}
