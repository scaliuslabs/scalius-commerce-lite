// What an order's buyer owes, in one place. The stored balance
// (`orders.balance_due_minor`) is the ledger's: it stays on an order that was
// cancelled or came back, which nobody may pay any more. Whoever shows, sends
// or asks for what is due reads it here (balance-due.policy.test.ts refuses
// the raw column).

/** An order in one of these is over: nothing is asked, sent or taken for it. */
export const CLOSED_ORDER_STATUSES = ["cancelled", "returned", "refunded"] as const;
const CLOSED = new Set<string>(CLOSED_ORDER_STATUSES);

export interface OrderDueFacts {
  status: string;
  paymentStatus: string | null;
}

/** The order is over, or all its money went back: what is left of its total is charged to nobody. */
export function isOrderOver(order: { status?: string | null; paymentStatus?: string | null }): boolean {
  return CLOSED.has(order.status ?? "") || order.paymentStatus === "refunded";
}

/**
 * What the buyer still owes, minor units: nothing once the order is over or
 * a refund let the buyer off the rest. A payment that failed changes nothing:
 * the order is open and may be paid.
 */
export function orderDueMinor(order: OrderDueFacts & { balanceDueMinor: number }): number {
  return isOrderOver(order) || order.paymentStatus === "partially_refunded" ? 0 : Math.max(0, order.balanceDueMinor);
}
