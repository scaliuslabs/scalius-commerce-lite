// Bulk shipping and bulk fulfilment actions.
import type { Database } from "@scalius/database/client";
import {
    orders,
    orderItems,
    deliveryShipments,
    OrderStatus,
    ShipmentStatus,
} from "@scalius/database/schema";
import {
  type CourierProvidersSource,
  createShipment,
  getDeliveryProviderActionReadiness,
  markShipmentReconciliationRequired,
  refusedBookingOptions,
  PROVIDER_OUTCOME_UNKNOWN,
  shipmentMove,
} from "../delivery";
import {
  assertNoActivePaymentSessionAttempt,
  assertNoRefundLocksOrder,
  isShipmentClaimLeaseLive,
  noActivePaymentSessionAttemptForOrderIdCondition,
  noRefundLocksOrderForIdCondition,
  noActiveShipmentClaimCondition,
  orderPaymentPlanStatusSql,
  SHIPMENT_CLAIM_CONFLICT_MESSAGE,
  SHIPMENT_CLAIM_LEASE_SECONDS,
  validateTransition,
} from "../order-kernel";
import { sql, eq, and } from "drizzle-orm";
import { sendsUnpaid } from "@scalius/shared/order-admin-actions";
import type { BatchItem } from "drizzle-orm/batch";
import { safeBatch } from "@scalius/database/client";
import { NotFoundError, ValidationError } from "@scalius/core/errors";
import {
  assertOrderNotOnHold,
  type BulkOrderActionResult,
  bulkShipOrderSchema,
  noOpenOrderHoldCondition,
  reconcileInventoryForStatus,
  type ShipmentCreationOptionsInput,
} from "../orders";
import {
    clearShipmentClaim,
    findShipmentByRequestKey,
    parseShipmentMetadata,
    SENDABLE_ORDER_STATUSES,
} from "./shared";
import { recordCourierBookingFulfilment, recordOrderFulfilment } from "./ledger";

/**
 * The order still has ship units to send: what a courier parcel carries (a
 * pickup, a service or a digital line never ships), as the order's listed
 * `send` action says.
 */
function shipUnitsLeftCondition(orderId: string) {
    return sql`EXISTS (SELECT 1 FROM ${orderItems} WHERE ${orderItems.orderId} = ${orderId}
        AND ${orderItems.fulfillmentType} = 'ship' AND ${orderItems.quantity} > ${orderItems.fulfilledQuantity})`;
}

const NOTHING_TO_SHIP_MESSAGE = "Nothing on this order ships: a pickup, a service or a digital item needs no courier.";

const SENDS_UNPAID_MESSAGE = "This order isn't paid, and the courier can't collect the money: it isn't a cash on delivery order. Get it paid first, or open the order to send it anyway.";

function createShipmentClaimId(): string {
    return `shp_${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`;
}

async function holdShipmentClaimForReconciliation(db: Database, orderId: string, claimId: string): Promise<void> {
    await db
        .update(orders)
        .set({
            shipmentClaimExpiresAt: null,
            updatedAt: sql`unixepoch()`,
        })
        .where(and(
            eq(orders.id, orderId),
            eq(orders.shipmentClaimId, claimId),
        ));
}

/**
 * Settles a claim whose lease ran out: an attempt that left no row, or a
 * failed or cancelled one, releases the order; anything else (a `creating`
 * row whose invocation died, or a booked row the order never caught up with)
 * becomes a reconciliation the dashboard resolves, held without expiry. The
 * reconciliation and the hold are written only while the order still holds
 * this claim and the row still shows the status read here, so a finisher
 * that lost a race to another never re-marks a shipment the other finished
 * (`changed`: read the order again).
 */
export async function resolveExpiredShipmentClaim(
    db: Database,
    orderId: string,
    claimId: string,
): Promise<{ blocked: true; changed?: true; result: Record<string, unknown> } | { blocked: false }> {
    const shipment = await db
        .select({
            id: deliveryShipments.id,
            status: deliveryShipments.status,
            externalId: deliveryShipments.externalId,
            trackingId: deliveryShipments.trackingId,
            metadata: deliveryShipments.metadata,
        })
        .from(deliveryShipments)
        .where(eq(deliveryShipments.id, claimId))
        .get();

    if (!shipment || shipment.status === ShipmentStatus.FAILED || shipment.status === ShipmentStatus.CANCELLED) {
        await clearShipmentClaim(db, orderId, claimId);
        return { blocked: false };
    }

    const stillClaimed = sql`EXISTS (SELECT 1 FROM ${orders} WHERE ${orders.id} = ${orderId} AND ${orders.shipmentClaimId} = ${claimId})`;
    const statements: BatchItem<"sqlite">[] = [];
    if (shipment.status !== ShipmentStatus.RECONCILE_REQUIRED) {
        const outcomeUnknown = shipment.status === "creating" && !shipment.externalId && !shipment.trackingId;
        const reason = outcomeUnknown ? PROVIDER_OUTCOME_UNKNOWN : "expired_order_shipment_claim";
        const metadata = {
            ...parseShipmentMetadata(shipment.metadata),
            reconciliation: {
                required: true,
                reason,
                ...(outcomeUnknown ? {} : { providerStatus: shipment.status }),
                detectedAt: new Date().toISOString(),
            },
        };
        statements.push(shipmentMove(db, ShipmentStatus.RECONCILE_REQUIRED, "store", and(
            eq(deliveryShipments.id, claimId),
            eq(deliveryShipments.status, shipment.status),
            stillClaimed,
        ), {
            rawStatus: reason,
            metadata: JSON.stringify(metadata),
        }).returning({ id: deliveryShipments.id }) as BatchItem<"sqlite">);
    }
    statements.push(db.update(orders).set({
        shipmentClaimExpiresAt: null,
        updatedAt: sql`unixepoch()`,
    }).where(and(
        eq(orders.id, orderId),
        eq(orders.shipmentClaimId, claimId),
        sql`EXISTS (SELECT 1 FROM ${deliveryShipments} WHERE ${deliveryShipments.id} = ${claimId} AND ${deliveryShipments.status} = ${ShipmentStatus.RECONCILE_REQUIRED})`,
    )).returning({ id: orders.id }) as BatchItem<"sqlite">);
    const results = await safeBatch(db, statements) as Array<{ id: string }[]>;
    const result = {
        orderId,
        success: false,
        reconciliationRequired: true,
        shipmentId: claimId,
        error: "Previous shipment creation attempt requires reconciliation before retry.",
    };
    // Another finisher moved the order or the row first: nothing was written here.
    if (results.some((rows) => !rows || rows.length === 0)) return { blocked: true, changed: true, result };
    return { blocked: true, result };
}

export async function bulkShipOrders(
    db: Database,
    orderIds: string[],
    providerId: string,
    options: ShipmentCreationOptionsInput | undefined,
    encryptionKey?: string,
    /** The request's couriers (the active courier apps'); absent: none. */
    couriers?: CourierProvidersSource,
) {
    const parsedInput = bulkShipOrderSchema.safeParse({
        orderIds,
        providerId,
        options,
    });
    if (!parsedInput.success) {
        throw new ValidationError(
            parsedInput.error.issues[0]?.message ?? "Invalid bulk shipment request",
        );
    }
    const validatedOrderIds = parsedInput.data.orderIds;
    const validatedProviderId = parsedInput.data.providerId;
    const validatedOptions = parsedInput.data.options ?? {};
    const results = [];
    const providerReadiness = await getDeliveryProviderActionReadiness(
        db,
        validatedProviderId,
        encryptionKey,
        couriers,
    );
    if (!providerReadiness.ready) {
        return validatedOrderIds.map((orderId) => ({
            orderId,
            success: false,
            error: providerReadiness.message,
        }));
    }
    // Options the courier does not take refuse every order before any is claimed (a claim moves the order's revision).
    const refusedOptions = validatedOptions.bookingOptions
        ? refusedBookingOptions(providerReadiness.courier, validatedOptions.bookingOptions)
        : null;
    if (refusedOptions) {
        return validatedOrderIds.map((orderId) => ({ orderId, success: false, error: refusedOptions }));
    }

    for (const orderId of validatedOrderIds) {
        try {
            const order = await db.select({
                status: orders.status,
                version: orders.version,
                shipmentClaimId: orders.shipmentClaimId,
                shipmentClaimExpiresAt: orders.shipmentClaimExpiresAt,
                paymentMethod: orders.paymentMethod,
                paymentTermsDays: orders.paymentTermsDays,
                balanceDue: orders.balanceDueMinor,
                paymentPlanStatus: orderPaymentPlanStatusSql(orderId),
                shipsSomething: sql<number>`CASE WHEN ${shipUnitsLeftCondition(orderId)} THEN 1 ELSE 0 END`.mapWith(Number),
            }).from(orders).where(eq(orders.id, orderId)).get();
            if (!order) throw new NotFoundError(`Order ${orderId} not found`);
            await assertNoRefundLocksOrder(db, orderId, {
                message: "Order has an active refund operation. Complete or reconcile the refund before shipping this order.",
            });
            await assertNoActivePaymentSessionAttempt(db, orderId);
            if (order.status === OrderStatus.SHIPPED) {
                await recordCourierBookingFulfilment(db, orderId, order.shipmentClaimId ?? null);
                const availabilityTransitionVariantIds = await reconcileInventoryForStatus(
                    db,
                    orderId,
                    OrderStatus.SHIPPED,
                );
                if (order.shipmentClaimId) {
                    await clearShipmentClaim(db, orderId, order.shipmentClaimId);
                }
                results.push({
                    orderId,
                    success: true,
                    message: "Order already shipped; inventory reconciled",
                    availabilityTransitionVariantIds,
                });
                continue;
            }
            if (isShipmentClaimLeaseLive(order)) {
                results.push({ orderId, success: false, error: SHIPMENT_CLAIM_CONFLICT_MESSAGE });
                continue;
            }
            if (order.shipmentClaimId) {
                const expiredClaim = await resolveExpiredShipmentClaim(db, orderId, order.shipmentClaimId);
                if (expiredClaim.blocked) {
                    results.push(expiredClaim.result);
                    continue;
                }
            }
            validateTransition("order", order.status, OrderStatus.SHIPPED);
            await assertOrderNotOnHold(db, orderId);
            if (!order.shipsSomething) {
                results.push({ orderId, success: false, error: NOTHING_TO_SHIP_MESSAGE });
                continue;
            }
            if (!validatedOptions.sendUnpaid && sendsUnpaid(order)) {
                results.push({ orderId, success: false, error: SENDS_UNPAID_MESSAGE });
                continue;
            }

            const claimId = createShipmentClaimId();
            const claimResult = await db.update(orders).set({
                shipmentClaimId: claimId,
                shipmentClaimExpiresAt: sql`unixepoch() + ${SHIPMENT_CLAIM_LEASE_SECONDS}`,
                version: order.version + 1,
                updatedAt: sql`unixepoch()`,
            }).where(and(
                eq(orders.id, orderId),
                eq(orders.version, order.version),
                eq(orders.status, order.status),
                noActiveShipmentClaimCondition(),
                noOpenOrderHoldCondition(orderId),
                noRefundLocksOrderForIdCondition(orderId),
                noActivePaymentSessionAttemptForOrderIdCondition(orderId),
                shipUnitsLeftCondition(orderId),
            )).returning({ id: orders.id });

            if (claimResult.length === 0) {
                results.push({ orderId, success: false, error: "Order was modified concurrently" });
                continue;
            }

            const shipment = await createShipment(
                db,
                orderId,
                validatedProviderId,
                validatedOptions,
                encryptionKey,
                { shipmentId: claimId, couriers },
            );
            if (shipment.reconciliationRequired) {
                await holdShipmentClaimForReconciliation(db, orderId, claimId);
                results.push({
                    orderId,
                    success: false,
                    shipmentId: claimId,
                    reconciliationRequired: true,
                    error: shipment.message,
                });
                continue;
            }
            let availabilityTransitionVariantIds: string[] = [];
            if (shipment.success) {
                // CAS update first — only apply inventory if we win the version check
                const casResult = await db.update(orders).set({
                    status: OrderStatus.SHIPPED,
                    version: order.version + 2,
                    updatedAt: sql`unixepoch()`,
                }).where(and(
                    eq(orders.id, orderId),
                    eq(orders.version, order.version + 1),
                    eq(orders.shipmentClaimId, claimId),
                )).returning({ id: orders.id });

                if (casResult.length === 0) {
                    await markShipmentReconciliationRequired(
                        db,
                        claimId,
                        "order_final_cas_conflict",
                        shipment.data,
                        "Order was modified concurrently after provider shipment creation",
                    );
                    await holdShipmentClaimForReconciliation(db, orderId, claimId);
                    results.push({
                        orderId,
                        success: false,
                        shipmentId: claimId,
                        reconciliationRequired: true,
                        error: "Shipment was created but order finalization requires reconciliation",
                    });
                    continue;
                }

                try {
                    await recordCourierBookingFulfilment(db, orderId, claimId);
                    availabilityTransitionVariantIds = await reconcileInventoryForStatus(
                        db,
                        orderId,
                        OrderStatus.SHIPPED,
                    );
                    await clearShipmentClaim(db, orderId, claimId);
                } catch (error: unknown) {
                    await markShipmentReconciliationRequired(
                        db,
                        claimId,
                        "order_status_inventory_reconcile_failed",
                        {
                            externalId: shipment.data?.externalId,
                            trackingId: shipment.data?.trackingId,
                            status: shipment.data?.status ?? ShipmentStatus.PENDING,
                            metadata: {
                                ...(shipment.data?.metadata ?? {}),
                                orderStatusSync: {
                                    shipmentStatus: shipment.data?.status ?? ShipmentStatus.PENDING,
                                    orderStatus: OrderStatus.SHIPPED,
                                    failedStep: "inventory_reconciliation",
                                },
                            },
                        },
                        error,
                    );
                    await holdShipmentClaimForReconciliation(db, orderId, claimId);
                    results.push({
                        orderId,
                        success: false,
                        shipmentId: claimId,
                        reconciliationRequired: true,
                        error: "Shipment was created but inventory reconciliation requires repair",
                    });
                    continue;
                }
            } else {
                await clearShipmentClaim(db, orderId, claimId);
            }
            results.push({
                orderId,
                success: shipment.success,
                shipment: shipment.success ? shipment : undefined,
                error: shipment.success ? undefined : shipment.message,
                availabilityTransitionVariantIds,
            });
        } catch (error: unknown) {
            results.push({ orderId, success: false, error: error instanceof Error ? error.message : String(error) });
        }
    }
    return results;
}

/** One order's own-rider parcel from a bulk "Mark as sent". */
export interface BulkFulfilledParcel {
    shipmentId: string;
    /** What the parcel holds, for the timeline. */
    lines: Array<{ itemId: string; quantity: number }>;
    statusChange?: { orderId: string; previousStatus: string; newStatus: string; version: number };
    /** Internal cache signal; API responses must not expose it. */
    availabilityTransitionVariantIds: string[];
}

/**
 * Refuses a selection of which no order can be sent, so nobody approves a
 * change that would do nothing. An order the selection cannot send among
 * others it can is still answered for itself when it runs. Writes nothing.
 */
export async function prepareBulkFulfillOrders(db: Database, orderIds: readonly string[]): Promise<void> {
    const ready = await db.select({ id: orders.id }).from(orders)
        .where(and(sql`${orders.id} IN (SELECT value FROM json_each(${JSON.stringify(orderIds)}))`, eq(orders.status, OrderStatus.CONFIRMED)))
        .limit(1).get();
    if (!ready) throw new ValidationError("None of these orders can be sent: confirm them first, or they were already sent.");
}

/**
 * Own-courier "Mark as sent" for whole confirmed orders. With a request key,
 * running the same selection again reports the orders it already sent as done.
 */
export async function bulkFulfillOrders(
    db: Database,
    orderIds: readonly string[],
    options: { courierName?: string; note?: string; requestKey?: string },
) {
    const results: Array<BulkOrderActionResult & { shipment?: BulkFulfilledParcel }> = [];
    const shipmentKey = options.requestKey ? `bulk:${options.requestKey}` : null;
    for (const orderId of orderIds) {
        try {
            const order = await db.select({ status: orders.status }).from(orders).where(eq(orders.id, orderId)).get();
            if (!order) throw new NotFoundError("Order not found");
            if (shipmentKey && await findShipmentByRequestKey(db, orderId, shipmentKey)) {
                results.push({ orderId, success: true });
                continue;
            }
            if (order.status !== OrderStatus.CONFIRMED) {
                results.push({
                    orderId,
                    success: false,
                    error: SENDABLE_ORDER_STATUSES.has(order.status)
                        ? "This order was already sent."
                        : "Confirm the order before sending it.",
                });
                continue;
            }
            const sent = await recordOrderFulfilment(db, orderId, {
                requestKey: shipmentKey ?? `bulk:${crypto.randomUUID()}`,
                kind: "ship",
                parcel: { courierName: options.courierName, note: options.note },
            }, { type: "admin", id: null });
            results.push({
                orderId,
                success: true,
                shipment: {
                    shipmentId: sent.shipmentId ?? sent.fulfillmentId,
                    lines: sent.lines.map((line) => ({ itemId: line.orderItemId, quantity: line.quantity })),
                    statusChange: sent.statusChange,
                    availabilityTransitionVariantIds: sent.availabilityTransitionVariantIds,
                },
            });
        } catch (error: unknown) {
            results.push({ orderId, success: false, error: error instanceof Error ? error.message : "Couldn't send this order." });
        }
    }
    return results;
}
