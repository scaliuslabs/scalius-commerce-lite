// What the receipt's cards show (components/order/ReceiptCards.astro), from
// one order: its totals in the order's saved money, its delivery, its lines
// grouped as they are handed over, and the words for each. One derivation for
// the receipt page and the theme editor's sample receipt, so the sample shows
// exactly what a buyer's receipt does with the same theme.
import type { ServedGateway } from "@/lib/checkout/gateway-presentation";
import { checkoutText, pageOrderNumber, pagePhone } from "@/lib/checkout-text";
import { formatOrderPlaces } from "@/lib/account-format";
import type { CheckoutLanguageData, getOrderReceipt } from "@/lib/api";
import { formatMoney } from "@/lib/currency";
import { deliveryMethodNote } from "@/lib/delivery-promise";
import { placedOrderRows } from "@/lib/placed-order-rows";
import { orderShowsLineDiscounts } from "@/lib/order-line-discounts";
import {
  groupOrderLines,
  resolveOrderDeliveryBlock,
  showsOrderLineGroupHeadings,
} from "@/lib/order-line-groups";
import {
  getOrderPaymentPresentation,
  getOrderSuccessViewState,
} from "@/lib/order-success-state";
import { formatOrderReceiptDate, formatOrderReceiptDay } from "@/lib/order-success-localization";
import { formatCount, pageLanguage, storeRegion } from "@/lib/store-time-zone";
import { checkoutLanguageBaseCode } from "@scalius/shared/checkout-language-format";
import { presentCheckoutAttributes } from "@scalius/shared/plugins/checkout-attribute-text";
import { fromMinor } from "@scalius/shared/money";
import { resolveSavedOrderLineMoney, resolveSavedOrderMoneySummary } from "@scalius/shared/order-money-presentation";
import { readAddOnRows } from "@scalius/shared/add-on-totals";
import { addOnDocumentRows } from "@scalius/shared/add-on-document";

/** An order as the receipt read returns it. */
export type ReceiptOrder = NonNullable<Awaited<ReturnType<typeof getOrderReceipt>>>;
/** The receipt's state (placed, paid, pending...) and its badges. */
export type ReceiptSuccessView = ReturnType<typeof getOrderSuccessViewState>;

export interface OrderReceiptViewInput {
  order: ReceiptOrder;
  copy: CheckoutLanguageData["languageData"];
  /** The checkout language's code (dates, digits and places in its language). */
  languageCode: string;
  /** The store's currency when the order saved none. */
  configuredCurrencyCode: string;
  /** The store's methods: an app's reads by its own name. */
  gateways?: readonly ServedGateway[] | null;
}

export function orderReceiptView({ order, copy, languageCode, configuredCurrencyCode, gateways }: OrderReceiptViewInput) {
  const orderLineGroups = groupOrderLines(order.items || [], order, copy);
  const showOrderLineGroupHeadings = showsOrderLineGroupHeadings(orderLineGroups);
  const deliveryBlock = resolveOrderDeliveryBlock(order, copy);
  // How the order is paid, and the words for what is left.
  const receiptPayment = getOrderPaymentPresentation(order, copy, gateways);
  // The API sends only a balance the buyer owes (none on a closed order).
  const visibleBalanceDue = receiptPayment.balanceDue;
  const savedMoneySummary = resolveSavedOrderMoneySummary(order);
  const receiptCurrencyCode = savedMoneySummary?.currencyCode ?? configuredCurrencyCode;
  const formatReceiptAmount = (amount: number) => formatMoney(amount, { code: receiptCurrencyCode });
  // Major units from the saved minor-unit snapshot when complete; legacy decimals otherwise.
  const toMajor = (amountMinor: number) => fromMinor(amountMinor, savedMoneySummary?.decimalPlaces ?? 0);
  const formatReceiptMinor = (amountMinor: number) => formatReceiptAmount(toMajor(amountMinor));
  const receiptMoney = savedMoneySummary
    ? {
        subtotal: toMajor(savedMoneySummary.subtotalMinor),
        shipping: toMajor(savedMoneySummary.shippingMinor),
        discount: toMajor(savedMoneySummary.discountMinor),
        tax: toMajor(savedMoneySummary.taxMinor),
        total: toMajor(savedMoneySummary.totalMinor),
      }
    : {
        subtotal: order.totalAmount - order.shippingCharge + (order.discountAmount ?? 0),
        shipping: order.shippingCharge,
        discount: order.discountAmount ?? 0,
        tax: 0,
        total: order.totalAmount,
      };
  // The apps' add-ons as their own rows: the server's, from the order's real lines (the page folds nothing).
  // (`addOns` is read untyped: the receipt's hand-written type does not name it yet.)
  // The same rows and words as the account order, the order emails and the invoice (`addOnDocumentRows`),
  // each with the app's detail lines it opens to (lib/add-on-row.ts draws them).
  const receiptAddOns = savedMoneySummary ? addOnDocumentRows(savedMoneySummary.subtotalMinor, readAddOnRows((order as { addOns?: unknown }).addOns), {
    money: formatReceiptMinor,
    language: languageCode,
    // The amounts the receipt prints for its rows (ReceiptCard's `resolveSavedOrderLineMoney`).
    lines: (order.items || []).map((item) => ({ grossSubtotalMinor: resolveSavedOrderLineMoney(item, savedMoneySummary)?.grossSubtotalMinor ?? null, addOns: (item as { addOns?: unknown }).addOns })),
  }) : null;
  const receiptAddOnRows = receiptAddOns?.rows ?? [];
  const receiptItemsSubtotal = receiptAddOns && receiptAddOnRows.length > 0 ? toMajor(receiptAddOns.itemsSubtotalMinor) : receiptMoney.subtotal;
  const decimalPlaces = order.currencyDecimalPlaces;
  const receiptRows = placedOrderRows(order, {
    shippingMinor: savedMoneySummary?.shippingMinor ?? Math.round(receiptMoney.shipping * 10 ** decimalPlaces),
    discountMinor: savedMoneySummary?.discountMinor ?? Math.round(receiptMoney.discount * 10 ** decimalPlaces),
    discounts: order.discounts,
    decimalPlaces,
  }, copy, (amountMinor) => formatReceiptAmount(fromMinor(amountMinor, decimalPlaces)));
  // An order-level promotion is one line in the totals, never an "Item discount" on each line.
  const showsLineDiscounts = orderShowsLineDiscounts(order.discounts);
  // Nothing to deliver and nothing charged: no delivery row and no "method not recorded" note.
  const receiptDeliveryDetails = !receiptRows.delivery
    ? ""
    : order.shippingMethodName
    ? [
        deliveryMethodNote({ description: order.shippingMethodDescription, expectedDelivery: order.expectedDelivery }),
        order.shippingFeeWaived && savedMoneySummary && order.shippingMethodBaseAmountMinor != null
          ? checkoutText(copy.orderReceiptFeeWaivedText, {
              fee: formatReceiptMinor(order.shippingMethodBaseAmountMinor),
            })
          : null,
      ].filter(Boolean).join(" · ")
    : copy.orderReceiptDeliveryNotRecordedText;
  const deliveryLocality = deliveryBlock?.mode === "ship"
    ? order.shippingCountryCode && order.shippingCountryCode !== "BD"
      // Another country's places, then the country (MARKETS-DESIGN D7).
      ? formatOrderPlaces(order, checkoutLanguageBaseCode(languageCode))
      : [order.areaName || order.area, order.zoneName || order.zone, order.cityName || order.city]
        .filter((value): value is string => Boolean(value))
        .join(", ")
    : "";
  const orderPlacedAt = formatOrderReceiptDate(order.createdAt);
  // An invoice still owed: "Payment due by 19 November 2026 (30 days to pay)", or that it was due.
  const receiptPaymentTerms = order.paymentTerms && order.balanceDue > 0
    ? checkoutText(order.paymentTerms.overdue ? copy.invoiceOverdueText : copy.invoiceDueText, {
        date: formatOrderReceiptDay(order.paymentTerms.dueAt) ?? "",
        days: formatCount(order.paymentTerms.days),
      })
    : null;
  // The receipt's numbers in its language's digits, wherever it renders (the theme preview's sample too).
  const digitsLanguage = checkoutLanguageBaseCode(languageCode);
  const orderNumber = pageOrderNumber(order.orderNumber, order.id);
  // The buyer reads the phone in the page's digits; a tel: link would keep it Latin (fieldPhone).
  const customerPhone = order.customerPhone ? pagePhone(order.customerPhone) : null;
  const quantityText = (quantity: number) => formatCount(quantity);
  // The apps' answers the buyer gave (a delivery day and window), under the apps' words, in the receipt's language.
  const appAnswers = presentCheckoutAttributes(order.appAnswers ?? {}, order.attributeApps ?? [], {
    locale: digitsLanguage, defaultLocale: digitsLanguage, words: copy, numbers: { language: pageLanguage(), region: storeRegion() },
  });
  return {
    appAnswers,
    customerPhone,
    quantityText,
    orderLineGroups,
    showOrderLineGroupHeadings,
    deliveryBlock,
    visibleBalanceDue,
    receiptPayment,
    savedMoneySummary,
    receiptCurrencyCode,
    formatReceiptAmount,
    formatReceiptMinor,
    receiptMoney,
    receiptAddOnRows,
    receiptItemsSubtotal,
    receiptRows,
    showsLineDiscounts,
    receiptDeliveryDetails,
    deliveryLocality,
    orderPlacedAt,
    receiptPaymentTerms,
    orderNumber,
  };
}

export type OrderReceiptView = ReturnType<typeof orderReceiptView>;
