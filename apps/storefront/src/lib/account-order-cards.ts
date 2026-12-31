// The account's order cards (Account → Orders): each order's state, date,
// item count, total, a line of what happens next, thumbnails and Buy again,
// in the account's words. The account page draws them for the buyer; the
// theme editor's sample account draws sample orders the same way.
import { pageOrderNumber } from "@/lib/checkout-text";
import type { CustomerOrder } from "@/lib/api/customer-auth";
import {
  accountMoney,
  accountShipmentStatusText,
  formatAccountDate,
  openRequestLabel,
  orderPaymentLine,
} from "@/lib/account-format";
import type { accountCopy } from "@/lib/account-copy";
import { formatCount } from "@/lib/store-time-zone";
import type { ServedGateway } from "@/lib/checkout/gateway-presentation";
import type { getCheckoutLanguagePreset } from "@scalius/shared/checkout-language";
import { orderStatusTone } from "@/lib/account-ui";
import { getProductImageUrl } from "@/lib/product-media";
import { buyerOrderStatusText } from "@/lib/buyer-order-words";
import { boughtItemCount, orderEntries } from "@/lib/order-bundles";
import { expectedDeliveryLine } from "@/lib/expected-delivery";
import { orderIsClosed, orderIsOnItsWay } from "@/lib/order-success-state";
import { mediaGroundOf } from "@scalius/shared/media-variants";

export function accountOrderCards(
  orders: readonly CustomerOrder[],
  copy: ReturnType<typeof accountCopy>,
  checkoutCopy: ReturnType<typeof getCheckoutLanguagePreset>,
  gateways?: readonly ServedGateway[] | null,
) {
  const words = copy.orders;
  return orders.map((order) => {
    // As the buyer bought them: a bundle counts its sets, never each item in it.
    const itemCount = boughtItemCount(order.items);
    // One picture per thing bought: a bundle's first item stands for it.
    const shown = orderEntries(order.items).map((entry) => (entry.kind === "row" ? entry.row : entry.rows[0]!));
    const payment = orderPaymentLine(order, checkoutCopy, gateways);
    const shipment = order.latestShipment;
    const courier = shipment ? shipment.providerName || shipment.courierName : null;
    const request = openRequestLabel(order.openSupportRequestType);
    const needsPayment = payment.state === copy.format.paymentNeedsAttention;
    const closed = orderIsClosed(order.buyerView.status);
    return {
      id: order.id,
      href: `/account/orders/${encodeURIComponent(order.id)}`,
      number: pageOrderNumber(order.orderNumber, order.id),
      // The receipt's, the order page's and the tracker's word: a finished pickup reads "Picked up".
      status: buyerOrderStatusText(order.buyerView.status, checkoutCopy),
      tone: orderStatusTone(order.buyerView.status),
      request,
      date: formatAccountDate(order.createdAt, { time: false }),
      items: words.items(formatCount(itemCount), itemCount === 1),
      total: accountMoney(order.totalAmount, order.currencyCode),
      detail: needsPayment
        ? { text: payment.state, warn: true }
        : shipment
          ? { text: [courier, accountShipmentStatusText(shipment.status)].filter(Boolean).join(" · "), warn: false }
          // Handed over, nothing is "due on delivery" any more, whether or not the shop has booked the cash yet.
          : { text: closed && order.buyerView.cashDue ? payment.method : `${payment.method} · ${payment.state}`, warn: false },
      // Why a buyer opens this page: where is it?
      expected: !needsPayment && orderIsOnItsWay(order) ? expectedDeliveryLine(order) : "",
      thumbs: shown.slice(0, 4).map((item) => ({ src: getProductImageUrl(item.productImage, 160), ground: mediaGroundOf(item.productImage) ?? undefined, alt: item.productName ?? "" })),
      more: Math.max(0, shown.length - 4),
      // Once it is over, Buy again reads the order's lines whole (inputs and their surcharges) before they go back; until
      // then the order itself is what the buyer wants.
      buyAgain: closed ? order.id : null,
    };
  });
}

export type AccountOrderCard = ReturnType<typeof accountOrderCards>[number];
