import { toMinor } from "@scalius/shared/money";
import { refundLineValueMinor, refundOfNamedUnits } from "@scalius/shared/refund-line-value";
import type { OrderCharge } from "@scalius/shared/order-charges";
import type { Order, OrderItem } from "./types";

/** The lines a refund can name: everything but gift cards, which the refund dialog never lists. */
export function refundableLines(items: readonly OrderItem[]): OrderItem[] {
  return items.filter((item) => item.fulfillmentType !== "gift_card" && item.quantity > 0);
}

/** Units of a line no refund names yet. */
export function unitsLeftToRefund(item: OrderItem): number {
  return Math.max(0, item.quantity - (item.refundedQuantity ?? 0));
}

/**
 * The `lines` body field of a refund: the lines with a quantity above zero,
 * each capped at what is left to refund. Undefined (field omitted) when none
 * is named: money for nothing in particular.
 */
export function refundLinesBody(
  items: readonly OrderItem[],
  quantities: Readonly<Record<string, number>>,
): Array<{ orderItemId: string; quantity: number }> | undefined {
  const lines = refundableLines(items)
    .map((item) => ({ orderItemId: item.id, quantity: Math.min(unitsLeftToRefund(item), Math.trunc(quantities[item.id] ?? 0)) }))
    .filter((line) => line.quantity > 0)
    .slice(0, 250);
  return lines.length > 0 ? lines : undefined;
}

/** The returned units still owed for, as the server counts them: what a refund of the owed amount names. */
export function owedLineQuantities(items: readonly OrderItem[]): Record<string, number> {
  return Object.fromEntries(refundableLines(items)
    .filter((item) => (item.returnOwedQuantity ?? 0) > 0)
    .map((item) => [item.id, item.returnOwedQuantity!]));
}

type Owed = Pick<Order, "refundDue" | "paidAmount" | "returnDeliveryShare" | "overpaid" | "failedRefund">;

/**
 * Only what came back is owed, with the delivery its items were charged
 * (their shipping profile's share, suggested: the merchant edits it); the
 * rest of a refund is the merchant's call. What is held beyond the total goes
 * back too, whatever came back, and so does a refund that did not go through.
 */
export function initialRefundAmount(order: Owed): number | null {
  const items = Number(order.refundDue ?? 0);
  const delivery = items > 0 ? Number(order.returnDeliveryShare ?? 0) : 0;
  const owed = Math.min(Number((items + delivery + (order.overpaid ?? 0) + (order.failedRefund ?? 0)).toFixed(6)), Number(order.paidAmount ?? 0));
  return owed > 0 ? owed : null;
}

/**
 * The amount the named lines suggest: what is owed when they are the returned
 * ones, else what those units cost the buyer; at most what was paid. Null
 * when no line is named.
 */
export function suggestedRefundAmount(
  order: Owed & Pick<Order, "items" | "pricesIncludeTax" | "currencyDecimalPlaces">,
  quantities: Readonly<Record<string, number>>,
  /** What the named charges cost the buyer: beside the lines, or alone. */
  chargesMinor = 0,
): number | null {
  const lines = refundLinesBody(order.items, quantities) ?? [];
  if (chargesMinor > 0) {
    const places = order.currencyDecimalPlaces ?? 2;
    const forLines = suggestedRefundAmount(order, quantities) ?? 0;
    return Math.min(toMinor(forLines, places) + chargesMinor, toMinor(Number(order.paidAmount ?? 0), places)) / 10 ** places;
  }
  if (lines.length === 0) return null;
  const owed = owedLineQuantities(order.items);
  if (Object.keys(owed).length === lines.length && lines.every((line) => owed[line.orderItemId] === line.quantity)) {
    const amount = initialRefundAmount(order);
    if (amount !== null) return amount;
  }
  const decimalPlaces = order.currencyDecimalPlaces ?? 2;
  const valueMinor = lines.reduce((sum, line) => sum + refundLineValueMinor(
    order.items.find((item) => item.id === line.orderItemId)!, line.quantity, order.pricesIncludeTax === true), 0);
  const paidMinor = toMinor(Number(order.paidAmount ?? 0), decimalPlaces);
  const minor = Math.min(valueMinor, paidMinor);
  return minor > 0 ? minor / 10 ** decimalPlaces : null;
}

/** The charges a refund can still give back, each with what is left of it. */
export const refundableCharges = (order: Pick<Order, "charges">): Array<OrderCharge & { leftMinor: number }> =>
  (order.charges ?? []).map((charge) => ({ ...charge, leftMinor: charge.totalMinor - charge.refundedMinor })).filter((charge) => charge.leftMinor > 0);

/** Whether the named units not sent yet are still sent after a refund of `amountMinor`, as the server decides it; null when none is named. */
export function unsentAfterRefund(
  order: Pick<Order, "items" | "pricesIncludeTax" | "currencyCode">,
  quantities: Readonly<Record<string, number>>,
  amountMinor: number,
  heldMinor: number,
): ReturnType<typeof refundOfNamedUnits> | null {
  const lines = refundLinesBody(order.items, quantities);
  if (!lines) return null;
  return refundOfNamedUnits(lines.map(({ orderItemId, quantity }) => {
    const item = order.items.find(({ id }) => id === orderItemId)!;
    return { units: quantity, costMinor: refundLineValueMinor(item, quantity, order.pricesIncludeTax === true), back: item.returnOwedQuantity ?? 0, left: item.fulfillableQuantity };
  }), amountMinor, heldMinor, order.currencyCode);
}

/**
 * A part refund that names no item must say it is goodwill while an item can
 * still come back: the server counts any other refund toward returned goods.
 * Refunding everything leaves nothing to ask for, and money still owed for
 * items earlier refunds named (a fee held back) has its answer.
 */
export function asksWhatRefundIsFor(order: Owed & Pick<Order, "status" | "items">, amount: number | null): boolean {
  const restOwed = Object.keys(owedLineQuantities(order.items)).length === 0 ? Number(order.refundDue ?? 0) : 0;
  if (amount !== null && amount <= restOwed + (order.overpaid ?? 0)) return false;
  return order.status.trim().toLowerCase() !== "cancelled"
    && !(amount !== null && amount >= Number(order.paidAmount ?? 0))
    && refundableLines(order.items).some((item) => (item.fulfillmentType === "ship" || item.fulfillmentType === "pickup") && unitsLeftToRefund(item) > 0);
}

const NOT_SENT_STATUSES = new Set(["pending", "processing", "confirmed"]);

/** Refunding everything paid closes an order nothing has left yet: it is cancelled and its items go back in stock. */
export function fullRefundCancelsOrder(order: Pick<Order, "status" | "items" | "balanceDue" | "paymentTerms">): boolean {
  return NOT_SENT_STATUSES.has(order.status.trim().toLowerCase())
    && order.items.every((item) => !item.fulfilledQuantity)
    && !(order.paymentTerms && Number(order.balanceDue ?? 0) > 0);
}
