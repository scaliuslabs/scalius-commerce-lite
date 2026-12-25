// What units of an order line give back, in integer minor units. One rule in
// SQL (what the store owes for returned goods) and in the browser (the amount
// the refund dialog fills in), so what the dashboard suggests is what the
// server counts. Cumulative: refunding a line's units in any order and in any
// number of steps gives back its net total exactly, never a rounding unit more.

import { cashIncrementMinor } from "./currency-policy";

/** `net` × units ÷ quantity over the units after the `refunded` ones. Each argument is an SQL expression. */
export function refundLineValueSql(line: { net: string; quantity: string; refunded: string; units: string }): string {
  return `((${line.net}) * (${line.refunded} + ${line.units}) / ${line.quantity} - (${line.net}) * ${line.refunded} / ${line.quantity})`;
}

/** A line's money and how many of its units refunds already name. */
export interface RefundLineMoney {
  quantity: number;
  lineSubtotalMinor?: number | null;
  discountAmountMinor?: number | null;
  taxAmountMinor?: number | null;
  refundedQuantity?: number;
  /** What price reductions took off its units still on the order, and how many units they named. */
  loweredMinor?: number;
  loweredQuantity?: number;
}

/**
 * What `units` more of the line cost the buyer: their net price, with their
 * tax when prices exclude it, less their share of the price reductions the
 * line had (the units those named are taken first).
 */
export function refundLineValueMinor(line: RefundLineMoney, units: number, pricesIncludeTax: boolean): number {
  if (line.quantity <= 0 || units <= 0) return 0;
  const net = BigInt((line.lineSubtotalMinor ?? 0) - (line.discountAmountMinor ?? 0) + (pricesIncludeTax ? 0 : line.taxAmountMinor ?? 0));
  const refunded = BigInt(line.refundedQuantity ?? 0);
  const quantity = BigInt(line.quantity);
  const cheaper = Math.min(line.loweredQuantity ?? 0, line.quantity - Number(refunded));
  const lowered = cheaper > 0 ? BigInt(Math.max(0, line.loweredMinor ?? 0)) * BigInt(Math.min(units, cheaper)) / BigInt(cheaper) : 0n;
  return Math.max(0, Number(net * (refunded + BigInt(units)) / quantity - net * refunded / quantity - lowered));
}

/** One line of a refund that names units: how many, what they cost the buyer, and of the line's units how many are back with no refund for them, and how many may still be sent. */
export interface NamedRefundUnits { units: number; costMinor: number; back: number; left: number }

/** What a refund naming units makes of those not sent yet. */
export const NAMED_UNITS_AFTER_REFUND = ["still_sent", "kept_back"] as const;
export type NamedUnitsAfterRefund = (typeof NAMED_UNITS_AFTER_REFUND)[number];

/**
 * Whether a refund that names units only lowers their price: it gives less
 * than they cost the buyer (by a step of cash or more: nobody hands over 66
 * poisha), and leaves the store some of the order's money (`heldMinor`). They are still sent then; otherwise they are taken off the
 * order. One that names only units already back is for those, however much of
 * them it gives. `unsent` says what becomes of the units not sent yet, null
 * when none is named.
 */
export function refundOfNamedUnits(lines: readonly NamedRefundUnits[], amountMinor: number, heldMinor: number, currencyCode: string): { costMinor: number; priceReduction: boolean; unsent: NamedUnitsAfterRefund | null } {
  const costMinor = lines.reduce((sum, line) => sum + line.costMinor, 0);
  const notBack = lines.filter((line) => line.units > line.back);
  const priceReduction = notBack.length > 0 && amountMinor + cashIncrementMinor(currencyCode) <= costMinor && amountMinor < heldMinor;
  return { costMinor, priceReduction, unsent: notBack.some((line) => line.left > 0) ? (priceReduction ? "still_sent" : "kept_back") : null };
}
