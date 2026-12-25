// What a sale's goods are worth to Google Analytics: "the sum of (price *
// quantity) for all items. Don't include shipping or tax", with `price` the
// unit price after its discounts
// (developers.google.com/analytics/devguides/collection/ga4/reference/events).
// The receipt's browser event and the server's purchase both use it, so the
// two copies of one sale carry one number.

export interface SoldLine {
  quantity: number;
  lineSubtotalMinor: number;
  discountAmountMinor: number;
  taxAmountMinor: number;
}

/** One unit as sold: after its share of the discounts, without tax. */
export function goodsUnitMinor(line: SoldLine, pricesIncludeTax: boolean): number {
  if (line.quantity <= 0) return 0;
  const netMinor = line.lineSubtotalMinor - line.discountAmountMinor - (pricesIncludeTax ? line.taxAmountMinor : 0);
  return Math.max(0, Math.round(netMinor / line.quantity));
}

/** The goods of a sale: neither delivery nor tax. */
export function goodsValueMinor(lines: readonly SoldLine[], pricesIncludeTax: boolean): number {
  return lines.reduce((sum, line) => sum + goodsUnitMinor(line, pricesIncludeTax) * line.quantity, 0);
}
