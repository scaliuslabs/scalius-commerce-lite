import { OrderStatus, PaymentStatus } from "@scalius/database/schema";

export interface PayableOrderState {
  status: string;
  paymentStatus: string;
  deletedAt?: unknown | null;
}

export const PAYMENT_BLOCKED_ORDER_STATUSES = [
  OrderStatus.CANCELLED,
  OrderStatus.RETURNED,
  OrderStatus.REFUNDED,
] as const;

export const PAYMENT_BLOCKED_PAYMENT_STATUSES = [
  PaymentStatus.PAID,
  PaymentStatus.PARTIALLY_REFUNDED,
  PaymentStatus.REFUNDED,
] as const;

const BLOCKED_ORDER_STATUS_MESSAGES: Record<string, string> = {
  [OrderStatus.CANCELLED]: "Cannot pay a cancelled order",
  [OrderStatus.RETURNED]: "Cannot pay a returned order",
  [OrderStatus.REFUNDED]: "Cannot pay a refunded order",
};

/**
 * Why no money may be recorded as received on this order any more: it was
 * cancelled, returned or refunded, or its payment was given back. Null when
 * it may still take payment.
 */
export function closedOrderPaymentReason(order: Pick<PayableOrderState, "status" | "paymentStatus">): string | null {
  if (order.paymentStatus === PaymentStatus.PARTIALLY_REFUNDED) {
    return "Cannot pay an order that was partly refunded";
  }
  if (order.paymentStatus === PaymentStatus.REFUNDED) {
    return "Cannot pay an order whose payment has already been refunded";
  }
  return BLOCKED_ORDER_STATUS_MESSAGES[order.status] ?? null;
}

export function getUnpayableOrderReason(order: PayableOrderState): string | null {
  if (order.deletedAt != null) {
    return "Cannot pay a deleted order";
  }

  if (order.paymentStatus === PaymentStatus.PAID) {
    return "Order is already fully paid; payment requires manual reconciliation";
  }

  return closedOrderPaymentReason(order);
}

/**
 * Money that comes late counts as received only on an order that is closed or
 * paid (a second payment of it). On any other, one already refunded included,
 * it is set aside (`late-mark.ts`): what the order was paid, owes and gave
 * back, and the units it holds, stay as they are.
 */
export function countsLateMoney(order: Pick<PayableOrderState, "status" | "paymentStatus">): boolean {
  return order.paymentStatus === PaymentStatus.PAID || order.status in BLOCKED_ORDER_STATUS_MESSAGES;
}
