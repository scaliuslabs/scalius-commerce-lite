// What an edit comes to, in words before figures: who owes whom, how it is
// paid, what changes of the money, and what to know before saving. Pure.
import type { CashCollectionPoint } from "@scalius/shared/order-payment-methods";
import type { OrderEditMessageKey } from "~/i18n/order-edit";
import type { EditQuote } from "./edit-draft";

export interface OutcomeWords { t: (key: OrderEditMessageKey, vars?: Record<string, string | number>) => string; money: (minor: number) => string }
export interface Outcome {
  title: string;
  detail: string | null;
  /** The detail once it is saved: the next step is then a button. */
  after: string | null;
  /** What staff do next, on the order. */
  next: "refund" | "paymentLink" | null;
}

export function editOutcome(quote: EditQuote, point: CashCollectionPoint, { t, money }: OutcomeWords): Outcome {
  const { due, giveBack } = quote.money;
  // "The customer owes ৳320 more: ৳710 in all" are two amounts; where all of it is new it is said once.
  const said = due.beforeMinor === 0 && giveBack.afterMinor === 0;
  const way = quote.dueBy === "cash_on_delivery" ? point : quote.dueBy === "invoice" ? "invoice" : null;
  const how = way ? said ? t(`it.${way}`) : t(`how.${way}`, { amount: money(due.afterMinor) })
    : quote.dueBy === "payment_link" && !said ? t("how.link", { amount: money(due.afterMinor) }) : null;
  if (!quote.changed) {
    return {
      title: t("none"), next: null, after: null,
      detail: due.beforeMinor > 0 ? t("noneOwed", { amount: money(due.beforeMinor) }) : giveBack.beforeMinor > 0 ? t("noneBack", { amount: money(giveBack.beforeMinor) }) : t("nonePaid"),
    };
  }
  if (giveBack.afterMinor > 0) {
    return { title: t("giveBack", { amount: money(giveBack.afterMinor) }), detail: [how, t("how.refund")].filter(Boolean).join(" "), after: how, next: "refund" };
  }
  const moved = due.afterMinor - due.beforeMinor;
  const title = due.afterMinor === 0 ? t(due.beforeMinor > 0 || moved !== 0 ? "nothingDue" : "same")
    : moved === 0 ? t("same")
      : due.beforeMinor === 0 ? t("owesNow", { amount: money(due.afterMinor) })
        : moved > 0 ? t("owesMore", { amount: money(moved) }) : t("owesLess", { amount: money(-moved) });
  return quote.dueBy === "payment_link"
    ? { title, detail: [how, t("how.sendLink")].filter(Boolean).join(" "), after: how, next: "paymentLink" }
    : { title, detail: how, after: how, next: null };
}

export interface MoneyRow { key: string; label: string; beforeMinor: number; afterMinor: number; minus?: boolean; strong?: boolean }

/**
 * The rows of the money that move, and the total always. The total still counts
 * units a refund took off, so what was refunded stands under it: the rows then
 * add up to what is owed or to give back.
 */
export function moneyRows(quote: EditQuote, taxLabel: string, refundedMinor: number, { t }: OutcomeWords): MoneyRow[] {
  const { money } = quote;
  const moves = (row: MoneyRow) => row.beforeMinor !== row.afterMinor;
  return [
    ...[
      { key: "items", label: t("itemsPrice"), ...money.subtotal },
      ...quote.discounts.map((discount, index) => ({
        key: `discount-${index}`, minus: true, label: discount.source === "staff" ? t("discount") : t("discountNamed", { name: discount.code ?? discount.title ?? "" }),
        beforeMinor: discount.items.beforeMinor + discount.delivery.beforeMinor, afterMinor: discount.items.afterMinor + discount.delivery.afterMinor,
      })),
      { key: "delivery", label: t("delivery"), ...money.delivery },
      { key: "tax", label: taxLabel || t("tax"), ...money.tax },
    ].filter(moves),
    { key: "total", label: t("total"), strong: true, ...money.total },
    ...(refundedMinor > 0 ? [{ key: "refunded", label: t("refunded"), minus: true, beforeMinor: refundedMinor, afterMinor: refundedMinor }] : []),
    ...(money.paid.afterMinor > 0 ? [{ key: "paid", label: t(refundedMinor > 0 ? "paidNet" : "paid"), ...money.paid }] : []),
    // Of an order nobody paid yet, what is owed is the total: said once.
    ...[...(money.due.beforeMinor === money.total.beforeMinor && money.due.afterMinor === money.total.afterMinor ? [] : [{ key: "due", label: t("due"), strong: true, ...money.due }]), { key: "giveBack", label: t("toGiveBack"), strong: true, ...money.giveBack }].filter((row) => row.beforeMinor + row.afterMinor > 0 && quote.changed),
  ];
}

/** What to know before saving, a sentence each, the money first. `nameOf` names a line of the order. */
export function editWarnings(quote: EditQuote, nameOf: (orderItemId: string) => string, list: (names: string[]) => string, { t, money }: OutcomeWords): string[] {
  const items = (ids: readonly string[] | undefined) => list([...new Set((ids ?? []).map(nameOf))]);
  const more = quote.lines.some((line) => line.moreOfOrderItemId !== null), added = quote.lines.some((line) => line.addIndex !== null);
  const covers = quote.discounts.filter((discount) => discount.source !== "staff" && discount.items.afterMinor > 0).map((discount) => discount.code ?? discount.title ?? "");
  // A code is named as staff and the customer type it, here as in the money.
  const discountNamed = (title: string | null | undefined) => quote.discounts.find((discount) => discount.title === title)?.code ?? title ?? "";
  const said = quote.warnings.flatMap((warning): string[] => {
    switch (warning.code) {
      case "courier_told": {
        const courier = warning.courierName || t("warn.rider"), due = money(warning.dueMinor ?? 0);
        return [warning.amountMinor === undefined ? t("warn.courierUnsaid", { courier, due }) : t("warn.courier", { courier, due, told: money(warning.amountMinor) })];
      }
      case "deposit":
        // Part of a paid deposit goes back: that is said already. One still to pay is never more than the order.
        return warning.paid && quote.money.giveBack.afterMinor > 0 ? []
          : [t(warning.paid ? "warn.depositPaid" : "warn.depositAsked", { amount: money(Math.min(warning.amountMinor ?? 0, warning.paid ? Infinity : quote.money.total.afterMinor)) })];
      case "discount_kept": return [t("warn.discountKept", { name: discountNamed(warning.title) })];
      case "gift_kept": return [t("warn.giftKept", { items: items(warning.orderItemIds) })];
      case "bundle_changed": return [t("warn.bundleChanged", { name: warning.title ?? "" })];
      case "charge_kept": return [t("warn.chargeKept", { name: warning.title ?? "", amount: money(warning.amountMinor ?? 0) })];
      case "app_answers_kept": return [t("warn.answersKept", { items: items(warning.orderItemIds) })];
      case "message_lost": return [t("warn.messageLost", { items: items(warning.orderItemIds) })];
      case "payment_page_closes": return [t("warn.paymentPage")];
      case "nothing_left_to_send": return warning.status === "shipped" || warning.status === "delivered" || warning.status === "returned" ? [t(`warn.becomes.${warning.status}`)] : [];
      case "nothing_ships": return [t("warn.nothingShips")];
    }
  });
  const notCovered = covers.length === 0 ? [] : [...(added ? [t("warn.codeNotOnNew", { name: list(covers) })] : []), ...(more ? [t("warn.codeNotOnMore", { name: list(covers) })] : [])];
  return [...new Set([...said, ...notCovered])];
}
