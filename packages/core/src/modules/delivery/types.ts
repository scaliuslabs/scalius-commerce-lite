import type { CourierBookingOptionValue, CourierShipmentStatus } from "@scalius/shared/plugins/providers";

import type { OrderRunRefusal } from "@scalius/shared/bulk-order-refusals";

export const PROVIDER_OUTCOME_UNKNOWN = "provider_outcome_unknown";
/** A held shipment's raw status when a courier reported another state over a settled one (courier-report.ts). */
export const COURIER_REPORT_HELD = "courier_report_on_settled";

/** A shipment's columns once its courier booked it. */
export interface BookedParcel {
  status: CourierShipmentStatus;
  rawStatus: string;
  metadata: string | null;
  externalId?: string;
  trackingId?: string;
  trackingUrl?: string;
  courierChargeMinor?: number;
  labelUrl?: string;
}

export interface ShipmentResult {
  success: boolean;
  message: string;
  /** Why not, for the surfaces that word it themselves. */
  code?: OrderRunRefusal;
  shipmentId?: string;
  reconciliationRequired?: boolean;
  /** The parcel as the courier booked it, for `commitCourierBooking`: nothing of it is written yet. */
  booking?: BookedParcel;
  data?: {
    externalId?: string;
    trackingId?: string;
    status?: string;
    metadata?: Record<string, unknown>;
  };
}

export type MerchantOrderShipmentLookup =
  | {
    confirmed: true;
    /** The courier that confirmed the booking, merchant-facing. */
    courier: string;
    status: string;
    rawStatus: string;
    /** What the courier told of the booking: as much of `createShipment`'s answer as it repeats. */
    booking: Pick<BookedParcel, "externalId" | "trackingId" | "trackingUrl" | "courierChargeMinor" | "labelUrl">;
  }
  | {
    confirmed: false;
    message: string;
    /**
     * Why: the courier answered that it has no booking (`not_found`), it has
     * no lookup by order number (`unsupported`), or the lookup could not run
     * or its courier app is not loaded (`unavailable`, which proves nothing).
     */
    reason: "not_found" | "unsupported" | "unavailable";
  };

/**
 * Staff choices on the booking form. Money, item count and contents always
 * come from the saved order, never from the caller. `bookingOptions` are the
 * courier's own, by the keys it declares (`bookingOptions` in its manifest
 * entry); `itemWeight` (kg) is the parcel weight.
 */
export interface ShipmentOptions {
  bookingOptions?: Readonly<Record<string, CourierBookingOptionValue>>;
  itemWeight?: number;
  note?: string;
}
