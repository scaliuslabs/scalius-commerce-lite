// Pickup (Wave A §2.4): "Mark ready for pickup" is a notification-only fact
// on the order (no stock moves); "Mark picked up" is a `pickup` fulfilment
// recorded through the ledger (recordOrderFulfilment, optionally with the
// cash taken at the counter).
import { buildBatchGuard, isBatchGuardError, type Database } from "@scalius/database/client";
import {
    notificationOutbox,
    orders,
    FulfillmentStatus,
    OrderStatus,
} from "@scalius/database/schema";
import type { BatchItem } from "drizzle-orm/batch";
import { and, eq, inArray, isNull, notInArray, sql } from "drizzle-orm";
import { ConflictError, NotFoundError, OrderRevisionConflictError, ValidationError } from "@scalius/core/errors";
import {
  buildOrderReadyForPickupNotificationDedupeKey,
  createOrderNotificationOutboxInsertValues,
} from "../notifications";
import { assertNoActiveShipmentClaim, noActiveShipmentClaimCondition, orderWriteConflict, shipmentClaimShipmentStatusSql, writeOrderRows } from "../order-kernel";

const PICKUP_READY_GUARD = "order_pickup_ready_conflict";
const OPEN_PICKUP_STATUSES = [OrderStatus.PENDING, OrderStatus.PROCESSING, OrderStatus.CONFIRMED] as const;

export interface MarkReadyForPickupResult {
    orderId: string;
    pickupReadyAt: string;
    replayed: boolean;
    /** The notification row written in the same batch; enqueue it after commit. */
    notificationOutboxId: string | null;
}

function epochIso(value: Date | number | null): string {
    const date = value instanceof Date ? value : new Date((value ?? 0) * 1000);
    return date.toISOString();
}

/**
 * Marks a pickup order ready to collect (CAS on the order version) and
 * writes the `order_ready_for_pickup` notification in the same batch. A
 * repeat returns the first mark. The "Ready for pickup" list is simply
 * `pickup_ready_at IS NOT NULL AND fulfillment_status <> 'complete'`.
 */
export async function markOrderReadyForPickup(
    db: Database,
    orderId: string,
    /** The order version the caller read; a change since refuses (exact under the write's version CAS). */
    options: { expectedVersion?: number } = {},
): Promise<MarkReadyForPickupResult> {
    const order = await db.select({
        status: orders.status,
        version: orders.version,
        shippingMethodKind: orders.shippingMethodKind,
        pickupReadyAt: orders.pickupReadyAt,
        fulfillmentStatus: orders.fulfillmentStatus,
        shipmentClaimId: orders.shipmentClaimId,
        shipmentClaimExpiresAt: orders.shipmentClaimExpiresAt,
        // The claim's own attempt row: an expired claim with none (or a failed one) does not lock.
        shipmentClaimShipmentStatus: shipmentClaimShipmentStatusSql(),
        deletedAt: orders.deletedAt,
    }).from(orders).where(eq(orders.id, orderId)).get();
    if (!order || order.deletedAt) throw new NotFoundError("Order not found");
    if (order.shippingMethodKind !== "pickup") {
        throw new ValidationError("Only an order the buyer collects can be marked ready for pickup.");
    }
    if (order.pickupReadyAt) {
        return { orderId, pickupReadyAt: epochIso(order.pickupReadyAt), replayed: true, notificationOutboxId: null };
    }
    if (options.expectedVersion !== undefined && order.version !== options.expectedVersion) {
        throw new OrderRevisionConflictError();
    }
    if (!(OPEN_PICKUP_STATUSES as readonly string[]).includes(order.status)) {
        throw new ValidationError(order.status === OrderStatus.CANCELLED
            ? "A cancelled order can't be marked ready."
            : "This order was already collected or closed.");
    }
    if (order.fulfillmentStatus === FulfillmentStatus.COMPLETE) {
        throw new ValidationError("This order was already collected.");
    }
    if (order.fulfillmentStatus === FulfillmentStatus.REFUNDED) {
        throw new ValidationError("Every item of this order was refunded, so nothing is left to collect.");
    }
    assertNoActiveShipmentClaim(order);

    const claimedVersion = order.version + 1;
    const outbox = createOrderNotificationOutboxInsertValues({
        dedupeKey: buildOrderReadyForPickupNotificationDedupeKey({ orderId, version: claimedVersion }),
        orderId,
        notificationType: "order_ready_for_pickup",
        source: "orders-pickup-ready",
    });
    const readyCondition = and(
        eq(orders.id, orderId),
        eq(orders.version, order.version),
        isNull(orders.deletedAt),
        isNull(orders.pickupReadyAt),
        eq(orders.shippingMethodKind, "pickup"),
        inArray(orders.status, [...OPEN_PICKUP_STATUSES]),
        notInArray(orders.fulfillmentStatus, [FulfillmentStatus.COMPLETE, FulfillmentStatus.REFUNDED]),
        noActiveShipmentClaimCondition(),
    )!;
    const statements: BatchItem<"sqlite">[] = [
        // Guard the original claim before writing: another writer can also
        // produce version + 1, so that value alone never proves our update won.
        buildBatchGuard(db, sql`EXISTS (
            SELECT 1 FROM ${orders} WHERE ${readyCondition}
        )`, PICKUP_READY_GUARD),
        db.update(orders).set({
            pickupReadyAt: sql`unixepoch()`,
            version: claimedVersion,
            updatedAt: sql`unixepoch()`,
        }).where(eq(orders.id, orderId)) as BatchItem<"sqlite">,
        db.insert(notificationOutbox).values(outbox)
            .onConflictDoNothing({ target: notificationOutbox.dedupeKey }) as BatchItem<"sqlite">,
    ];
    try {
        await writeOrderRows(db, orderId, statements);
    } catch (error) {
        if (isBatchGuardError(error, PICKUP_READY_GUARD)) {
            const current = await db.select({ pickupReadyAt: orders.pickupReadyAt })
                .from(orders).where(eq(orders.id, orderId)).get();
            if (current?.pickupReadyAt) {
                return { orderId, pickupReadyAt: epochIso(current.pickupReadyAt), replayed: true, notificationOutboxId: null };
            }
            throw await orderWriteConflict(db, orderId, options.expectedVersion);
        }
        throw error;
    }
    const saved = await db.select({ pickupReadyAt: orders.pickupReadyAt })
        .from(orders).where(eq(orders.id, orderId)).get();
    return {
        orderId,
        pickupReadyAt: epochIso(saved?.pickupReadyAt ?? new Date()),
        replayed: false,
        notificationOutboxId: String(outbox.id),
    };
}
