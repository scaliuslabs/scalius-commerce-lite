// An edit's answer for tests: the lines and money named, everything else as the order was.
import type { EditQuote } from "./edit-draft";

type Line = EditQuote["lines"][number];
const pair = (beforeMinor: number, afterMinor = beforeMinor) => ({ beforeMinor, afterMinor });
type Money = Partial<Record<keyof EditQuote["money"], readonly [before: number, after: number]>>;

export const quoteLine = (id: string | null, title: string, unitPriceMinor: number, before: number, after = before, more: Partial<Line> = {}): Line => ({
  orderItemId: id, moreOfOrderItemId: null, addIndex: null, change: id === null ? "added" : after === 0 ? "removed" : after === before ? "kept" : "changed",
  productId: `p-${title}`, variantId: `v-${title}`, title, variantLabel: null, unitPriceMinor, quantity: { before, after }, minQuantity: 0, minQuantityReason: null, unitsHandedOver: 0, unitsRefunded: 0,
  kit: null, discount: pair(0), tax: pair(0), total: pair(unitPriceMinor * before, unitPriceMinor * after), ...more,
});

export function editQuote({ money = {}, ...more }: Partial<Omit<EditQuote, "money">> & { money?: Money } = {}): EditQuote {
  const amounts = Object.fromEntries((["subtotal", "discount", "delivery", "charges", "tax", "total", "paid", "due", "giveBack"] as const).map((key) => [key, pair(...(money[key] ?? [0, 0]) as [number, number])])) as EditQuote["money"];
  return {
    orderId: "ord_1", revision: 3, currencyCode: "BDT", decimalPlaces: 2, priceIncrementMinor: 100, pricesIncludeTax: false, taxLabel: null, changed: true, lines: [], discounts: [],
    staffDiscount: { ...pair(0), minMinor: 0, maxMinor: 100_000 }, delivery: { ...amounts.delivery, methodId: null, methodName: null, locked: null }, charges: [], dueBy: "cash_on_delivery",
    paymentStatus: { before: "unpaid", after: "unpaid" }, warnings: [], quoteFingerprint: "f1", ...more, money: amounts,
  };
}
