import type { OrderActionBlock } from "./order-admin-actions";

/**
 * Why confirming, sending or booking a courier left an order as it was, alone
 * or in a bulk run: a stable code each surface words itself. The first four
 * are the order's own blocks (`ORDER_ACTION_BLOCKS`). The sentence that comes
 * with a code is for agents and logs; the dashboard shows it only where the
 * code can't say it: a courier's own words, and `failed`.
 */
export const ORDER_RUN_REFUSALS = [
  "refund_in_progress",
  "courier_check",
  "payment_in_progress",
  "on_hold",
  "order_changed",
  "order_gone",
  "order_closed",
  "not_new",
  "not_confirmed",
  "already_sent",
  "nothing_to_ship",
  "money_due",
  "stock_short",
  "courier_not_ready",
  "courier_options",
  "courier_country",
  "courier_places",
  "courier_refused",
  "courier_busy",
  "courier_no_answer",
  "booking_to_finish",
  "failed",
] as const;
export type OrderRunRefusal = (typeof ORDER_RUN_REFUSALS)[number];

const REFUSALS: ReadonlySet<string> = new Set(ORDER_RUN_REFUSALS);
export const isOrderRunRefusal = (code: unknown): code is OrderRunRefusal => typeof code === "string" && REFUSALS.has(code);

/** The order's own block as a run's refusal. */
export function refusalOfBlock(block: OrderActionBlock | null): OrderRunRefusal {
  return isOrderRunRefusal(block) ? block : "order_changed";
}

/** Why an order at this status is not one to send. */
export function unsendableStatus(status: string): OrderRunRefusal {
  if (["shipped", "delivered", "completed"].includes(status)) return "already_sent";
  return ["cancelled", "returned", "refunded"].includes(status) ? "order_closed" : "not_confirmed";
}
