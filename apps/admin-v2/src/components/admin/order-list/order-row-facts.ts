// What one orders-list row says, decided once for the table and the phone
// card. Every row has the same cells; these say what goes in them.
import type { OrderListItem } from "@scalius/core/modules/orders/browser";
import type { OrderNextStep } from "@scalius/shared/order-admin-actions";
import { listedActions } from "~/components/admin/orderview/order-actions";
import { silentDays } from "~/components/admin/orderview/parcel-asks";
import { isClosedOrder } from "~/components/admin/orderview/status-badges";
import type { OrderListMessageKey } from "~/i18n/order-list";
import { shipmentStatusLabel, type ShipmentStatusMessageKey } from "~/i18n/shipment-status";
import { deliveryMethodLabel, type OrderMessageKey } from "~/i18n/orders";
import { cashForDue } from "~/lib/typed-money";
import { shipmentState, SILENT_PARCEL_DAYS } from "@scalius/shared/shipment-state";

type Vars = Record<string, string | number>;
type ListT = (key: OrderListMessageKey, vars?: Vars) => string;
type OrderT = (key: OrderMessageKey, vars?: Vars) => string;
type ShipmentT = (key: ShipmentStatusMessageKey, vars?: Vars) => string;

export type RowTone = "critical" | "warning" | "neutral";

/** Something that holds the order up, in the merchant's words. */
export interface AttentionItem {
  tone: "critical" | "warning";
  text: string;
}

type AttentionOrder = Pick<OrderListItem, "onHold" | "paymentRecovery" | "activeRefundOperation" | "shipmentRecovery" | "openRequestType" | "refundDue" | "cod">;

/**
 * Everything that needs the merchant before the order can move on, most
 * urgent first: an app's hold for review, a failed online payment, a refund
 * or courier booking stuck mid-way, a customer request, money owed back, a
 * failed delivery. The row shows one marker for all of them (the Order
 * cell); the words are its label.
 */
export function orderAttention(order: AttentionOrder, t: ListT, o: OrderT): AttentionItem[] {
  const items: AttentionItem[] = [];
  // Nothing ships or moves on until staff release it.
  if (order.onHold) items.push({ tone: "critical", text: t("onHold") });
  const payment = order.paymentRecovery;
  const paymentState = payment?.state;
  if (paymentState && paymentState !== "none") {
    items.push({ tone: paymentState === "needs_attention" ? "critical" : "warning", text: t(`recovery.${paymentState}`) });
  }
  if (order.activeRefundOperation?.active) {
    items.push({ tone: order.activeRefundOperation.severity === "danger" ? "critical" : "warning", text: t("refundInProgress") });
  }
  if ((order.shipmentRecovery?.state ?? "none") !== "none") {
    items.push({ tone: order.shipmentRecovery!.severity === "danger" ? "critical" : "warning", text: t("courierCheck") });
  }
  if (order.cod?.status === "failed") {
    items.push({ tone: "critical", text: t("deliveryFailed", { count: order.cod.deliveryAttempts }) });
  }
  if (order.openRequestType) items.push({ tone: "warning", text: o(`request.${order.openRequestType}`) });
  if (order.refundDue > 0) items.push({ tone: "warning", text: o("refundOwed") });
  return items.sort((a, b) => (a.tone === b.tone ? 0 : a.tone === "critical" ? -1 : 1));
}

/**
 * The Delivery status cell: a courier booking to check, then what the order
 * page says (a returned order reads "Returned", a recorded failed cash attempt
 * "Delivery failed · attempt 1", never a stale "In transit"), then the
 * courier's status. Null before anything was booked or sent.
 */
export function deliveryStatus(
  order: Pick<OrderListItem, "status" | "cod" | "latestShipment" | "shipmentRecovery">,
  t: ListT,
  s: ShipmentT,
): { text: string; tone: RowTone } | null {
  const recovery = order.shipmentRecovery;
  if (recovery && (recovery.state ?? "none") !== "none") {
    return { text: t("courierCheck"), tone: recovery.severity === "danger" ? "critical" : "warning" };
  }
  if (order.status.toLowerCase() === "returned") return { text: s("shipment.returned"), tone: "warning" };
  if (order.cod?.status === "failed") return { text: t("deliveryFailed", { count: order.cod.deliveryAttempts }), tone: "critical" };
  const shipment = order.latestShipment;
  if (!shipment) return null;
  // Why an open courier parcel is in Parcels to check: its courier has said nothing new of it for a week.
  const quiet = shipment.externalId && !["delivered", "completed"].includes(order.status.toLowerCase())
    && shipmentState(shipment.status)?.settled === false && !["creating", "reconcile_required"].includes(shipment.status)
    ? silentDays(shipment) : null;
  if (quiet !== null && quiet >= SILENT_PARCEL_DAYS) {
    return { text: t("silentParcel", { status: shipmentStatusLabel(s, shipment.status), count: quiet }), tone: "warning" };
  }
  const tone = shipmentState(shipment.status)?.tone;
  return {
    text: shipmentStatusLabel(s, shipment.status),
    tone: tone === "critical" || tone === "warning" ? tone : "neutral",
  };
}

/**
 * The Delivery method cell: Pickup, No delivery (nothing physical), or the
 * courier of the latest parcel, else Delivery.
 */
export function deliveryMethod(
  order: Pick<OrderListItem, "shippingMethodKind" | "requiresShipping" | "latestShipment">,
  o: OrderT,
): string {
  if (order.shippingMethodKind === "pickup") return deliveryMethodLabel(o, "pickup");
  if (order.requiresShipping === false && !order.shippingMethodKind) return deliveryMethodLabel(o, "none");
  const courier = order.latestShipment?.providerName?.trim() || order.latestShipment?.providerType?.trim();
  return courier ? courier.charAt(0).toUpperCase() + courier.slice(1) : deliveryMethodLabel(o, "delivery");
}

/** Cash the courier still has to collect for an open cash-on-delivery order, or 0. */
export function codToCollect(order: Pick<OrderListItem, "status" | "paymentMethod" | "paymentStatus" | "balanceDue" | "currencyCode">): number {
  if (order.paymentMethod !== "cod" || isClosedOrder(order)) return 0;
  if (order.paymentStatus !== "unpaid" && order.paymentStatus !== "partial") return 0;
  return cashForDue(order.balanceDue, order.currencyCode);
}

/** The row's words for the order's next step: the order page names the hand-over exactly. */
export type OrderListNextStep = "review" | "count" | "confirm" | "fulfil" | "collect" | "deliver";

const LIST_STEP: Record<OrderNextStep, OrderListNextStep> = {
  review_cancellation: "review",
  count_returned: "count",
  confirm: "confirm",
  send_rest: "fulfil",
  ship: "fulfil",
  mark_ready_for_pickup: "fulfil",
  mark_picked_up: "fulfil",
  mark_service_done: "fulfil",
  collect_cash: "collect",
  mark_delivered: "deliver",
};

/**
 * The row's next step: the one the server lists with the order, the same
 * step the order page's header offers. Nothing for a held, archived or
 * finished order.
 */
export function orderNextStep(order: Pick<OrderListItem, "actions">): OrderListNextStep | null {
  const step = listedActions(order).next;
  return step ? LIST_STEP[step] : null;
}

export const TONE_TEXT: Record<RowTone, string> = {
  critical: "text-destructive",
  warning: "text-warning",
  neutral: "",
};
