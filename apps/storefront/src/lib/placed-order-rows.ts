// A placed order's delivery, discount and gift card rows in the page's words,
// for the receipt and the account order: the rows the order emails print too
// (`orderSummaryRows`).
import { accountCopy } from "@/lib/account-copy";
import { checkoutText } from "@/lib/checkout-text";
import type { OrderReceiptDiscount } from "@/lib/api/types";
import { giftCardCheckoutCopy } from "@/lib/checkout/gift-cards";
import { readReceiptGiftCardTenders } from "@/lib/order-success-state";
import type { CheckoutLanguageData } from "@scalius/shared/checkout-language";
import { orderDeliveryMode, orderSummaryRows, type OrderSummaryRowFacts } from "@scalius/shared/order-summary-rows";

export function placedOrderRows(
  order: {
    giftCardTenders?: unknown;
    shippingMethodKind?: string | null;
    requiresShipping?: boolean | null;
    shippingMethodName?: string | null;
    shippingMethodBaseAmountMinor?: number | null;
    returnedNotCharged?: number;
    refundedAmount?: number;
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
    returned: accountCopy().order.returnedNotCharged,
    refunded: accountCopy().order.refunded,
  }, money);
}
