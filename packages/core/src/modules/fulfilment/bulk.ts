// Bulk shipping and bulk fulfilment actions.
import type { Database } from "@scalius/database/client";
import {
    orders,
    deliveryShipments,
    OrderStatus,
    ShipmentStatus,
} from "@scalius/database/schema";
import {
  type CourierProvidersSource,
  createShipment,
  getDeliveryProviderActionReadiness,
  markShipmentReconciliationRequired,
  paperRow,
  storePaper,
  refusedBookingOptions,
  PROVIDER_OUTCOME_UNKNOWN,
  shipmentMove,
  type ShipmentResult,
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
  shipUnitsLeftCondition,
  canTransitionTo,
  writeOrderRows,
} from "../order-kernel";
import { sql, eq, and } from "drizzle-orm";
import { unsendableStatus } from "@scalius/shared/bulk-order-refusals";
import { sendsUnpaid } from "@scalius/shared/order-admin-actions";
import { orderDueMinor } from "@scalius/shared/order-due";
import type { BatchItem } from "drizzle-orm/batch";
import { AppError, NotFoundError, ValidationError } from "@scalius/core/errors";
import {
  assertOrderNotOnHold,
  type BulkOrderActionResult,
  refusalOfError,
  refusedOrder,
  bulkShipOrderSchema,
  noOpenCancelRequestCondition,
  noOpenOrderHoldCondition,
  reconcileInventoryForStatus,
  refusedCancelRequested,
  type ShipmentCreationOptionsInput,
} from "../orders";
import {
    clearShipmentClaim,
    findShipmentByRequestKey,
    parseShipmentMetadata,
} from "./shared";
import { commitCourierBooking, newShipmentId, recordCourierBookingFulfilment, recordOrderFulfilment } from "./ledger";

/** What became of one order of a courier booking request. */
export type CourierBookingResult = BulkOrderActionResult & {
    message?: string;
    shipmentId?: string;
    /** The parcel is with the courier, or may be: staff finish or check it on the order. */
    reconciliationRequired?: boolean;
    shipment?: ShipmentResult;
    /** The messages that committed with the parcel, for the caller's sender. */
    outboxIds?: string[];
    /** Internal cache signal; API responses must not expose it. */
    availabilityTransitionVariantIds?: string[];
};

/** Why staff finish a booking: the courier has the parcel, the order does not know it yet. */
const BOOKING_NOT_FINISHED = "booking_not_finished";

const NOTHING_TO_SHIP_MESSAGE = "Nothing on this order is left to ship: it was sent or refunded, or needs no courier (a pickup, a service, a digital item).";

const SENDS_UNPAID_MESSAGE = "This order isn't paid, and the courier can't collect the money: it isn't a cash on delivery order. Get it paid first, or open the order to send it anyway.";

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
): Promise<{ blocked: true; changed?: true; result: CourierBookingResult } | { blocked: false }> {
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
    const results = await writeOrderRows(db, orderId, statements) as Array<{ id: string }[]>;
    const result = {
        orderId,
        success: false as const,
        reconciliationRequired: true,
        shipmentId: claimId,
        code: "courier_check" as const,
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
    /** Who booked, for the timeline. */
    actorId: string | null = null,
    /** One order staff opened and chose: booked though its buyer asked to cancel. A run over many leaves such an order. */
    chosen = false,
): Promise<CourierBookingResult[]> {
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
    const results: CourierBookingResult[] = [];
    const providerReadiness = await getDeliveryProviderActionReadiness(
        db,
        validatedProviderId,
        encryptionKey,
        couriers,
    );
    if (!providerReadiness.ready) {
        return validatedOrderIds.map((orderId) => refusedOrder(orderId, "courier_not_ready", providerReadiness.message));
    }
    // Options the courier does not take refuse every order before any is claimed (a claim moves the order's revision).
    const refusedOptions = validatedOptions.bookingOptions
        ? refusedBookingOptions(providerReadiness.courier, validatedOptions.bookingOptions)
        : null;
    if (refusedOptions) {
        return validatedOrderIds.map((orderId) => refusedOrder(orderId, "courier_options", refusedOptions));
    }

    const goesOn = (orderId: string) => chosen ? sql`1 = 1` : noOpenCancelRequestCondition(orderId);
    /** The papers on their way to the storage, side by side: one that hangs holds the run up once, not once a parcel. */
    const papers: Promise<void>[] = [];
    for (const orderId of validatedOrderIds) {
        try {
            const order = await db.select({
                status: orders.status,
                version: orders.version,
                shipmentClaimId: orders.shipmentClaimId,
                shipmentClaimExpiresAt: orders.shipmentClaimExpiresAt,
                paymentMethod: orders.paymentMethod,
                paymentTermsDays: orders.paymentTermsDays,
                paymentStatus: orders.paymentStatus,
                balanceDueMinor: orders.balanceDueMinor,
                paymentPlanStatus: orderPaymentPlanStatusSql(orderId),
                shipsSomething: sql<number>`CASE WHEN ${shipUnitsLeftCondition(orderId)} THEN 1 ELSE 0 END`.mapWith(Number),
                cancelRequested: sql<number>`CASE WHEN ${goesOn(orderId)} THEN 0 ELSE 1 END`.mapWith(Number),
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
                results.push(refusedOrder(orderId, "courier_check", SHIPMENT_CLAIM_CONFLICT_MESSAGE));
                continue;
            }
            if (order.shipmentClaimId) {
                const expiredClaim = await resolveExpiredShipmentClaim(db, orderId, order.shipmentClaimId);
                if (expiredClaim.blocked) {
                    results.push(expiredClaim.result);
                    continue;
                }
            }
            if (order.status !== OrderStatus.SHIPPED && !canTransitionTo("order", order.status, OrderStatus.SHIPPED)) {
                results.push(refusedOrder(orderId, unsendableStatus(order.status), order.status === OrderStatus.PENDING ? "Confirm the order before sending it." : `This order is ${order.status}, so it can't be sent.`));
                continue;
            }
            await assertOrderNotOnHold(db, orderId);
            if (order.cancelRequested) {
                results.push(refusedCancelRequested(orderId));
                continue;
            }
            if (!order.shipsSomething) {
                results.push(refusedOrder(orderId, "nothing_to_ship", NOTHING_TO_SHIP_MESSAGE));
                continue;
            }
            if (!validatedOptions.sendUnpaid && sendsUnpaid({ ...order, balanceDue: orderDueMinor(order) })) {
                results.push(refusedOrder(orderId, "money_due", SENDS_UNPAID_MESSAGE));
                continue;
            }

            const claimId = newShipmentId();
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
                goesOn(orderId),
                noRefundLocksOrderForIdCondition(orderId),
                noActivePaymentSessionAttemptForOrderIdCondition(orderId),
                shipUnitsLeftCondition(orderId),
            )).returning({ id: orders.id });

            if (claimResult.length === 0) {
                results.push(refusedOrder(orderId, "order_changed", "Order was modified concurrently"));
                continue;
            }

            const { paper, ...shipment } = await createShipment(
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
                    ...refusedOrder(orderId, shipment.code ?? "courier_no_answer", shipment.message),
                    shipmentId: claimId,
                    reconciliationRequired: true,
                });
                continue;
            }
            if (!shipment.booking) {
                await clearShipmentClaim(db, orderId, claimId);
                results.push(refusedOrder(orderId, shipment.code ?? "failed", shipment.message));
                continue;
            }
            try {
                const { outboxIds = [], availabilityTransitionVariantIds } = await commitCourierBooking(db, {
                    orderId, shipmentId: claimId, from: "creating", booking: shipment.booking, paper, courierName: providerReadiness.courier.label, actorId,
                });
                results.push({ orderId, success: true, shipment, outboxIds, availabilityTransitionVariantIds });
            } catch (error: unknown) {
                // Booked, and the order could not take it (stock gone meanwhile, a changed order): staff finish it.
                // When even that fails, the "creating" row still keeps a second booking away.
                await markShipmentReconciliationRequired(db, claimId, BOOKING_NOT_FINISHED, shipment.data, error, shipment.booking).catch(() => undefined);
                await holdShipmentClaimForReconciliation(db, orderId, claimId);
                // A lookup may have found this booking first: its paper, or the name of its file, stays.
                if (paper) paper.objectKey = (await paperRow(db, claimId, paper).catch(() => []))[0]?.objectKey ?? null;
                results.push({
                    ...refusedOrder(orderId, "booking_to_finish", `The courier booked this parcel, but the order couldn't be marked sent${error instanceof AppError ? `: ${error.message}` : "."} Open the order to finish it.`),
                    shipmentId: claimId,
                    reconciliationRequired: true,
                });
            }
            // The booking stands whatever becomes of its paper, and the next one does not wait for it.
            if (paper) papers.push(storePaper(db, claimId, paper));
        } catch (error: unknown) {
            results.push(refusalOfError(orderId, error));
        }
    }
    await Promise.all(papers);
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
        .where(and(sql`${orders.id} IN (SELECT value FROM json_each(${JSON.stringify(orderIds)}))`, eq(orders.status, OrderStatus.CONFIRMED), noOpenCancelRequestCondition(sql`${orders.id}`)))
        .limit(1).get();
    if (!ready) throw new ValidationError("None of these orders can be sent: confirm them first, or they were already sent, or their customers asked to cancel them.");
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
            const goesOn = noOpenCancelRequestCondition(orderId);
            const order = await db.select({ status: orders.status, cancelRequested: sql<number>`CASE WHEN ${goesOn} THEN 0 ELSE 1 END`.mapWith(Number) }).from(orders).where(eq(orders.id, orderId)).get();
            if (!order) throw new NotFoundError("Order not found");
            if (shipmentKey && await findShipmentByRequestKey(db, orderId, shipmentKey)) {
                results.push({ orderId, success: true });
                continue;
            }
            if (order.status !== OrderStatus.CONFIRMED) {
                const code = unsendableStatus(order.status);
                results.push(refusedOrder(orderId, code, code === "already_sent" ? "This order was already sent."
                    : code === "order_closed" ? "A cancelled, returned or refunded order can't be sent." : "Confirm the order before sending it."));
                continue;
            }
            if (order.cancelRequested) {
                results.push(refusedCancelRequested(orderId));
                continue;
            }
            const sent = await recordOrderFulfilment(db, orderId, {
                requestKey: shipmentKey ?? `bulk:${crypto.randomUUID()}`,
                kind: "ship",
                parcel: { courierName: options.courierName, note: options.note },
            }, { type: "admin", id: null }, goesOn);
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
            results.push(refusalOfError(orderId, error));
        }
    }
    return results;
}
