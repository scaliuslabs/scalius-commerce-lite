import { checkoutText } from "@/lib/checkout-text";
import { formatStoreDateTime, storeTimeZone } from "./store-time-zone";
import type {
  OrderReceiptSupportRequest,
  OrderReceiptSupportRequestType,
} from "./api/types";
import type { CheckoutLanguageData } from "@scalius/shared/checkout-language";
import { NO_PAYMENT_METHOD } from "@scalius/shared/order-payment-methods";
import { orderPaymentKind } from "@scalius/shared/order-payment-methods";
import { appGatewayName, type ServedGateway } from "./checkout/gateway-presentation";

/**
 * `orders.payment_method` of an order paid as it was placed (staff marked it
 * paid, or it was bought in person): `@scalius/shared/payment-terms`
 * RECORDED_PAYMENT_METHOD. Not a gateway: nothing to confirm or retry online.
 */
export const RECORDED_PAYMENT_METHOD = "manual";

function normalize(value: string | null | undefined): string {
  return (value ?? "").trim().toLowerCase();
}

export function formatOrderReceiptDate(
  value: string | null | undefined,
  timeZone: string = storeTimeZone(),
): string | null {
  if (!value) return null;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return null;
  return formatStoreDateTime(date, { dateStyle: "medium", timeStyle: "short" }, timeZone);
}

/** A due day ("November 20, 2026"), as checkout promised it: a calendar day in store time, no clock time. */
export function formatOrderReceiptDay(
  value: string | null | undefined,
  timeZone: string = storeTimeZone(),
): string | null {
  if (!value) return null;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return null;
  return formatStoreDateTime(date, { dateStyle: "long" }, timeZone);
}

function appMethodName(id: string, gateways?: readonly ServedGateway[] | null): string | null {
  const name = appGatewayName(id, gateways);
  const provider = gateways?.find((gateway) => gateway.id === id)?.provider;
  return name && provider ? `${name} (${provider})` : name;
}

/**
 * The order's payment method in the buyer's words. Cash is named for where it
 * is paid: on delivery, at pickup, or on service (nothing is delivered).
 */
export function formatOrderSuccessPaymentMethod(
  value: string | null | undefined,
  copy: CheckoutLanguageData,
  delivery?: { shippingMethodKind?: string | null; requiresShipping?: boolean | null },
  /** The store's checkout gateways, for an app wallet's checkout name. */
  gateways?: readonly ServedGateway[] | null,
): string {
  switch (normalize(value)) {
    case "cod":
      if (delivery?.shippingMethodKind === "pickup") return copy.orderReceiptPaymentMethodPayAtPickupText;
      if (delivery?.requiresShipping === false) return copy.orderReceiptPaymentMethodPayOnServiceText;
      return copy.cashOnDeliveryText;
    case "stripe":
      return copy.orderReceiptPaymentMethodCardText;
    case "net_terms":
      return copy.invoicePaymentText;
    case NO_PAYMENT_METHOD:
      return copy.nothingToPayText;
    // Paid as it was placed (staff marked it paid, or it was bought in person): never "pay later".
    case RECORDED_PAYMENT_METHOD:
      return copy.orderReceiptPaymentMethodPaidToStoreText;
    default:
      // An app's method by its checkout name, with the provider where the name does not say it ("Pay online (SSLCommerz)").
      return appMethodName(normalize(value), gateways)
        // A gateway the platform itself once had: the order was paid online.
        ?? (orderPaymentKind(normalize(value)) === "online" ? copy.onlinePaymentText : copy.orderReceiptStatusNotAvailableText);
  }
}

export function getOrderReceiptSupportActionLabel(
  type: OrderReceiptSupportRequestType,
  copy: CheckoutLanguageData,
): string {
  switch (type) {
    case "cancel_pre_shipment":
      return copy.orderReceiptCancelRequestActionText;
    case "return":
      return copy.orderReceiptReturnRequestActionText;
    case "refund":
      return copy.orderReceiptRefundRequestActionText;
  }
}

function getOrderReceiptSupportStatusLabel(
  status: string,
  copy: CheckoutLanguageData,
): string {
  switch (normalize(status)) {
    case "submitted":
      return copy.orderReceiptRequestStatusSubmittedText;
    case "under_review":
      return copy.orderReceiptRequestStatusUnderReviewText;
    case "approved":
      return copy.orderReceiptRequestStatusApprovedText;
    case "rejected":
      return copy.orderReceiptRequestStatusRejectedText;
    case "withdrawn":
      return copy.orderReceiptRequestStatusWithdrawnText;
    case "completed":
      return copy.orderReceiptRequestStatusCompletedText;
    default:
      return copy.orderReceiptStatusNotAvailableText;
  }
}

export function getOrderReceiptSupportRequestLabel(
  request: Pick<OrderReceiptSupportRequest, "type" | "status">,
  copy: CheckoutLanguageData,
): string {
  return checkoutText(copy.orderReceiptRequestLabelText, {
    action: getOrderReceiptSupportActionLabel(request.type, copy),
    status: getOrderReceiptSupportStatusLabel(request.status, copy),
  });
}

export function getOrderReceiptSupportStatusMessage(
  request: Pick<OrderReceiptSupportRequest, "status" | "active">,
  copy: CheckoutLanguageData,
): string {
  switch (normalize(request.status)) {
    case "submitted":
      return copy.orderReceiptRequestSubmittedText;
    case "under_review":
      return copy.orderReceiptRequestUnderReviewText;
    case "approved":
      return copy.orderReceiptRequestApprovedText;
    case "rejected":
      return copy.orderReceiptRequestRejectedText;
    case "withdrawn":
      return copy.orderReceiptRequestWithdrawnText;
    case "completed":
      return copy.orderReceiptRequestCompletedText;
    default:
      return request.active
        ? copy.orderReceiptRequestUnderReviewText
        : copy.orderReceiptRequestSettledText;
  }
}

const SUPPORT_STATUSES_WITH_NEXT_STEP = new Set(["submitted", "under_review", "approved", "withdrawn", "completed"]);

/** An accepted return says where the goods go; null for any other request, and while the store has no address. */
export function getOrderReceiptReturnAddressText(
  request: { type: string; status: string }, storeAddress: string | undefined, copy: CheckoutLanguageData,
): string | null {
  return isAcceptedReturn(request) && storeAddress ? checkoutText(copy.orderReceiptReturnAddressText, { address: storeAddress }) : null;
}

const isAcceptedReturn = (request: { type: string; status: string }) => request.type === "return" && normalize(request.status) === "approved";

/** A declined or settled request, or a return with no address to send it to, leaves the buyer nowhere to go but the store itself. */
export function orderReceiptSupportRequestNeedsStoreContact(
  request: Pick<OrderReceiptSupportRequest, "type" | "status" | "active">, storeAddress?: string,
): boolean {
  if (isAcceptedReturn(request) && !storeAddress) return true;
  const status = normalize(request.status);
  if (status === "rejected") return true;
  return !SUPPORT_STATUSES_WITH_NEXT_STEP.has(status) && !request.active;
}
