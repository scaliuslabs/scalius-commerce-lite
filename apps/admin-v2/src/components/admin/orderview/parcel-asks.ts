// When a parcel asks something of staff: all that every order page needs to know. What it then asks, its
// words and its press load with it (ParcelBack, ParcelActionsMenu).
import { isOrderOver } from "@scalius/shared/order-due";
import { isSettledShipment, SILENT_PARCEL_DAYS } from "@scalius/shared/shipment-state";
import type { Order, OrderShipment } from "./types";

/**
 * Whether staff can say that a parcel is in the shop: nobody said yet where it
 * ended, or its rest is on its way back. `holdsItems`: a booking its courier
 * refused never had any, and is no parcel.
 */
export function canBeBack(order: Pick<Order, "status">, shipment: Pick<OrderShipment, "status" | "providerType" | "returningAt">, holdsItems: boolean): boolean {
  if (shipment.returningAt) return true;
  if (shipment.status === "failed" && !holdsItems) return false;
  // Your own rider's parcel of an order still being sent has "Came back": its items wait to be sent again.
  if (shipment.providerType === "manual" && order.status.toLowerCase() !== "shipped") return false;
  return shipment.status === "failed" || !(isSettledShipment(shipment.status) || shipment.status === "creating" || shipment.status === "reconcile_required");
}

/** The order's parcels that staff can say are in the shop. */
export function parcelsToTakeBack(order: Pick<Order, "status" | "shipments" | "fulfillments">): OrderShipment[] {
  return (order.shipments ?? []).filter((shipment) =>
    canBeBack(order, shipment, (order.fulfillments ?? []).some((fulfillment) => fulfillment.tracking?.shipmentId === shipment.id && fulfillment.lines.length > 0)));
}

/** Whole days since a courier last said something new of a parcel that is out; null for your own rider's, whom staff speak for. */
export function silentDays(shipment: Pick<OrderShipment, "providerType" | "updatedAt" | "createdAt">, now = Date.now()): number | null {
  if (shipment.providerType === "manual") return null;
  const at = shipment.updatedAt ?? shipment.createdAt;
  const news = typeof at === "number" ? at * 1000 : new Date(at).getTime();
  return Number.isFinite(news) ? Math.max(0, Math.floor((now - news) / 86_400_000)) : null;
}

/**
 * Whether the parcel asks for staff's word: its courier brings it back, gave it
 * up or has been silent for too long, or your own rider could not deliver it.
 * Any other is simply on its way and has its menu only: some couriers name no
 * state at all between the booking and the end.
 */
export function asksForStaff(shipment: Pick<OrderShipment, "status" | "providerType" | "returningAt" | "updatedAt" | "createdAt">, now = Date.now()): boolean {
  return Boolean(shipment.returningAt) || shipment.status === "failed"
    || (shipment.providerType === "manual" && shipment.status === "delivery_failed")
    || (silentDays(shipment, now) ?? 0) >= SILENT_PARCEL_DAYS;
}

/** Whether its items can go to the same customer again: not once the order says that the customer has them, or is closed. */
export function canSendAgain(order: Pick<Order, "status" | "paymentStatus">, shipment: Pick<OrderShipment, "status">): boolean {
  return shipment.status !== "partial_delivered" && !isOrderOver(order) && ["confirmed", "shipped"].includes(order.status.toLowerCase());
}
