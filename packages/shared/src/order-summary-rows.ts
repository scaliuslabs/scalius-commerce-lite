// The rows of a placed order's totals that say how it reaches the buyer, what
// came off, and which gift cards paid: one derivation for the receipt, the
// account order and the order emails, so they never tell a buyer two things
// about one order. The caller words them and formats the money.
import { formatDiscountLineLabel, type BuyerDiscountLine } from "./checkout-language-format";
import { orderChargeRows, type OrderCharge } from "./order-charges";
import { isOrderOver, orderDueMinor, type OrderDueFacts } from "./order-due";

/** How the order reaches the buyer: to an address, picked up, or nothing to deliver. */
export type OrderDeliveryMode = "ship" | "pickup" | "none";

export function orderDeliveryMode(order: { shippingMethodKind?: string | null; requiresShipping?: boolean | null }): OrderDeliveryMode {
  if (order.shippingMethodKind === "pickup") return "pickup";
  return order.requiresShipping === false ? "none" : "ship";
}

export interface OrderSummaryRowWords {
  /** The discount word; the discount's name follows it. */
  discount: string;
  delivery: string;
  /** "Delivery · Inside Dhaka". */
  deliveryWith: (method: string) => string;
  pickup: string;
  free: string;
  /** "Gift card •••• 7K2Q", from the masked card. */
  giftCard: (card: string) => string;
  returned: string;
  refunded: string;
}

/** The `returned` row's words, the same on every page, document and message. */
export const RETURNED_NOT_CHARGED_TEXT = { en: "Returned items, not charged", bn: "ফেরত আসা পণ্য, দাম ধরা হয়নি" } as const;
/** The same row on an order that is over: all of its total nobody pays, delivery too. */
export const NOT_CHARGED_TEXT = { en: "Not charged", bn: "নেওয়া হয়নি" } as const;
export const notChargedText = (order: OrderDueFacts, language: "en" | "bn"): string => (isOrderOver(order) ? NOT_CHARGED_TEXT : RETURNED_NOT_CHARGED_TEXT)[language];
/** The `refunded` row's, likewise. */
export const REFUNDED_TEXT = { en: "Refunded", bn: "রিফান্ড করা হয়েছে" } as const;

/**
 * How much of an order's total refunds gave back: the total is what was paid,
 * is due, was never charged for, and this. Money paid beyond the total is no
 * part of it, and a deposit given back that is owed again is due.
 */
export function refundedOfTotalMinor(order: OrderDueFacts & { totalAmountMinor: number; paidAmountMinor: number; balanceDueMinor: number; returnedMinor: number; refundedMinor: number }): number {
  const accountedMinor = order.paidAmountMinor + orderDueMinor(order) + order.returnedMinor;
  return Math.max(0, Math.min(order.refundedMinor, order.totalAmountMinor - accountedMinor));
}

export interface OrderSummaryRowFacts {
  mode: OrderDeliveryMode;
  /** The saved method: a courier option, or the pickup location's name. */
  methodName?: string | null;
  /** Delivery before any delivery discount. */
  shippingMinor: number;
  /** The method's own fee (before a waiver); null when it was not recorded. */
  methodFeeMinor?: number | null;
  /** The order's whole discount, items and delivery. */
  discountMinor: number;
  /** Each discount the order used: what it took off the items and off delivery. */
  discounts: ReadonlyArray<BuyerDiscountLine & { amountMinor: number; shippingAmountMinor: number }>;
  /** The charges apps added to the order: a cash fee, a gift box, a tip. */
  charges?: ReadonlyArray<Pick<OrderCharge, "title" | "amountMinor">>;
  /** The gift cards still paying for the order (store credit is one): last 4 and amount. */
  giftCards: ReadonlyArray<{ last4: string; amountMinor: number }>;
  /** What of the total nobody pays: items that came back before they were paid for, and on an order that is over all that is left. */
  returnedMinor: number;
  /** Of the total, what refunds gave back (`refundedOfTotalMinor`). */
  refundedMinor: number;
}

export interface OrderSummaryRow {
  label: string;
  value: string;
  /** The fee struck through when a waiver or a discount lowered it. */
  struck: string | null;
  /** The discounts that saved on delivery, "" for none. */
  codes: string;
}

interface OrderSummaryRows {
  /** Null when nothing is delivered and nothing was charged for it. */
  delivery: OrderSummaryRow | null;
  /** "Discount · Eid sale (EID10)" rows, then one plain "Discount" for any rest. */
  discounts: OrderSummaryRow[];
  /** Each app charge under its own title, after the discounts (none reaches a charge) and before the tax. */
  charges: OrderSummaryRow[];
  /** One row per card, after the total: gift cards are payment. */
  giftCards: OrderSummaryRow[];
  /** Right after the total, which keeps what was ordered. */
  returned: OrderSummaryRow | null;
  /** Right after it. */
  refunded: OrderSummaryRow | null;
}

export function orderSummaryRows(
  facts: OrderSummaryRowFacts,
  words: OrderSummaryRowWords,
  money: (minor: number) => string,
): OrderSummaryRows {
  const plain = (label: string, value: string): OrderSummaryRow => ({ label, value, struck: null, codes: "" });
  const offDelivery = facts.discounts.reduce((sum, line) => sum + line.shippingAmountMinor, 0);
  const allocated = facts.discounts.reduce((sum, line) => sum + line.amountMinor + line.shippingAmountMinor, 0);
  // Discounts that do not fit the saved totals are one plain row, so the summary always adds up to the total.
  const fits = allocated <= facts.discountMinor && offDelivery <= facts.shippingMinor;
  const discounts = fits ? facts.discounts : [];
  const rest = facts.discountMinor - (fits ? allocated : 0);
  return {
    delivery: deliveryRow(facts, facts.shippingMinor - (fits ? offDelivery : 0),
      discounts.filter((line) => line.shippingAmountMinor > 0).map((line) => line.code ?? line.title).join(", "), words, money),
    discounts: [
      ...discounts.filter((line) => line.amountMinor > 0)
        .map((line) => plain(formatDiscountLineLabel(words.discount, line), `−${money(line.amountMinor)}`)),
      ...(rest > 0 ? [plain(words.discount, `−${money(rest)}`)] : []),
    ],
    charges: orderChargeRows(facts.charges, money).map((charge) => plain(charge.label, charge.value)),
    giftCards: facts.giftCards.map((card) => plain(words.giftCard(`•••• ${card.last4}`), `−${money(card.amountMinor)}`)),
    returned: facts.returnedMinor > 0 ? plain(words.returned, `−${money(facts.returnedMinor)}`) : null,
    refunded: facts.refundedMinor > 0 ? plain(words.refunded, `−${money(facts.refundedMinor)}`) : null,
  };
}

function deliveryRow(
  { mode, methodName, methodFeeMinor, shippingMinor }: OrderSummaryRowFacts,
  charged: number,
  codes: string,
  words: OrderSummaryRowWords,
  money: (minor: number) => string,
): OrderSummaryRow | null {
  const method = methodName?.trim() || "";
  const fee = methodFeeMinor ?? shippingMinor;
  const free = fee <= 0 && charged <= 0;
  if (free && mode === "none" && !method) return null;
  // A free pickup reads "Pickup · <location>", never "Delivery Free": nothing was shipped and nothing waived.
  if (free && mode === "pickup") return { label: words.pickup, value: method, struck: null, codes: "" };
  return {
    label: mode === "pickup"
      ? method ? `${words.pickup} · ${method}` : words.pickup
      : method ? words.deliveryWith(method) : words.delivery,
    value: charged === 0 ? words.free : money(charged),
    struck: charged < fee ? money(fee) : null,
    codes,
  };
}
