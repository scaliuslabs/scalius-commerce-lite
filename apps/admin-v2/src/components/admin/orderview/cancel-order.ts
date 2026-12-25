import type { UpdateOrderStatusInput } from "~/lib/api-mutations/orders";
import { fulfilledUnits, unfulfilledUnits } from "./fulfilment-groups";
import { bookingsCanBeCancelled } from "./CancelBooking";
import type { Order } from "./types";

// What cancelling an order does to its units, apart from the status card, so
// the cancel confirmation loads without it.

type CancelReason = NonNullable<UpdateOrderStatusInput["reason"]>;
export const CANCEL_REASONS: CancelReason[] = ["customer_changed_mind", "unreachable", "fake_order", "out_of_stock", "other"];

/** Units that go back on sale when the order is cancelled: those left to hand over, stock-tracked items only. */
export function restockedUnits(order: Pick<Order, "items">): number {
  return order.items
    .filter((item) => item.inventoryTracked !== false)
    .reduce((sum, item) => sum + unfulfilledUnits(item), 0);
}

/** Units handed over (with a courier, picked up, performed): the order can't be cancelled then. */
export function unitsWithCourier(order: Pick<Order, "items">): number {
  return order.items.reduce((sum, item) => sum + fulfilledUnits(item), 0);
}

/**
 * Units that can't come back: a parcel returns from the courier, but a key, a
 * service or a collected pickup doesn't, so the order is past cancelling.
 */
export function unitsHandedOverForGood(order: Pick<Order, "items">): number {
  return order.items
    .filter((item) => item.fulfillmentType !== "ship")
    .reduce((sum, item) => sum + fulfilledUnits(item), 0);
}

/** Why Cancelled isn't offered, in the merchant's words; null when it can be. */
export function shippedCancelReason(
  order: Pick<Order, "items" | "shipments" | "deliveryProviders">,
  t: (
    key: "cancel.booked" | "cancel.comingBack" | "cancel.shippedOne" | "cancel.shippedMany" | "cancel.handedOverOne" | "cancel.handedOverMany",
    vars: { count: number },
  ) => string,
): string | null {
  const handedOver = unitsHandedOverForGood(order);
  const shipped = unitsWithCourier(order) - handedOver;
  if (handedOver > 0) return t(handedOver === 1 ? "cancel.handedOverOne" : "cancel.handedOverMany", { count: handedOver });
  if (shipped > 0 && bookingsCanBeCancelled(order)) return t("cancel.booked", { count: shipped });
  if (shipped > 0 && order.shipments?.some((shipment) => shipment.returningAt)) return t("cancel.comingBack", { count: shipped });
  return shipped === 0 ? null : t(shipped === 1 ? "cancel.shippedOne" : "cancel.shippedMany", { count: shipped });
}
