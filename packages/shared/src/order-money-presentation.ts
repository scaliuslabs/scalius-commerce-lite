import { chargesTotalMinor } from "./order-charges";

export interface SavedOrderMoneyFields {
  currencyCode?: string | null;
  currencyDecimalPlaces?: number | null;
  subtotalAmountMinor?: number | null;
  shippingAmountMinor?: number | null;
  discountAmountMinor?: number | null;
  taxAmountMinor?: number | null;
  totalAmountMinor?: number | null;
  taxLabel?: string | null;
  pricesIncludeTax?: boolean | null;
  /** The apps' charges in the total (`OrderCharge`); absent or empty: none. */
  charges?: ReadonlyArray<{ title: string; amountMinor: number }> | null;
}

export interface SavedOrderMoneySummary {
  currencyCode: string;
  decimalPlaces: number;
  subtotalMinor: number;
  shippingMinor: number;
  discountMinor: number;
  taxMinor: number;
  charges: ReadonlyArray<{ title: string; amountMinor: number }>;
  totalMinor: number;
  taxLabel: string;
  pricesIncludeTax: boolean;
}

export interface SavedOrderLineMoneyFields {
  unitPriceMinor?: number | null;
  lineSubtotalMinor?: number | null;
  discountAmountMinor?: number | null;
  taxableAmountMinor?: number | null;
  taxAmountMinor?: number | null;
}

type CompleteSavedOrderLineMoney = {
  /** Null on a buyer's row of a kit's split item whose total does not divide by its quantity: show the line total. */
  unitPriceMinor: number | null;
  lineSubtotalMinor: number;
  discountAmountMinor: number;
  taxableAmountMinor: number;
  taxAmountMinor: number;
};

export interface SavedOrderLineMoneyPresentation {
  /** Null when the row has no whole unit price (a kit's item charged as two lines, shown as one). */
  unitPriceMinor: number | null;
  grossSubtotalMinor: number;
  discountMinor: number;
  taxableMinor: number;
  taxMinor: number;
  totalMinor: number;
}

function isNonNegativeSafeInteger(value: unknown): value is number {
  return Number.isSafeInteger(value) && Number(value) >= 0;
}

export function resolveSavedOrderMoneySummary(
  order: SavedOrderMoneyFields,
): SavedOrderMoneySummary | null {
  const currencyCode = order.currencyCode?.trim().toUpperCase() ?? "";
  const decimalPlaces = order.currencyDecimalPlaces;
  const taxLabel = order.taxLabel?.trim() ?? "";
  const amounts = [
    order.subtotalAmountMinor,
    order.shippingAmountMinor,
    order.discountAmountMinor,
    order.taxAmountMinor,
    order.totalAmountMinor,
  ];

  if (
    !/^[A-Z]{3}$/.test(currencyCode)
    || decimalPlaces == null
    || !Number.isInteger(decimalPlaces)
    || decimalPlaces < 0
    || decimalPlaces > 3
    || !taxLabel
    || typeof order.pricesIncludeTax !== "boolean"
    || !amounts.every(isNonNegativeSafeInteger)
  ) return null;

  const [subtotalMinor, shippingMinor, discountMinor, taxMinor, totalMinor] = amounts as [number, number, number, number, number];
  const charges = order.charges ?? [];
  const expectedTotal = subtotalMinor + shippingMinor - discountMinor + chargesTotalMinor(charges)
    + (order.pricesIncludeTax ? 0 : taxMinor);
  if (!Number.isSafeInteger(expectedTotal) || expectedTotal !== totalMinor) return null;

  return {
    currencyCode,
    decimalPlaces,
    subtotalMinor,
    shippingMinor,
    discountMinor,
    taxMinor,
    charges,
    totalMinor,
    taxLabel,
    pricesIncludeTax: order.pricesIncludeTax,
  };
}

export function hasSavedOrderLineMoney(
  line: SavedOrderLineMoneyFields,
  summary: SavedOrderMoneySummary | null,
): line is SavedOrderLineMoneyFields & CompleteSavedOrderLineMoney {
  if (!summary) return false;
  if (line.unitPriceMinor !== null && !isNonNegativeSafeInteger(line.unitPriceMinor)) return false;
  const amounts = [
    line.lineSubtotalMinor,
    line.discountAmountMinor,
    line.taxableAmountMinor,
    line.taxAmountMinor,
  ];
  if (!amounts.every(isNonNegativeSafeInteger)) return false;
  const lineTotalMinor = Number(line.lineSubtotalMinor) - Number(line.discountAmountMinor)
    + (summary.pricesIncludeTax ? 0 : Number(line.taxAmountMinor));
  return Number(line.discountAmountMinor) <= Number(line.lineSubtotalMinor)
    && Number.isSafeInteger(lineTotalMinor)
    && lineTotalMinor >= 0;
}

export function resolveSavedOrderLineMoney(
  line: SavedOrderLineMoneyFields,
  summary: SavedOrderMoneySummary | null,
): SavedOrderLineMoneyPresentation | null {
  if (!hasSavedOrderLineMoney(line, summary) || !summary) return null;
  return {
    unitPriceMinor: line.unitPriceMinor ?? null,
    grossSubtotalMinor: line.lineSubtotalMinor,
    discountMinor: line.discountAmountMinor,
    taxableMinor: line.taxableAmountMinor,
    taxMinor: line.taxAmountMinor,
    totalMinor: line.lineSubtotalMinor - line.discountAmountMinor
      + (summary.pricesIncludeTax ? 0 : line.taxAmountMinor),
  };
}

/**
 * A line its own discount pays in full: a free gift, the "get" item of a
 * buy-one-get-one. It reads zero with its price struck, never at full price
 * beside a payment that shows it free.
 */
export function isFreeOrderLine(
  line: { grossSubtotalMinor: number; discountMinor: number } | null,
): boolean {
  return line !== null && line.grossSubtotalMinor > 0 && line.discountMinor >= line.grossSubtotalMinor;
}
