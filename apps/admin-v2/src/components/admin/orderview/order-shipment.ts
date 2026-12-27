import type { OrderShipmentDto } from "~/lib/api-query-options/orders";
import type { OrderShipment, OrderTimestamp } from "./types";

/**
 * A parcel as the order page reads it: all that the API says of it, and only
 * what may be missing filled in. Never a list of fields: one the API gains
 * would be lost on its way to the page without a word.
 */
export function toOrderShipment(shipment: OrderShipmentDto, fallbackTimestamp: OrderTimestamp): OrderShipment {
  const createdAt = shipment.createdAt ?? fallbackTimestamp;
  const updatedAt = shipment.updatedAt ?? createdAt;
  return { ...shipment, createdAt, updatedAt, lastChecked: shipment.lastChecked ?? updatedAt };
}

/** Who carries a parcel: your rider's name, or the courier service; "" when nobody was named. */
export function parcelCarrier(shipment: { providerType?: string | null; providerName?: string | null; courierName?: string | null } | null | undefined): string {
  const name = shipment?.providerType === "manual" ? shipment.courierName : shipment?.providerName ?? shipment?.courierName;
  return name?.trim() ?? "";
}
