import type { Database } from "@scalius/database/client";
import { deliveryShipments } from "@scalius/database/schema";
import {
  checkShipmentStatus,
  getDeliveryProvider,
  getShipment,
  type CourierProvidersSource,
  type ShipmentView,
} from "@scalius/core/modules/delivery";
import { assertNoRefundLocksOrder, assertNoActivePaymentSessionAttempt } from "@scalius/core/modules/order-kernel";
import { eq } from "drizzle-orm";
import { NotFoundError } from "../../utils/api-error";

import type { OrderNotificationResult, OrderStatusChange } from "../../utils/order-notifications";
import { followReportedParcel } from "../../background/courier-checks";
import { notificationSender } from "../../background/notification-sender";

type RequestContext = {
  env: Env;
  executionCtx?: { waitUntil(promise: Promise<unknown>): void };
};

type SyncedShipmentStatusPayload = Omit<ShipmentView, "lastChecked"> & {
  providerName: string | null;
  providerType: string | null;
  lastChecked: string;
  statusChanged: boolean;
  orderStatusUpdate: boolean;
};

export type SyncedShipmentStatusResult = {
  payload: SyncedShipmentStatusPayload;
  previousStatus: string;
  orderStatusChange: OrderStatusChange | null | undefined;
  notificationResult: OrderNotificationResult | null;
};

export async function checkAndSyncShipmentStatus(options: {
  db: Database;
  shipment: ShipmentView;
  encryptionKey?: string;
  /** The request's couriers (app couriers join here). */
  couriers: CourierProvidersSource;
  c: RequestContext;
  source: string;
}): Promise<SyncedShipmentStatusResult> {
  const { db, shipment, encryptionKey, couriers, c, source } = options;
  const previousStatus = shipment.status;

  await assertNoRefundLocksOrder(db, shipment.orderId);
  await assertNoActivePaymentSessionAttempt(db, shipment.orderId);

  const checkedShipment = await checkShipmentStatus(db, shipment.id, encryptionKey, couriers);
  const now = new Date();

  await db
    .update(deliveryShipments)
    .set({ lastChecked: now })
    .where(eq(deliveryShipments.id, shipment.id));

  const updatedShipment = await getShipment(db, shipment.id);
  if (!updatedShipment) {
    throw new NotFoundError("Failed to retrieve updated shipment");
  }

  const provider = updatedShipment.providerId
    ? await getDeliveryProvider(db, updatedShipment.providerId)
    : null;

  const { statusChange: orderStatusChange, notificationResult } = await followReportedParcel({
    db,
    send: notificationSender(c),
    shipmentId: shipment.id,
    status: updatedShipment.status,
    trackingId: updatedShipment.trackingId ?? checkedShipment.trackingId ?? shipment.trackingId,
    source,
  });

  return {
    payload: {
      ...updatedShipment,
      providerName: provider?.name ?? null,
      providerType: updatedShipment.providerType ?? null,
      lastChecked: now.toISOString(),
      statusChanged: previousStatus !== updatedShipment.status,
      orderStatusUpdate: Boolean(orderStatusChange?.orderId),
    },
    previousStatus,
    orderStatusChange,
    notificationResult,
  };
}
