// Delivery outcomes: delivered, and COD collected, failed or returned.
import { buildBatchGuard, isBatchGuardError, type Database } from "@scalius/database/client";
import {
    codTracking,
    orders,
    orderItems,
    deliveryShipments,
    OrderStatus,
    FulfillmentStatus,
    ShipmentStatus,
    paymentPlans,
    paymentSessionAttempts,
    PaymentStatus,
} from "@scalius/database/schema";
import {
  assertCodMove,
  BUILT_IN_PAYMENT_PROVIDERS,
  CASH_ON_DELIVERY_AMOUNT_REASON,
  COD_PAYMENT_METHOD,
  createCODTrackingInsertValues,
  heldPaymentIdSql,
  letHoldGoStatements,
  codMoveStatement,
  prepareCODCollection,
  recordCODFailure,
  requestSessionCancelStatement,
  resolveOrderCurrencySnapshot,
  onCashOnDeliveryIncrementMinor,
  validateCODCollectionDetails,
} from "../payments";
import {
  assertNoActivePaymentSessionAttempt,
  assertNoRefundLocksOrder,
  assertNoActiveShipmentClaim,
  noActivePaymentSessionAttemptForOrderIdCondition,
  noRefundLocksOrderForIdCondition,
  turnOffPayLinksStatements,
  validateTransition,
  shipmentClaimShipmentStatusSql,
  unitsLeftSql,
  writeOrderRows,
} from "../order-kernel";
import { sql, eq, and, inArray, isNull, ne, type SQL } from "drizzle-orm";
import { AppError, NotFoundError, ValidationError, ConflictError } from "@scalius/core/errors";
import { fromMinor } from "@scalius/shared/money";
import {
  applyOrderStatusChange,
  approveOrderReturn,
  assertOrderCodActionAllowed,
  buildOrderEventInsert,
  createOrderReturn,
  getOrderReturn,
  getRecordedCodCollection,
  listOrderReturns,
  newOrderEventId,
  orderActionFactsSelection,
  orderActionsFromFacts,
  type OrderActionFactsRow,
  orderEventIdForRequest,
  type OrderStatusChangeOptions,
  type StatusUpdateResult,
} from "../orders";
import { buildOrderNotificationOutboxInsert } from "../notifications";
import { shipmentMove } from "../delivery";

/**
 * Every read and refusal of a cash on delivery outcome, writing nothing: the
 * order, and for each action what it records. An agent's COD outcome is
 * prepared before the merchant is asked to approve it, and `processCodAction`
 * runs this plan.
 */
export async function prepareCodAction(db: Database, orderId: string, body: Record<string, unknown>) {
    const order = await db.select({
        status: orders.status,
        fulfillmentStatus: orders.fulfillmentStatus,
        requiresShipping: orders.requiresShipping,
        version: orders.version,
        totalAmountMinor: orders.totalAmountMinor,
        paidAmountMinor: orders.paidAmountMinor,
        balanceDueMinor: orders.balanceDueMinor,
        paymentStatus: orders.paymentStatus,
        heldPaymentId: heldPaymentIdSql(orderId),
        currencyCode: orders.currencyCode,
        currencyDecimalPlaces: orders.currencyDecimalPlaces,
        inventoryAction: orders.inventoryAction,
        shipmentClaimId: orders.shipmentClaimId,
        shipmentClaimExpiresAt: orders.shipmentClaimExpiresAt,
        // The claim's own attempt row: an expired claim with none (or a failed one) does not lock.
        shipmentClaimShipmentStatus: shipmentClaimShipmentStatusSql(),
    }).from(orders).where(eq(orders.id, orderId)).get();
    if (!order) throw new NotFoundError("Order not found");
    const currency = resolveOrderCurrencySnapshot(order);
    assertNoActiveShipmentClaim(order);
    await assertNoRefundLocksOrder(db, orderId);
    await assertNoActivePaymentSessionAttempt(db, orderId);

    switch (body.action) {
        case "start": {
            const facts = await db.select({ ...orderActionFactsSelection(), version: orders.version }).from(orders)
                .where(and(eq(orders.id, orderId), isNull(orders.deletedAt))).get();
            if (!facts) throw new NotFoundError("Order not found");
            const { start } = orderActionsFromFacts(facts as OrderActionFactsRow).cod;
            if (!start.available) {
                throw new ConflictError(start.reason === "not_cash_on_delivery"
                    ? "This order holds a download or a gift card, which is sent once it's paid, so it can't be paid in cash at the door. Ask the buyer to pay from their order page, or cancel it and make a new cash order without that item."
                    : start.reason === "nothing_due" ? "Nothing is due on this order." : "This order can't be changed to cash on delivery.",
                { reason: start.reason });
            }
            const cashIssue = BUILT_IN_PAYMENT_PROVIDERS.amountIssue(COD_PAYMENT_METHOD, order.balanceDueMinor, order.currencyCode);
            if (cashIssue) throw new ValidationError(cashIssue, { reason: CASH_ON_DELIVERY_AMOUNT_REASON });
            return { action: "start" as const, order: { ...order, balanceDueMinor: facts.balanceDueMinor, paidAmountMinor: facts.paidAmountMinor }, currency, previousMethod: facts.paymentMethod };
        }
        case "collected": {
            assertOrderCodActionAllowed(order.status, "collected", { requiresShipping: order.requiresShipping });
            const requestedAmount = body.collectedAmountMinor;
            if (typeof requestedAmount !== "number" || requestedAmount <= 0) {
                throw new ValidationError("COD collected amount must be greater than zero.");
            }
            const requestedAmountMinor = onCashOnDeliveryIncrementMinor(requestedAmount, currency);
            const existingCodCollection = await getRecordedCodCollection(db, orderId, currency);
            const collection = existingCodCollection
                ? null
                : validateCODCollectionDetails(order, {
                    collectedBy: body.collectedBy as string,
                    collectedAmountMinor: requestedAmountMinor,
                });

            if (existingCodCollection && (order.status === OrderStatus.DELIVERED || order.status === OrderStatus.COMPLETED)) {
                // Another tab (or person) already did this: say so, record nothing (R3-ORD-10).
                throw new AppError(
                    409,
                    "conflict",
                    `Cash for this order was already recorded as collected by ${existingCodCollection.collectedBy}.`,
                    { reason: "cod_already_collected", collectedBy: existingCodCollection.collectedBy },
                );
            }
            if (existingCodCollection) {
                if (existingCodCollection.amountMinor !== requestedAmountMinor) {
                    throw new ValidationError("COD collection was already recorded with a different amount.", {
                        recordedAmountMinor: existingCodCollection.amountMinor,
                        collectedAmountMinor: requestedAmountMinor,
                    });
                }
                const requestedCollector = typeof body.collectedBy === "string"
                    ? body.collectedBy.trim()
                    : "";
                if (!requestedCollector || existingCodCollection.collectedBy !== requestedCollector) {
                    throw new ValidationError(
                        "Cash collection was already recorded by a different collector.",
                    );
                }
            }
            const collected = {
                orderId,
                collectedBy: collection?.collectedBy ?? existingCodCollection!.collectedBy,
                collectedAmountMinor: collection?.collectedAmountMinor ?? existingCodCollection!.amountMinor,
                receiptUrl: body.receiptUrl as string | undefined,
            };
            return { action: "collected" as const, order, currency, collected };
        }
        case "failed": {
            // A part-sent order has a parcel out too: its failed attempt is recorded the same way.
            const partSent = order.status === OrderStatus.CONFIRMED && order.fulfillmentStatus === FulfillmentStatus.PARTIAL;
            if (!partSent) assertOrderCodActionAllowed(order.status, "failed");
            await assertCodMove(db, orderId, "failed");
            return { action: "failed" as const, order, currency };
        }
        default:
            throw new ValidationError("Invalid action");
    }
}

/**
 * Records a cash on delivery outcome (`prepareCodAction`, then its write).
 * Collected writes its timeline line and customer message (`outboxIds`, for
 * the caller's sender) in the same batch as the change. A parcel that came
 * back is no cash outcome: `takeParcelBack`.
 */
export async function processCodAction(
    db: Database,
    orderId: string,
    body: Record<string, unknown>,
    /**
     * `expectedVersion`: collect only while the order is at the revision the caller's amount was read at.
     * `onlyWhile`: a condition of the caller's own that the cash's write batch must still find true, for
     * facts that move without the order's revision (parcel reports, buyer requests, holds).
     */
    context: { actorId?: string | null; expectedVersion?: number; onlyWhile?: SQL } = {},
): Promise<{ message: string; availabilityTransitionVariantIds: string[]; outboxIds: string[]; returnId?: string }> {
    const plan = await prepareCodAction(db, orderId, body);
    switch (plan.action) {
        case "start":
            await startCashOnDelivery(db, orderId, plan, context.actorId ?? null);
            return { message: "The order is now cash on delivery", availabilityTransitionVariantIds: [], outboxIds: [] };
        case "collected": {
            const { collected, currency, order } = plan;
            // Cash is handed over at the door, so a shipped order becomes
            // delivered (a completed one stays so). Collection never skips the shipment (ORD-01). The
            // cash record, the delivered status, its stock, the timeline line
            // and the customer message are one batch: a death between them
            // cannot leave a delivered order without its cash or its stock.
            const completed = order.status === OrderStatus.COMPLETED;
            const result = await applyOrderStatusChange(db, orderId, completed ? OrderStatus.COMPLETED : OrderStatus.DELIVERED, { expectedVersion: context.expectedVersion }, {
                generic: false,
                before: async () => {
                    const prepared = await prepareCODCollection(db, collected);
                    if (prepared.alreadyRecorded) return null;
                    if (!context.onlyWhile) return prepared;
                    return { ...prepared, statements: [buildBatchGuard(db, context.onlyWhile, CASH_PRECONDITION_GUARD), ...prepared.statements] };
                },
                // Delivered before its cash came in: the buyer already heard, and only the timeline has news.
                recordUnchanged: true,
                event: {
                    kind: "cod_collected",
                    actorId: context.actorId ?? null,
                    // One collection per order: a repeat writes no second line.
                    requestKey: "cod-collected",
                    data: { amount: fromMinor(collected.collectedAmountMinor, currency.decimalPlaces), collectedBy: collected.collectedBy },
                },
                ...(completed ? {} : {
                    notify: {
                        source: "orders-cod-action",
                        notificationType: "order_delivered" as const,
                        dedupeKey: `cod:${orderId}:collected`,
                    },
                }),
            }).catch((error: unknown) => {
                if (isBatchGuardError(error, CASH_PRECONDITION_GUARD)) throw new ConflictError("This order changed. Reload to see the latest.");
                throw error;
            });
            return {
                message: "COD collection recorded",
                availabilityTransitionVariantIds: result.availabilityTransitionVariantIds,
                outboxIds: result.outboxIds ?? [],
            };
        }
        case "failed": {
            const failResult = await recordCODFailure(db, { orderId, reason: body.reason as "other" | "not_home" | "refused" | "no_cash" | "wrong_address", notes: body.notes as string | undefined });
            if (!failResult.success) throw new ValidationError(failResult.error || "COD failure recording failed");
            await failOpenOwnCourierParcels(db, orderId);
            return {
                message: "COD failure recorded",
                availabilityTransitionVariantIds: [],
                outboxIds: [],
            };
        }
    }
}

const CASH_START_CONFLICT = "cash_start_conflict";
const CASH_PRECONDITION_GUARD = "cash_precondition_lost";

/**
 * An unpaid online order becomes a cash order, in one batch that holds only
 * while it is the order read and no payment of it is under way: its method,
 * its cash record, a deposit nobody paid dropped (also one a small total had
 * done: a larger one would ask for it again), the payment pages the buyer
 * left open closed (the drain ends them at their provider), a card held for it
 * let go, the payment links sent before turned off, and the timeline line. Money that still arrives
 * online pays the order, and the courier is then told less.
 */
async function startCashOnDelivery(
    db: Database,
    orderId: string,
    plan: Extract<Awaited<ReturnType<typeof prepareCodAction>>, { action: "start" }>,
    actorId: string | null,
): Promise<void> {
    const { order, currency, previousMethod } = plan;
    const nextVersion = order.version + 1;
    const unpaid = and(
        eq(orders.id, orderId),
        eq(orders.version, order.version),
        noRefundLocksOrderForIdCondition(orderId),
        noActivePaymentSessionAttemptForOrderIdCondition(orderId),
        sql`NOT EXISTS (SELECT 1 FROM ${paymentSessionAttempts} WHERE ${paymentSessionAttempts.orderId} = ${orderId}
            AND ${paymentSessionAttempts.status} = 'provider_processing')`,
    )!;
    try {
        await writeOrderRows(db, orderId, [
            buildBatchGuard(db, sql`EXISTS (SELECT 1 FROM ${orders} WHERE ${unpaid})`, CASH_START_CONFLICT),
            db.update(orders).set({
                paymentMethod: COD_PAYMENT_METHOD,
                paymentKind: null,
                paymentStatus: order.paidAmountMinor > 0 ? PaymentStatus.PARTIAL : PaymentStatus.UNPAID,
                version: nextVersion,
                updatedAt: sql`unixepoch()`,
            }).where(eq(orders.id, orderId)),
            db.insert(codTracking).values(createCODTrackingInsertValues(orderId)).onConflictDoNothing({ target: codTracking.orderId }),
            db.delete(paymentPlans).where(and(eq(paymentPlans.orderId, orderId), isNull(paymentPlans.depositPaidAt))),
            requestSessionCancelStatement(db, orderId, sql`1 = 1`),
            ...await letHoldGoStatements(db, { orderId, heldPaymentId: order.heldPaymentId, reason: "The order is paid in cash instead" }),
            ...turnOffPayLinksStatements(db, orderId),
            buildOrderEventInsert(db, {
                id: newOrderEventId(),
                orderId,
                kind: "cod_started",
                actorId,
                data: { amount: fromMinor(order.balanceDueMinor, currency.decimalPlaces), previousMethod },
            }, sql`1 = 1`),
        ]);
    } catch (error) {
        if (!isBatchGuardError(error, CASH_START_CONFLICT)) throw error;
        throw new ConflictError("The customer is paying online right now, or this order changed. Reload it and check the payment before taking cash.");
    }
}

/**
 * Own-courier parcels follow what the merchant records for the order, so the
 * list, the detail page and the export agree: a failed attempt fails every
 * parcel still out (R2-ORD-05). Staff are those parcels' courier, so each is a
 * courier report of the shipment machine: a settled parcel keeps its state.
 * Courier-booked parcels keep the courier's own status.
 */
async function failOpenOwnCourierParcels(db: Database, orderId: string): Promise<void> {
    await writeOrderRows(db, orderId, [shipmentMove(db, ShipmentStatus.DELIVERY_FAILED, "courier", and(
        eq(deliveryShipments.orderId, orderId),
        eq(deliveryShipments.providerType, "manual"),
        sql`${deliveryShipments.providerId} IS NULL`,
        // A parcel already there is not written again.
        ne(deliveryShipments.status, ShipmentStatus.DELIVERY_FAILED),
    ), { rawStatus: ShipmentStatus.DELIVERY_FAILED })]);
}

/**
 * Delivered for an order paid online and sent in full by the merchant's own
 * rider. (Cash-on-delivery orders are delivered by recording the cash.)
 */
export async function markOrderDelivered(
    db: Database,
    orderId: string,
    /** The order version the caller read; a change since refuses (exact under the status write's version CAS). */
    options: { expectedVersion?: number } = {},
    /** The timeline line and customer message, written with the change. */
    record: Pick<OrderStatusChangeOptions, "event" | "notify"> = {},
): Promise<StatusUpdateResult> {
    const order = await db.select({ status: orders.status }).from(orders).where(eq(orders.id, orderId)).get();
    if (!order) throw new NotFoundError("Order not found");
    if (order.status === OrderStatus.DELIVERED || order.status === OrderStatus.COMPLETED) {
        return { message: "Already delivered", availabilityTransitionVariantIds: [] };
    }
    const left = await db.select({
        unsent: sql<number>`coalesce(sum(${unitsLeftSql()}), 0)`,
        sent: sql<number>`coalesce(sum(${orderItems.fulfilledQuantity}), 0)`,
    }).from(orderItems).where(and(
        eq(orderItems.orderId, orderId),
        eq(orderItems.fulfillmentType, "ship"),
    )).get();
    const unsent = Number(left?.unsent ?? 0);
    // A confirmed order whose last unsent units were refunded has nothing more to send either.
    const out = order.status === OrderStatus.SHIPPED || (order.status === OrderStatus.CONFIRMED && Number(left?.sent ?? 0) > 0);
    if (!out || unsent > 0) {
        throw new ValidationError(unsent === 1
            ? "1 item hasn't been sent yet. Send it first."
            : unsent > 1
                ? `${unsent} items haven't been sent yet. Send them first.`
                : "Send the order first.");
    }
    // A cash on delivery order may be delivered before its cash is remitted;
    // Collect cash records the money later (allowed on a delivered order).
    return applyOrderStatusChange(db, orderId, OrderStatus.DELIVERED, { expectedVersion: options.expectedVersion }, { generic: false, codCashPending: true, ...record });
}
