// What units of an order line give back, in integer minor units. One rule in
// SQL (what the store owes for returned goods) and in the browser (the amount
// the refund dialog fills in), so what the dashboard suggests is what the
// server counts. Cumulative: refunding a line's units in any order and in any
// number of steps gives back its net total exactly, never a rounding unit more.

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
}

/** What `units` more of the line give back: its net price, with its tax when prices exclude it. */
export function refundLineValueMinor(line: RefundLineMoney, units: number, pricesIncludeTax: boolean): number {
  if (line.quantity <= 0 || units <= 0) return 0;
  const net = BigInt((line.lineSubtotalMinor ?? 0) - (line.discountAmountMinor ?? 0) + (pricesIncludeTax ? 0 : line.taxAmountMinor ?? 0));
  const refunded = BigInt(line.refundedQuantity ?? 0);
  const quantity = BigInt(line.quantity);
  return Number(net * (refunded + BigInt(units)) / quantity - net * refunded / quantity);
}
