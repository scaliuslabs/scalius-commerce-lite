import type { ServedGateway } from "./checkout/gateway-presentation";
import { checkoutText, pageOrderNumber } from "@/lib/checkout-text";
import type { OrderItem, OrderReceipt } from "./api/types";
import {
  formatOrderSuccessPaymentMethod as formatGatewayPaymentMethod,
  RECORDED_PAYMENT_METHOD,
} from "./order-success-localization";
import {
  buyerOrderBadgeClass,
  buyerOrderStatusText,
  buyerPaymentBadgeClass,
  buyerPaymentRefusalText,
  buyerPaymentText,
} from "./buyer-order-words";
import type { BuyerOrderDetailView, BuyerOrderKind, BuyerOrderStatusWord, BuyerOrderView } from "@scalius/shared/buyer-order-view";
import type { CheckoutLanguageData } from "@scalius/shared/checkout-language";

import { baseLanguage, numberLocale } from "@scalius/shared/locale-format";
import { formatUnitRange } from "@scalius/shared/locale-words";
import { expectedDeliveryLine } from "./expected-delivery";
import { readDeliveryDuration } from "@scalius/shared/delivery-promise";
import { storefrontLanguage } from "./storefront-language";
import { pageLanguage, storeRegion } from "./store-time-zone";
import { isPaymentMethodIdShape } from "./payment-method-id";
import { orderPaymentKind } from "@scalius/shared/order-payment-methods";
import { fromMinor } from "@scalius/shared/money";
import { goodsUnitMinor } from "@scalius/shared/goods-value";
import { orderDeliveryMode } from "@scalius/shared/order-summary-rows";
import type { OrderFulfilmentView } from "./order-line-groups";
import { giftCardCheckoutCopy } from "./checkout/gift-cards";


/** `orders.payment_method` of an order its gift cards paid in full (Wave B §4.3). */
const GIFT_CARD_PAYMENT_METHOD = "gift_card";

/** One gift card that paid part of the order, as the receipt shows it (never a code). */
export interface ReceiptGiftCardTender {
  last4: string;
  amount: number;
}

/**
 * A receipt or account order, which may carry `giftCardTenders` (read
 * defensively: the field is optional and older payloads lack it).
 */
export type OrderGiftCardFacts = object;

/** The gift cards that paid part of the order (succeeded tenders only); malformed entries are skipped. */
export function readReceiptGiftCardTenders(order: OrderGiftCardFacts): ReceiptGiftCardTender[] {
  const tenders = (order as { giftCardTenders?: unknown }).giftCardTenders;
  if (!Array.isArray(tenders)) return [];
  return tenders.slice(0, 10).flatMap((tender: unknown) => {
    if (typeof tender !== "object" || tender === null) return [];
    const { last4, amount } = tender as { last4?: unknown; amount?: unknown };
    return typeof last4 === "string" && /^[0-9A-Z]{4}$/.test(last4) &&
      typeof amount === "number" && Number.isFinite(amount) && amount > 0
      ? [{ last4, amount }]
      : [];
  });
}

/**
 * How the order is paid: "Gift card" when the cards paid everything, the
 * remainder method after "Gift card + " when they paid part, else the method.
 */
export function formatOrderSuccessPaymentMethod(
  value: string | null | undefined,
  copy: CheckoutLanguageData,
  order: OrderGiftCardFacts & { shippingMethodKind?: string | null; requiresShipping?: boolean | null; buyerView?: Partial<Pick<BuyerOrderView, "cashDue">> } = {},
  /** The store's checkout gateways: an app wallet reads by their checkout name. */
  gateways?: readonly ServedGateway[] | null,
): string {
  const giftCard = giftCardCheckoutCopy(copy).giftCardTitleText;
  if (normalize(value) === GIFT_CARD_PAYMENT_METHOD) return giftCard;
  // Cash reads "Pay at pickup" / "Pay on service" from the order's delivery facts.
  const method = formatGatewayPaymentMethod(value, copy, order, gateways);
  // An advance paid online, the rest in cash: "bKash + Cash on delivery".
  const cash = order.buyerView?.cashDue && normalize(value) !== "cod" ? [formatGatewayPaymentMethod("cod", copy, order, gateways)] : [];
  return [...(readReceiptGiftCardTenders(order).length > 0 ? [giftCard] : []), method, ...cash].join(" + ");
}

/** What a hosted payment's return (or a payment that could not start) says in `result`. */
const FAILED_PAYMENT_RESULTS = new Set(["failed", "cancelled"]);

/** The return says the payment failed or was cancelled. */
function isFailedPaymentResult(result: string | null | undefined): boolean {
  return FAILED_PAYMENT_RESULTS.has(normalize(result));
}
export type OrderSuccessStateKind = BuyerOrderKind;

export interface OrderSuccessViewState {
  kind: OrderSuccessStateKind;
  shouldFinalizeClientSide: boolean;
  title: string;
  message: string;
  orderStatusLabel: string;
  paymentStatusLabel: string;
  orderBadgeClass: string;
  paymentBadgeClass: string;
}

export interface PurchaseTrackingPayload {
  order: {
    id: string;
    totalAmount: number;
  };
  items: Array<{
    productId: string;
    variantId: string | null;
    quantity: number;
    price: number;
  }>;
}

function normalize(value: string | null | undefined): string {
  return (value ?? "").trim().toLowerCase();
}

/** An online gateway: a built-in one or an app's `<plugin id>:<provider id>`. */
function isOnlineMethod(paymentMethod: string | null | undefined): boolean {
  const method = normalize(paymentMethod);
  const kind = orderPaymentKind(method);
  return kind === "online" || (kind === null && isPaymentMethodIdShape(method));
}

/**
 * Paid before anything is handed over: an online gateway (a built-in id or an
 * app's `<plugin id>:<provider id>`), entirely by gift card, or as it was placed.
 */
function isPrepaidPaymentMethod(paymentMethod: string | null | undefined): boolean {
  const method = normalize(paymentMethod);
  const kind = orderPaymentKind(method);
  return isOnlineMethod(method) || kind === "gift_card" || kind === "none" || kind === "paid_to_store";
}

type OrderDeliveryFacts = Partial<Pick<OrderFulfilmentView, "requiresShipping" | "shippingMethodKind">>;

/**
 * What a cash-on-delivery balance is due on: the delivery, the pickup at the
 * counter, or the service (Wave A checkout rules).
 */
export function codDueText(order: OrderDeliveryFacts, copy: CheckoutLanguageData): string {
  const mode = orderDeliveryMode(order);
  return mode === "pickup" ? copy.dueAtPickupText : mode === "none" ? copy.dueAtServiceText : copy.dueOnDeliveryText;
}

/** The order facts the payment words and balance read: the server's view, the method and what is owed. */
type OrderPaymentFacts = Pick<OrderReceipt, "paymentMethod" | "balanceDue">
  & { buyerView: Pick<BuyerOrderView, "payment"> & Partial<Pick<BuyerOrderView, "cashDue">> }
  & OrderDeliveryFacts
  & OrderGiftCardFacts;

/**
 * How the order is paid, in the page's words: the server's payment word
 * (`orderPaymentWord`), the method, any gift cards and what is still owed
 * (the API sends only a balance the buyer owes: none on a closed order).
 */
export function getOrderPaymentPresentation(order: OrderPaymentFacts, copy: CheckoutLanguageData, gateways?: readonly ServedGateway[] | null) {
  const giftCardTenders = readReceiptGiftCardTenders(order);
  const word = order.buyerView.payment;
  return {
    word,
    statusLabel: buyerPaymentText(word, copy),
    badgeClass: buyerPaymentBadgeClass(word),
    methodLabel: formatOrderSuccessPaymentMethod(order.paymentMethod, copy, order, gateways),
    giftCardTenders,
    balanceDue: Math.max(0, Number(order.balanceDue) || 0),
    // In cash where it is handed over, a cash order's as the rest of an advance.
    balanceLabel: order.buyerView.cashDue
      ? codDueText(order, copy)
      : giftCardTenders.length > 0
        ? giftCardCheckoutCopy(copy).amountDueText
        : copy.orderReceiptBalanceDueText,
  };
}

type ReceiptViewOrder = Pick<OrderReceipt, "id" | "orderNumber" | "paymentMethod" | "balanceDue">
  & { buyerView: BuyerOrderDetailView; paymentRecovery?: Pick<NonNullable<OrderReceipt["paymentRecovery"]>, "refusal"> | null }
  & OrderDeliveryFacts
  & OrderGiftCardFacts;

/** The receipt's heading and badges, worded from the server's view of the order. */
export function getOrderSuccessViewState(
  order: ReceiptViewOrder,
  copy: CheckoutLanguageData,
  callbackResult?: string | null,
): OrderSuccessViewState {
  const view = order.buyerView;
  const payment = getOrderPaymentPresentation(order, copy);
  // The order still waits for an online payment and the return says it
  // failed (or never started): that is known, so the page says it and offers
  // a retry instead of "pending". Anything the store recorded wins: a paid,
  // failed or closed order reads from its own state whatever the URL says.
  const failedReturn = view.kind === "payment_pending" && isOnlineMethod(order.paymentMethod) && isFailedPaymentResult(callbackResult);
  const kind: OrderSuccessStateKind = failedReturn ? "payment_issue" : view.kind;
  // No payment would start: the page says why, in the refusal's own words, instead of inviting one.
  const refusal = view.paymentAction === "retry" ? null : buyerPaymentRefusalText(order.paymentRecovery?.refusal);
  // Copy templates already carry the "#": "We received order #{orderId}."
  const orderId = pageOrderNumber(order.orderNumber, order.id).slice(1);
  const badges = {
    orderStatusLabel: buyerOrderStatusText(view.status, copy),
    paymentStatusLabel: payment.statusLabel,
    orderBadgeClass: buyerOrderBadgeClass({ kind, status: view.status }),
    paymentBadgeClass: payment.badgeClass,
  };
  if (kind === "checkout_expired") {
    return {
      kind,
      shouldFinalizeClientSide: false,
      title: copy.orderReceiptPaymentIssueTitleText,
      message: buyerPaymentRefusalText("checkout_expired")!,
      ...badges,
    };
  }

  if (kind === "payment_issue") {
    return {
      kind,
      shouldFinalizeClientSide: false,
      title: failedReturn || view.payment === "failed" ? copy.orderReceiptPaymentFailedTitleText : copy.orderReceiptPaymentIssueTitleText,
      // A payment that failed says so, and what the buyer can do: try again, or why that is not possible.
      message: refusal ?? checkoutText(
        view.paymentAction === "retry" ? copy.orderReceiptPaymentFailedMessageText : copy.orderReceiptPaymentIssueMessageText,
        { orderId },
      ),
      ...badges,
    };
  }

  if (kind === "payment_pending") {
    return {
      kind,
      shouldFinalizeClientSide: false,
      title: copy.orderReceiptPaymentPendingTitleText,
      message: checkoutText(copy.orderReceiptPaymentPendingMessageText, { orderId }),
      ...badges,
    };
  }

  if (kind === "order_updated") {
    const updatedCopy: Partial<Record<BuyerOrderStatusWord | "partially_refunded", { title: string; message: string }>> = {
      confirmed: { title: copy.orderReceiptConfirmedTitleText, message: copy.orderReceiptConfirmedMessageText },
      shipped: { title: copy.orderReceiptShippedTitleText, message: copy.orderReceiptShippedMessageText },
      delivered: { title: copy.orderReceiptDeliveredTitleText, message: copy.orderReceiptDeliveredMessageText },
      // Worded for the pickup or the service by withOrderCompletionWording.
      picked_up: { title: copy.orderReceiptDeliveredTitleText, message: copy.orderReceiptDeliveredMessageText },
      completed: { title: copy.orderReceiptDeliveredTitleText, message: copy.orderReceiptDeliveredMessageText },
      cancelled: { title: copy.orderReceiptCancelledTitleText, message: copy.orderReceiptCancelledMessageText },
      refunded: { title: copy.orderReceiptRefundedTitleText, message: copy.orderReceiptRefundedMessageText },
      returned: { title: copy.orderReceiptReturnedTitleText, message: copy.orderReceiptReturnedMessageText },
      partially_refunded: {
        title: copy.orderReceiptPartiallyRefundedTitleText,
        message: copy.orderReceiptPartiallyRefundedMessageText,
      },
    };
    // Money given back on an order still open reads as the refund; a closed order reads as what closed it.
    const refundedOpenOrder = (view.payment === "refunded" || view.payment === "partially_refunded")
      && !CLOSED_STATUS_WORDS.has(view.status);
    const stateCopy = (refundedOpenOrder ? updatedCopy[view.payment as "refunded" | "partially_refunded"] : updatedCopy[view.status])
      ?? { title: copy.orderReceiptUpdatedTitleText, message: copy.orderReceiptUpdatedMessageText };

    return {
      kind,
      shouldFinalizeClientSide: false,
      title: stateCopy.title,
      message: checkoutText(stateCopy.message, { orderId }),
      ...badges,
    };
  }

  return {
    kind,
    shouldFinalizeClientSide: true,
    title: copy.orderReceiptPlacedTitleText,
    message: checkoutText(copy.orderReceiptPlacedMessageText, { orderId }),
    ...badges,
  };
}

const CLOSED_STATUS_WORDS = new Set<BuyerOrderStatusWord>(["cancelled", "returned", "refunded"]);

/**
 * A receipt opened by tracking (`view=status`), or reopened after the store
 * moved the order on, is a status page. The confirmation right after
 * checkout or a payment return stays a confirmation.
 */
export function isOrderStatusView(
  kind: OrderSuccessStateKind,
  opened: { requestedView: string | null; freshCheckout: boolean },
): boolean {
  if (opened.requestedView === "status") return true;
  return kind === "order_updated" && !opened.freshCheckout;
}

/**
 * The merchant's duration in the page's language: an English "1–2 days" on a
 * Bangla receipt reads "১–২ দিন" (the suggested delivery zones write English),
 * so the sentence around it never mixes languages. A duration already in the
 * page's words, or a business-day count (no CLDR unit), stays as written.
 */
export function localizedDeliveryEstimate(description: string, language: string, region?: string | null): string | null {
  const said = readDeliveryDuration(description);
  if (!said) return null;
  if (!said.english || said.workingDays || baseLanguage(language) === "en") return said.text;
  return formatUnitRange(said.from, said.to, said.unit, numberLocale(language, region), { unitDisplay: "long" });
}

/**
 * Shopify's "what happens next" for a just-placed order. The delivery estimate
 * comes only from the chosen delivery method's own description.
 */
type ReceiptLineFacts = Pick<OrderItem, "quantity" | "fulfillmentType" | "fulfilledQuantity" | "fulfillableQuantity">;

/**
 * A downloadable line whose files and keys are still being prepared: the
 * payment has settled and fulfilment runs in the background, so the receipt
 * says so and checks back instead of looking finished.
 */
export function isDigitalLinePreparing(
  line: ReceiptLineFacts,
  order: Pick<OrderReceipt, "status" | "paymentStatus"> & { balanceDue?: number | null },
): boolean {
  if (line.fulfillmentType !== "digital") return false;
  if ((line.fulfillableQuantity ?? line.quantity - (line.fulfilledQuantity ?? 0)) <= 0) return false;
  if (["cancelled", "returned", "refunded"].includes(normalize(order.status))) return false;
  return normalize(order.paymentStatus) === "paid" || order.balanceDue === 0;
}

/** Handed over, or never to be: no day to expect and no sum to have ready. */
const HANDED_OVER_WORDS: ReadonlySet<BuyerOrderStatusWord> = new Set<BuyerOrderStatusWord>(["delivered", "picked_up", "completed", "cancelled", "returned", "refunded", "coming_back", "checkout_expired"]);

/** The order still goes to the buyer's door: its day can be asked to change, and its sum has to be there. */
export function orderIsOnItsWay(order: OrderDeliveryFacts & { buyerView: Pick<BuyerOrderView, "status" | "kind"> }): boolean {
  return orderDeliveryMode(order) === "ship" && !HANDED_OVER_WORDS.has(order.buyerView.status)
    && (order.buyerView.kind === "order_placed" || order.buyerView.kind === "order_updated");
}

/** Nothing more happens to the order: it was handed over, or ended another way. */
export const orderIsClosed = (status: BuyerOrderStatusWord): boolean => HANDED_OVER_WORDS.has(status);

/** What is still to be paid in cash as the goods are handed over; 0 where nothing is. */
export function cashAtTheDoor(order: { buyerView: Partial<Pick<BuyerOrderView, "cashDue">>; balanceDue?: number }): number {
  return order.buyerView.cashDue ? Math.max(0, order.balanceDue ?? 0) : 0;
}

/**
 * What happens next, the thing to know first: the day, the sum to have ready, then who does what. Most parcels that
 * come back meet a buyer who is away or has no money at hand, so an order on its way keeps saying the first two.
 */
export function getOrderSuccessNextSteps(
  order: Pick<OrderReceipt, "paymentMethod" | "shippingMethodDescription" | "expectedDelivery"> & OrderDeliveryFacts & {
    items?: readonly ReceiptLineFacts[];
    buyerView: Pick<BuyerOrderView, "status"> & Partial<Pick<BuyerOrderView, "cashDue">>;
    balanceDue?: number;
  },
  kind: OrderSuccessStateKind,
  copy: CheckoutLanguageData,
  /** The amounts as the receipt writes them; `partReceived`: what came and what is left of an order paid in part, in place of "your payment is confirmed". */
  { partReceived = null, haveReady }: {
    partReceived?: string | null;
    /** What to have at hand for a sum still owed in cash, at the door or at the counter. */
    haveReady?: (balanceDue: number, place: "ship" | "pickup") => string;
  } = {},
): string[] {
  if ((kind !== "order_placed" && kind !== "order_updated") || HANDED_OVER_WORDS.has(order.buyerView.status)) return [];
  const paid = isPrepaidPaymentMethod(order.paymentMethod);
  const mode = orderDeliveryMode(order);
  const cash = cashAtTheDoor(order);
  const ready = haveReady && cash > 0 && mode !== "none" ? [haveReady(cash, mode)] : [];
  // The day promised, else how long the merchant's own note says it takes.
  const promised = mode === "ship" ? expectedDeliveryLine(order) : "";
  const estimate = mode === "ship" && !promised ? localizedDeliveryEstimate(order.shippingMethodDescription ?? "", storefrontLanguage(pageLanguage()), storeRegion()) : null;
  const day = promised ? [promised] : estimate ? [checkoutText(copy.orderReceiptDeliveryEstimateText, { estimate })] : [];
  // On its way: who calls and packs is past.
  if (kind === "order_updated") return [...day, ...ready];
  if (paid && partReceived) return [partReceived, ...day];
  // Nothing goes to a courier for a pickup or a service.
  if (mode === "pickup") {
    return [paid ? copy.orderReceiptNextStepsPickupPaidText : copy.orderReceiptNextStepsPickupCodText, ...ready];
  }
  // Downloads arrive on the receipt and by email; nobody calls to arrange them.
  if (mode === "none" && order.items?.length && order.items.every((line) => line.fulfillmentType === "digital")) {
    return [paid ? copy.orderReceiptNextStepsDigitalPaidText : copy.orderReceiptNextStepsDigitalText];
  }
  if (mode === "none") {
    return [paid ? copy.orderReceiptNextStepsServicePaidText : copy.orderReceiptNextStepsServiceCodText];
  }
  return [...day, ...ready, paid ? copy.orderReceiptNextStepsPaidText : copy.orderReceiptNextStepsCodText];
}

/** The checkout's cart is done with once the order is placed or moved on, and not closed. */
export function shouldClearCheckoutCartForOrder(order: { buyerView: Pick<BuyerOrderView, "kind" | "status"> }): boolean {
  const { kind, status } = order.buyerView;
  return (kind === "order_placed" || kind === "order_updated") && !CLOSED_STATUS_WORDS.has(status);
}

export function createPurchaseTrackingPayload(
  order: Pick<OrderReceipt, "id" | "totalAmount" | "pricesIncludeTax" | "currencyDecimalPlaces">,
  items: OrderItem[],
): PurchaseTrackingPayload {
  // A unit as sold, after its share of the discounts and without tax: the number the server's purchase carries too.
  const soldPrice = (item: OrderItem) => typeof item.lineSubtotalMinor === "number"
    ? fromMinor(goodsUnitMinor({
      quantity: item.quantity,
      lineSubtotalMinor: item.lineSubtotalMinor,
      discountAmountMinor: item.discountAmountMinor ?? 0,
      taxAmountMinor: item.taxAmountMinor ?? 0,
    }, order.pricesIncludeTax === true), order.currencyDecimalPlaces)
    : item.price;
  return {
    order: {
      id: order.id,
      totalAmount: order.totalAmount,
    },
    items: items.map((item) => ({
      productId: item.productId,
      variantId: item.variantId,
      quantity: item.quantity,
      price: soldPrice(item),
    })),
  };
}
