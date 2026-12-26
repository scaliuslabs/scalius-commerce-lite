import { deliveryShipments, orderFulfillments, orderItems, orders, OrderStatus, ShipmentStatus } from "@scalius/database/schema";
import { eq, and, inArray, sql } from "drizzle-orm";
import { ConflictError } from "@scalius/core/errors";
import { applyInventoryForStatusChangeWithImpact } from "../inventory";
import {
  assertNoActivePaymentSessionAttempt,
  assertNoRefundLocksOrder,
  assertNoActiveShipmentClaim,
  canTransitionTo,
  noActivePaymentSessionAttemptForOrderIdCondition,
  noRefundLocksOrderForIdCondition,
  parcelUnpaidForSql,
  shipmentClaimShipmentStatusSql,
  unitsLeftSql,
} from "../order-kernel";
import { safeBatch, type Database } from "@scalius/database/client";
import { PAYMENT_BLOCKED_ORDER_STATUSES, requestSessionCancelStatement } from "../payments";
import type { PassedState } from "./courier-report";
import { markShipmentReconciliationRequired } from "./delivery.service";

/** Why a parcel waits for staff: its order or the stock could not follow it. */
export const ORDER_SYNC_FAILED = "order_status_inventory_reconcile_failed";

/**
 * Holds a parcel whose order or stock refused to follow it: the courier's
 * word is kept, staff read why, and Repair follows it once that is put right.
 */
export async function holdUnfollowed(db: Database, shipmentId: string, status: string, error: unknown, passed: readonly PassedState[] = []): Promise<void> {
  const row = await db.select({ status: deliveryShipments.status, rawStatus: deliveryShipments.rawStatus }).from(deliveryShipments).where(eq(deliveryShipments.id, shipmentId)).get();
  // No order status with it: the order may move before Repair, which follows the parcel from where the order is then.
  await markShipmentReconciliationRequired(db, shipmentId, ORDER_SYNC_FAILED, {
    status, metadata: {
      orderStatusSync: { shipmentStatus: status, failedStep: "order_follow" },
      // Where the parcel is, in the courier's own words: it goes on from there while its order waits.
      waitingParcel: { status, ...(row?.status === status && row.rawStatus ? { rawStatus: row.rawStatus } : {}), ...(passed.length > 0 ? { passed } : {}) },
    },
  }, error);
}

async function markInventoryReconciliationRequired(
  db: Database,
  shipmentId: string,
  shipmentStatus: string,
  orderStatus: string,
  error: unknown,
): Promise<void> {
  try {
    await markShipmentReconciliationRequired(
      db,
      shipmentId,
      ORDER_SYNC_FAILED,
      {
        status: shipmentStatus,
        metadata: {
          orderStatusSync: {
            shipmentStatus,
            orderStatus,
            failedStep: "inventory_reconciliation",
          },
        },
      },
      error,
    );
  } catch (markError: unknown) {
    console.error("Failed to mark shipment reconciliation after inventory sync failure:", {
      shipmentId,
      shipmentStatus,
      orderStatus,
      error: markError instanceof Error ? { message: markError.message, stack: markError.stack } : markError,
    });
  }
}

async function reconcileShipmentInventory(
  db: Database,
  shipment: { id: string },
  orderId: string,
  orderStatus: string,
  shipmentStatus: string,
): Promise<string[]> {
  try {
    // The stock transition flips `orders.inventory_action` itself, in its own
    // batch and only from the action it read. Writing its answer again here
    // would put back a value another request has since moved on from.
    const impact = await applyInventoryForStatusChangeWithImpact(db, orderId, orderStatus);
    return impact.availabilityTransitionVariantIds;
  } catch (error: unknown) {
    await markInventoryReconciliationRequired(db, shipment.id, shipmentStatus, orderStatus, error);
    throw error;
  }
}

/** Reads of the order a courier's word may take when others keep changing it. */
const ORDER_SYNC_ATTEMPTS = 3;

/**
 * Updates the order status based on shipment status if applicable (a cancelled
 * parcel has its own write, fulfilment `takeBackHandOver`). An order
 * that changed since it was read is read again: the courier says it once, so
 * its word is never dropped for a staff edit that landed beside it.
 * @param db - The database instance
 * @param shipmentId - The ID of the shipment
 * @param newStatus - The new status of the shipment
 */
export async function updateOrderStatusFromShipment(
  db: Database,
  shipmentId: string,
  newStatus: string,
) {
  for (let attempt = 1; attempt <= ORDER_SYNC_ATTEMPTS; attempt += 1) {
    const synced = await syncOrderOnce(db, shipmentId, newStatus);
    if (synced !== "order_changed") return synced;
  }
  throw new ConflictError("The order kept changing while the courier's update was applied. Try again.");
}

async function syncOrderOnce(db: Database, shipmentId: string, newStatus: string) {
  try {
    // Get the shipment
    const [shipment] = await db
      .select()
      .from(deliveryShipments)
      .where(eq(deliveryShipments.id, shipmentId));

    if (!shipment) {
      console.error(`Shipment with ID ${shipmentId} not found`);
      return;
    }
    // A reconciliation waits for staff: its own command moves the order and stock.
    if (shipment.status === ShipmentStatus.RECONCILE_REQUIRED) return null;

    // Get the order (include version for CAS locking)
    const [order] = await db
      .select({
        id: orders.id,
        status: orders.status,
        unpaidFor: parcelUnpaidForSql(shipmentId),
        version: orders.version,
        customerPhone: orders.customerPhone,
        carries: sql<number>`EXISTS (SELECT 1 FROM ${orderFulfillments} WHERE ${orderFulfillments.shipmentId} = ${shipmentId} AND ${orderFulfillments.status} = 'active')`,
        unitsWait: sql<number>`EXISTS (SELECT 1 FROM ${orderItems} WHERE ${orderItems.orderId} = ${shipment.orderId} AND ${orderItems.fulfillmentType} = 'ship' AND ${unitsLeftSql()} > 0)`,
        customerEmail: orders.customerEmail,
        shipmentClaimId: orders.shipmentClaimId,
        shipmentClaimExpiresAt: orders.shipmentClaimExpiresAt,
        // The claim's own attempt row: an expired claim with none (or a failed one) does not lock.
        shipmentClaimShipmentStatus: shipmentClaimShipmentStatusSql(),
      })
      .from(orders)
      .where(eq(orders.id, shipment.orderId));

    if (!order) {
      console.error(`Order with ID ${shipment.orderId} not found`);
      return;
    }
    assertNoActiveShipmentClaim(order);
    await assertNoRefundLocksOrder(db, order.id);
    await assertNoActivePaymentSessionAttempt(db, order.id);

    // Map shipment status to order status
    let newOrderStatus = order.status;
    // This parcel carries a part, and more waits to be sent: the order stays confirmed for the rest.
    const restWaits = Boolean(order.carries && order.unitsWait);

    switch (newStatus.toLowerCase()) {
      case "picked_up":
      case "in_transit":
      case "out_for_delivery":
        if (
          order.status !== "delivered" &&
          order.status !== "returned" &&
          order.status !== "cancelled" &&
          !restWaits
        ) {
          newOrderStatus = "shipped";
        }
        break;
      case "partial_delivered":
      case "delivered":
        // Goods nobody paid for are the buyer's only by staff's answer (`giveOrderItsLifeBack`).
        if (!restWaits && !order.unpaidFor) newOrderStatus = "delivered";
        break;
      // The first a courier says of a parcel whose booking was cancelled: it has it after all, and nothing is left to send.
      case "delivery_failed":
      case "returning":
        if (order.status === "confirmed" && order.carries && !restWaits) newOrderStatus = "shipped";
        break;
      // A rider on his way has nothing yet: the booking itself sent the order.
      // A failed attempt ends nothing: the booking stands, and the courier tries again, brings it back or cancels.
      // A parcel on its way back moves the order once staff have it (fulfilment `takeParcelBack`).
      // One the courier gave up for lost is out until staff say that it is here, or send its units again.
      case "pickup_assigned":
      case "pickup_failed":
      case "failed":
      case "on_hold":
      case "returned":
      case "unknown":
      case "pending":
        break;
      default:
        console.log(
          `No order status mapping for shipment status: ${newStatus}`,
        );
    }

    // Update order status if it has changed
    if (newOrderStatus !== order.status) {
      // Validate the transition is allowed by the state machine
      if (!canTransitionTo("order", order.status, newOrderStatus)) {
        console.log(
          `Skipping order ${order.id} status update: transition from "${order.status}" to "${newOrderStatus}" not allowed by state machine`,
        );
        return null;
      }

      // CAS update FIRST: only proceed with inventory if we win the version check.
      // This prevents orphaned inventory changes when two concurrent callers
      // (e.g. admin + webhook) both apply inventory before either detects the conflict.
      const [result] = await safeBatch(db, [db
        .update(orders)
        .set({
          status: newOrderStatus,
          version: order.version + 1,
          updatedAt: sql`(unixepoch())`,
        })
        .where(and(
          eq(orders.id, order.id),
          eq(orders.version, order.version),
          noRefundLocksOrderForIdCondition(order.id),
          noActivePaymentSessionAttemptForOrderIdCondition(order.id),
        ))
        .returning({ id: orders.id }),
        // Nobody pays a closed order: the payment page the buyer left open closes with it.
        requestSessionCancelStatement(db, order.id, sql`EXISTS (
          SELECT 1 FROM ${orders} WHERE ${orders.id} = ${order.id} AND ${inArray(orders.status, [...PAYMENT_BLOCKED_ORDER_STATUSES])}
        )`),
      ] as const);

      if (result.length === 0) {
        return "order_changed" as const;
      }

      // CAS succeeded; if inventory reconciliation fails, the webhook/admin
      // status-check caller can retry and operators see the shipment recovery
      // marker instead of a silent status/inventory split.
      const availabilityTransitionVariantIds = await reconcileShipmentInventory(
        db,
        shipment,
        order.id,
        newOrderStatus,
        newStatus,
      );

      console.log(
        `Updated order ${order.id} status from ${order.status} to ${newOrderStatus}`,
      );
      return {
        statusChange: {
          orderId: order.id,
          previousStatus: order.status,
          newStatus: newOrderStatus,
          version: order.version + 1,
        },
        availabilityTransitionVariantIds,
      };
    }

    const availabilityTransitionVariantIds = await reconcileShipmentInventory(
      db,
      shipment,
      order.id,
      newOrderStatus,
      newStatus,
    );

    return { statusChange: null, availabilityTransitionVariantIds };
  } catch (error: unknown) {
    console.error("Error updating order status from shipment:", {
      shipmentId,
      newStatus,
      error: error instanceof Error ? { message: error.message, stack: error.stack } : error,
    });
    throw error;
  }
}
