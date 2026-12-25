import { deliveryShipments, orderFulfillments, orders, OrderStatus, ShipmentStatus } from "@scalius/database/schema";
import { eq, and, inArray, ne, or, isNull, sql } from "drizzle-orm";
import { ConflictError } from "@scalius/core/errors";
import { applyInventoryForStatusChangeWithImpact } from "../inventory";
import {
  assertNoActivePaymentSessionAttempt,
  assertNoRefundLocksOrder,
  assertNoActiveShipmentClaim,
  canTransitionTo,
  noActivePaymentSessionAttemptForOrderIdCondition,
  noRefundLocksOrderForIdCondition,
  shipmentClaimShipmentStatusSql,
} from "../order-kernel";
import { safeBatch, type Database } from "@scalius/database/client";
import { PAYMENT_BLOCKED_ORDER_STATUSES, requestSessionCancelStatement } from "../payments";
import { markShipmentReconciliationRequired } from "./delivery.service";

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
      "order_status_inventory_reconcile_failed",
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

/** Whether goods of the order left in a hand-over other than this shipment's, and are still out. */
async function anotherParcelIsOut(db: Database, orderId: string, shipmentId: string): Promise<boolean> {
  const other = await db.select({ id: orderFulfillments.id }).from(orderFulfillments).where(and(
    eq(orderFulfillments.orderId, orderId),
    eq(orderFulfillments.status, "active"),
    inArray(orderFulfillments.kind, ["ship", "pickup"]),
    or(isNull(orderFulfillments.shipmentId), ne(orderFulfillments.shipmentId, shipmentId)),
  )).limit(1).get();
  return Boolean(other);
}

/** Reads of the order a courier's word may take when others keep changing it. */
const ORDER_SYNC_ATTEMPTS = 3;

/**
 * Updates the order status based on shipment status if applicable. An order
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
        version: orders.version,
        customerPhone: orders.customerPhone,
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

    switch (newStatus.toLowerCase()) {
      case "pickup_assigned":
      case "picked_up":
      case "in_transit":
      case "out_for_delivery":
        if (
          order.status !== "delivered" &&
          order.status !== "returned" &&
          order.status !== "cancelled"
        ) {
          newOrderStatus = "shipped";
        }
        break;
      case "partial_delivered":
      case "delivered":
        newOrderStatus = "delivered";
        break;
      case "returned":
        // The order comes back only with its last parcel. One of several takes
        // its own units back (the fulfilment ledger): a sent order waits for
        // them again, a delivered one takes a return for them.
        if (!await anotherParcelIsOut(db, order.id, shipment.id)) newOrderStatus = "returned";
        else if (order.status === OrderStatus.SHIPPED) newOrderStatus = "confirmed";
        break;
      case "failed":
        // The courier gave the parcel up: the order waits to be sent again.
        if (order.status === "shipped" || order.status === "processing") newOrderStatus = "confirmed";
        break;
      case "cancelled":
        // Cancellation can come from various source points, handle differently
        if (order.status === "shipped") {
          // If it was already shipped, revert to confirmed
          newOrderStatus = "confirmed";
        } else if (
          order.status === "pending" ||
          order.status === "processing"
        ) {
          // If it was in early stages, mark as cancelled
          newOrderStatus = "cancelled";
        }
        // Otherwise keep the current status
        break;
      // A failed attempt ends nothing: the booking stands, and the courier tries again, brings it back or cancels.
      case "pickup_failed":
      case "delivery_failed":
      case "on_hold":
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
