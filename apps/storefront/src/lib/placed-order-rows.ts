// A placed order's delivery, discount and gift card rows in the page's words,
// for the receipt and the account order: the rows the order emails print too
// (`orderSummaryRows`).
import { accountCopy, type AccountCopy } from "@/lib/account-copy";
import { checkoutText } from "@/lib/checkout-text";
import type { OrderReceiptDiscount } from "@/lib/api/types";
import { giftCardCheckoutCopy } from "@/lib/checkout/gift-cards";
import { readReceiptGiftCardTenders } from "@/lib/order-success-state";
import type { CheckoutLanguageData } from "@scalius/shared/checkout-language";
import { isOrderOver } from "@scalius/shared/order-due";
import { orderDeliveryMode, orderSummaryRows, type OrderSummaryRowFacts } from "@scalius/shared/order-summary-rows";

/** The row under a placed order's total for what of it nobody pays: items that came back unpaid, or all that is left once the order is over. */
export const notChargedLabel = (order: Parameters<typeof isOrderOver>[0], copy: AccountCopy = accountCopy()) =>
  isOrderOver(order) ? copy.order.notCharged : copy.order.returnedNotCharged;

export function placedOrderRows(
  order: Parameters<typeof isOrderOver>[0] & {
    giftCardTenders?: unknown;
    shippingMethodKind?: string | null;
    requiresShipping?: boolean | null;
    shippingMethodName?: string | null;
    shippingMethodBaseAmountMinor?: number | null;
    returnedNotCharged?: number;
    refundedAmount?: number;
    charges?: OrderSummaryRowFacts["charges"];
  },
  /** Discounts and gift cards come in major units; `money` takes the order's minor units. */
  saved: Pick<OrderSummaryRowFacts, "shippingMinor" | "discountMinor"> & {
    discounts: readonly OrderReceiptDiscount[] | null | undefined;
    decimalPlaces: number;
  },
  copy: CheckoutLanguageData,
  money: (minor: number) => string,
) {
  const minor = (major: number) => Math.round(major * 10 ** saved.decimalPlaces);
  return orderSummaryRows({
    mode: orderDeliveryMode(order),
    methodName: order.shippingMethodName,
    shippingMinor: saved.shippingMinor,
    methodFeeMinor: order.shippingMethodBaseAmountMinor,
    discountMinor: saved.discountMinor,
    discounts: (saved.discounts ?? []).map((line) => ({
      title: line.title,
      code: line.code,
      appId: line.appId,
      amountMinor: minor(line.amount),
      shippingAmountMinor: minor(line.shippingAmount),
    })),
    charges: order.charges,
    giftCards: readReceiptGiftCardTenders(order).map((card) => ({ last4: card.last4, amountMinor: minor(card.amount) })),
    returnedMinor: minor(order.returnedNotCharged ?? 0),
    refundedMinor: minor(order.refundedAmount ?? 0),
  }, {
    discount: copy.discountText,
    delivery: copy.orderReceiptDeliveryText,
    deliveryWith: (method) => checkoutText(copy.orderReceiptDeliveryWithMethodText, { method }),
    pickup: copy.orderPickupHeadingText,
    free: copy.freeText,
    giftCard: (card) => checkoutText(giftCardCheckoutCopy(copy).giftCardLineText, { card }),
    returned: notChargedLabel(order),
    refunded: accountCopy().order.refunded,
  }, money);
}
