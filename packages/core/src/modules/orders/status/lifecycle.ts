// The order status kernel: validated status changes, inventory reconciliation, COD gates and cancel guards. Fulfilment actions call it.
import { cashForDueMinor } from "@scalius/shared/currency-policy";
import { buildBatchGuard, chunkForD1, isBatchGuardError, safeBatch, type Database } from "@scalius/database/client";
import { refusalOfBlock, type OrderRunRefusal } from "@scalius/shared/bulk-order-refusals";
import { refusalOfError, refusedCancelRequested, refusedOrder, type BulkOrderActionResult } from "../run-refusal";
import { orderHoldsNoMoney, orderMoneyDue, type OrderActionBlock, type OrderMoneyDue } from "@scalius/shared/order-admin-actions";
import type { BatchItem } from "drizzle-orm/batch";
import { buildOrderEventInsert, newOrderEventId, orderEventIdForRequest, type OrderEventKind } from "../timeline";
import {
    GIFT_CARD_PAYMENT_METHOD,
    buildGiftCardReleaseStatements,
    listHeldGiftCardTenders,
    type HeldGiftCardTender,
} from "../../gift-cards";
import {
    orders,
    orderItems,
    orderEvents,
    codTracking,
    deliveryShipments,
    CodStatus,
    OrderStatus,
    PaymentMethod,
    PaymentRecordStatus,
    PaymentStatus,
    ShipmentStatus,
    orderPayments,
} from "@scalius/database/schema";
import {
    applyInventoryForStatusChangeWithImpact,
    isOrderInventoryConflictError,
    prepareInventoryForStatusChange,
} from "../../inventory";
import {
  ACTIVE_PAYMENT_SESSION_SETUP_MESSAGE,
  ORDER_REFUND_MUTATION_BLOCKED_MESSAGE,
  SHIPMENT_CLAIM_CONFLICT_MESSAGE,
  assertNoActivePaymentSessionAttempt,
  assertNoRefundLocksOrder,
  assertNoActiveShipmentClaim,
  checkoutPlacedLine,
  noActivePaymentSessionAttemptForOrderIdCondition,
  noRefundLocksOrderForIdCondition,
  noActiveShipmentClaimCondition,
  nothingOutCondition,
  unitsOutSql,
  validateTransition,
  shipmentClaimShipmentStatusSql,
  unitsLeftSql,
  writeOrderRows,
} from "../../order-kernel";
import { sql, eq, and, inArray, isNotNull, ne, type SQL } from "drizzle-orm";
import { shipmentMove } from "../../delivery";
import { PAYMENT_HOLDING_STATUSES } from "@scalius/shared/payment-record-state";
import { NotFoundError, ValidationError, ConflictError, OrderRevisionConflictError } from "@scalius/core/errors";
import {
    canProcessOrderCodAction,
    normalizeOrderStatus,
    type OrderCodAction,
} from "@scalius/shared/order-state";
import {
  assertOrderPaymentCurrency,
  deriveOrderPaymentState,
  NO_PAYMENTS,
  isCODCollectionConflictError,
  type OrderCurrencySnapshot,
  PAYMENT_BLOCKED_ORDER_STATUSES,
  requestSessionCancelStatement,
  resolveOrderCurrencySnapshot,
  setAsideRowSql,
} from "../../payments";
import type { StatusUpdateResult } from "../types";
import {
    buildOrderNotificationOutboxInsert,
    buildOrderStatusNotificationDedupeKey,
    type OrderNotificationType,
} from "../../notifications";
import { assertGenericAdminOrderStatusTransition } from "./policy";
import { assertOrderNotOnHold, noOpenOrderHoldCondition } from "../holds";
import { inJsonArray } from "../../../utils/in-json-array";
import { abandonedCheckoutInsert, putAwaySql } from "../unplaced";
import { cancellationPaymentRecordsSafeCondition, giftCardOnlyTenders, noOpenCancelRequestCondition } from "./action-facts";
import { orderActionFactsSelection, orderActionsFromFacts, type OrderActionFactsRow } from "./action-facts";

export { giftCardOnlyTenders };

type SQLiteBatchItem = BatchItem<"sqlite">;

/** Brings an order's stock in line with `status` (its own batch); the SKUs whose buyer availability changed. */
export async function reconcileInventoryForStatus(
    db: Database,
    orderId: string,
    status: string,
): Promise<string[]> {
    const impact = await applyInventoryForStatusChangeWithImpact(db, orderId, status);
    return impact.availabilityTransitionVariantIds;
}

const CANCELLATION_REQUIRES_REFUND_MESSAGE =
    "This order has been paid. Refund the payment first, then cancel.";
const CANCELLATION_REQUIRES_PAYMENT_RECONCILIATION_MESSAGE =
    "A payment for this order is still being processed. Check the payment before cancelling.";

/**
 * The order holds no money: nothing was paid, all of it was refunded, or all
 * it was paid a bank took back in a dispute (`disputed_minor`; its payment status stays what the
 * buyer paid, the store's loss is not theirs to owe). The CAS form of
 * `orderHoldsNoMoney` (@scalius/shared/order-admin-actions).
 */
function noUnsafeCancellationPaymentCondition(orderId: string): SQL {
    return sql`((${orders.paymentStatus} IN (${PaymentStatus.UNPAID}, ${PaymentStatus.FAILED}, ${PaymentStatus.REFUNDED}) AND ${orders.paidAmountMinor} = 0)
            OR (${orders.disputedMinor} > 0 AND ${orders.paidAmountMinor} = ${orders.disputedMinor}))
        AND ${cancellationPaymentRecordsSafeCondition(orderId)}`;
}

const MONEY_DUE_MESSAGES: Readonly<Record<OrderMoneyDue, string>> = {
    cash_not_collected: "Mark the cash as collected first.",
    invoice_payment: "Record the invoice payment first.",
    rest_of_payment: "Record the rest of the payment first.",
    money_due: "This order still has money due.",
};

async function assertGenericCancellationPaymentSafe(
    db: Database,
    orderId: string,
    payment: { paymentStatus: string; paidAmountMinor: number; disputedMinor: number },
): Promise<void> {
    // Nothing paid, or everything paid refunded or lost to a dispute: the store holds nothing to refund
    // (the dashboard offers Cancel by the same rule).
    if (!orderHoldsNoMoney({ paymentStatus: payment.paymentStatus, paid: payment.paidAmountMinor, disputed: payment.disputedMinor })) {
        throw new ValidationError(CANCELLATION_REQUIRES_REFUND_MESSAGE);
    }

    const unsafePayment = await db
        .select({ id: orderPayments.id })
        .from(orderPayments)
        .where(and(
            eq(orderPayments.orderId, orderId),
            sql`NOT (${cancellationPaymentRecordsSafeCondition(orderId)})`,
        ))
        .get();
    if (unsafePayment) {
        throw new ValidationError(CANCELLATION_REQUIRES_PAYMENT_RECONCILIATION_MESSAGE);
    }
}

// ─────────────────────────────────────────
// Gift-card tender on cancel (Wave B §4.3, G4)
// ─────────────────────────────────────────

const GIFT_CARD_CANCEL_RELEASE_CONFLICT = "gift_card_cancel_release_conflict";

/** The CAS twin of `giftCardOnlyTenders`: still exactly this gift-card money and nothing else. */
function giftCardOnlyCancellationPaymentCondition(orderId: string, paidAmountMinor: number): SQL {
    return sql`
        ${orders.paymentStatus} IN (${PaymentStatus.PAID}, ${PaymentStatus.PARTIAL})
        AND ${orders.paidAmountMinor} = ${paidAmountMinor}
        AND NOT EXISTS (
            SELECT 1 FROM ${orderPayments}
            WHERE ${orderPayments.orderId} = ${orderId}
              AND ${orderPayments.paymentMethod} <> ${GIFT_CARD_PAYMENT_METHOD}
              AND ${inArray(orderPayments.status, [...PAYMENT_HOLDING_STATUSES])}
              AND NOT ${setAsideRowSql()}
        )
        AND ${paidAmountMinor} = (
            SELECT coalesce(sum(${orderPayments.amountMinor}), 0) FROM ${orderPayments}
            WHERE ${orderPayments.orderId} = ${orderId}
              AND ${orderPayments.paymentMethod} = ${GIFT_CARD_PAYMENT_METHOD}
              AND ${orderPayments.status} = ${PaymentRecordStatus.SUCCEEDED}
        )
    `;
}

/**
 * Gives a cancelled order's gift cards back in one batch: a guard proves the
 * order still holds exactly this money and no refund is giving it back (that
 * refund credited the card already), then the order row (nothing paid, nothing
 * owed, refunded), each card's `release` (keyed per order and card, so a
 * replay adds nothing) and its tender row. A release that lost to another one
 * has nothing left to do.
 */
export async function releaseCancelledOrderGiftCards(
    db: Database,
    orderId: string,
    expected: { version: number; paidAmountMinor: number; totalAmountMinor: number },
    tenders: readonly HeldGiftCardTender[],
    actor: { type: "system" | "admin"; id: string | null } = { type: "admin", id: null },
): Promise<void> {
    if (tenders.length === 0) return;
    const release = buildGiftCardReleaseStatements(db, {
        orderId,
        tenders,
        actor,
        reason: "Order cancelled: gift card payment returned",
    });
    // The gift cards were the order's only money, and all of it goes back.
    const settled = deriveOrderPaymentState({
        totalAmountMinor: expected.totalAmountMinor,
        deferred: false,
        ledger: { ...NO_PAYMENTS, receivedMinor: release.releasedMinor, returnedMinor: release.releasedMinor },
    });
    const claim = and(
        eq(orders.id, orderId),
        eq(orders.version, expected.version),
        eq(orders.status, OrderStatus.CANCELLED),
        giftCardOnlyCancellationPaymentCondition(orderId, expected.paidAmountMinor),
        noRefundLocksOrderForIdCondition(orderId),
    );
    try {
        await writeOrderRows(db, orderId, [
            buildBatchGuard(db, sql`EXISTS (SELECT 1 FROM ${orders} WHERE ${claim})`, GIFT_CARD_CANCEL_RELEASE_CONFLICT),
            db.update(orders).set({
                paidAmountMinor: settled.paidAmountMinor,
                balanceDueMinor: settled.balanceDueMinor,
                paymentStatus: settled.paymentStatus,
                version: expected.version + 1,
                updatedAt: sql`unixepoch()`,
            }).where(eq(orders.id, orderId)),
            ...release.statements,
        ]);
    } catch (error) {
        if (!isBatchGuardError(error, GIFT_CARD_CANCEL_RELEASE_CONFLICT)) throw error;
        if ((await listHeldGiftCardTenders(db, orderId)).length > 0) throw new ConflictError(ORDER_CHANGED_MESSAGE);
    }
}

const COD_ACTION_REFUSALS: Record<OrderCodAction, string> = {
    collected: "Cash can be recorded once the order is sent with a courier.",
    failed: "A failed delivery can be recorded only while the order is with the courier.",
    returned: "Only an order that was sent can come back.",
};

/**
 * `requiresShipping: false` (pickup or service): cash is taken at the
 * counter or at the service, so a confirmed order can record it.
 */
export function assertOrderCodActionAllowed(
    status: string,
    action: OrderCodAction,
    context: { requiresShipping?: boolean } = {},
): void {
    if (canProcessOrderCodAction(status, action, context)) return;
    throw new ValidationError(action === "collected" && context.requiresShipping === false
        ? "Confirm the order before recording the cash."
        : COD_ACTION_REFUSALS[action]);
}

/** `markManualDeliveryEvidence` as a statement for the delivered status's own batch. */
export function manualDeliveryEvidenceUpdate(db: Database, orderId: string): SQLiteBatchItem {
    // Staff are the parcel's courier: a courier report of the shipment machine,
    // so a parcel that failed once and was delivered on the next try is
    // delivered, and a settled one keeps its state.
    return shipmentMove(db, ShipmentStatus.DELIVERED, "courier", and(
        eq(deliveryShipments.orderId, orderId),
        eq(deliveryShipments.providerType, "manual"),
        sql`${deliveryShipments.providerId} IS NULL`,
        ne(deliveryShipments.status, ShipmentStatus.DELIVERED),
    ), { rawStatus: ShipmentStatus.DELIVERED }) as SQLiteBatchItem;
}

/** The cash recorded at the order's door: all the rider brought, what was above the balance too. */
export async function getRecordedCodCollection(
    db: Database,
    orderId: string,
    currency: OrderCurrencySnapshot,
): Promise<{ amountMinor: number; collectedBy: string } | null> {
    // A collection above the balance is two rows: what paid the order, and what goes back.
    const rows = await db
        .select({
            amountMinor: orderPayments.amountMinor,
            currency: orderPayments.currency,
            collectedBy: orderPayments.codCollectedBy,
        })
        .from(orderPayments)
        .innerJoin(codTracking, and(
            eq(codTracking.orderId, orderPayments.orderId),
            eq(codTracking.codStatus, CodStatus.COLLECTED),
            sql`trim(${codTracking.collectedBy}) = trim(${orderPayments.codCollectedBy})`,
        ))
        .where(and(
            eq(orderPayments.orderId, orderId),
            eq(orderPayments.paymentMethod, PaymentMethod.COD),
            eq(orderPayments.status, PaymentRecordStatus.SUCCEEDED),
        ))
        .all();
    const collectedBy = rows[0]?.collectedBy?.trim();
    if (!collectedBy) return null;
    for (const row of rows) assertOrderPaymentCurrency(row.currency, currency, "Recorded COD payment");
    return { amountMinor: cashForDueMinor(rows.reduce((total, row) => total + row.amountMinor, 0), currency.code), collectedBy };
}

/**
 * Why the order's money keeps it from being delivered or completed yet, in
 * the merchant's words, or null once nothing is due (`orderMoneyDue`, the rule
 * the dashboard shows both by). An invoice (net terms) is delivered before it
 * is paid and completes once paid; only recorded terms open this.
 */
export function orderMoneyRefusal(order: OrderMoneyFactsRow, nextStatus: string): string | null {
    if (nextStatus === OrderStatus.DELIVERED && typeof order.paymentTermsDays === "number") return null;
    const due = orderMoneyDue({
        paymentStatus: order.paymentStatus,
        paid: order.paidAmountMinor,
        total: order.totalAmountMinor,
        balanceDue: order.balanceDueMinor,
        paymentMethod: order.paymentMethod,
        paymentTermsDays: order.paymentTermsDays,
    });
    return due ? MONEY_DUE_MESSAGES[due] : null;
}

// Statuses that warrant a customer notification email
const NOTIFICATION_STATUSES: Record<string, OrderNotificationType> = {
    pending: "order_created",
    confirmed: "order_confirmed",
    processing: "order_processing",
    shipped: "order_shipped",
    delivered: "order_delivered",
    completed: "order_completed",
    cancelled: "order_cancelled",
    returned: "order_returned",
    refunded: "order_refunded",
};

/**
 * The dashboard's and agents' status change: only changes without side
 * effects (see admin-status-policy). Shipped, delivered and returned come from
 * the fulfilment actions, which call `applyOrderStatusChange` directly.
 */
/**
 * The dashboard's and the app API's status change. `expectedVersion`, when
 * given, is the order version the caller read: a change since refuses (409)
 * and changes nothing (the write's own version CAS makes it exact).
 */
export async function updateOrderStatus(
    db: Database,
    orderId: string,
    status: string,
    data?: { trackingId?: string; expectedVersion?: number },
    record: Pick<OrderStatusChangeOptions, "event" | "notify"> = {},
): Promise<StatusUpdateResult> {
    return applyOrderStatusChange(db, orderId, status, data, { generic: true, ...record });
}

export async function applyOrderStatusChange(
    db: Database,
    orderId: string,
    status: string,
    data: { trackingId?: string; expectedVersion?: number } | undefined,
    options: OrderStatusChangeOptions,
): Promise<StatusUpdateResult> {
    const nextStatus = normalizeOrderStatus(status);
    if (!nextStatus) {
        throw new ValidationError("Unknown order status.");
    }
    for (let attempt = 1; ; attempt++) {
        try {
            return await attemptOrderStatusChange(db, orderId, nextStatus, data, options);
        } catch (error: unknown) {
            if (!(error instanceof StockMovedDuringStatusChange)) throw error;
            if (attempt >= MAX_STATUS_CHANGE_ATTEMPTS) {
                throw new ConflictError("Stock for this order changed while it was being updated. Try again.");
            }
            await new Promise((resolve) => setTimeout(resolve, 25 * 2 ** attempt));
        }
    }
}

/**
 * Throws the refusal of a status move the order's actions block, in the
 * words of the check behind the reason. A check that now passes means the
 * order changed since it was read.
 */
async function refuseOrderMove(
    db: Database,
    orderId: string,
    reason: OrderActionBlock | null,
    order: Parameters<typeof assertNoActiveShipmentClaim>[0] & OrderMoneyFactsRow,
): Promise<never> {
    switch (reason) {
        case "on_hold":
            await assertOrderNotOnHold(db, orderId);
            break;
        case "courier_check":
            assertNoActiveShipmentClaim(order);
            throw new ValidationError("Check the courier booking on the order first.");
        case "refund_in_progress":
            await assertNoRefundLocksOrder(db, orderId);
            break;
        case "payment_in_progress":
            await assertNoActivePaymentSessionAttempt(db, orderId);
            break;
        case "handed_over":
            await assertNothingOut(db, orderId);
            break;
        case "cancel_needs_refund":
            throw new ValidationError(CANCELLATION_REQUIRES_REFUND_MESSAGE);
        case "payment_unsettled":
            throw new ValidationError(CANCELLATION_REQUIRES_PAYMENT_RECONCILIATION_MESSAGE);
        case "cash_not_collected":
        case "money_due":
            throw new ValidationError(MONEY_DUE_MESSAGES[orderMoneyDue({
                paymentStatus: order.paymentStatus,
                paid: order.paidAmountMinor,
                total: order.totalAmountMinor,
                balanceDue: order.balanceDueMinor,
                paymentMethod: order.paymentMethod,
                paymentTermsDays: order.paymentTermsDays,
            }) ?? (reason === "cash_not_collected" ? "cash_not_collected" : "money_due")]);
        default:
            break;
    }
    throw new ConflictError(ORDER_CHANGED_MESSAGE);
}

interface OrderMoneyFactsRow {
    paymentStatus: string;
    paidAmountMinor: number;
    totalAmountMinor: number;
    balanceDueMinor: number;
    paymentMethod: string | null;
    paymentTermsDays: number | null;
}

/** The status batch lost a race on stock (not on the order): prepare it again. */
class StockMovedDuringStatusChange extends Error {}

const ORDER_STATUS_CONFLICT = "order_status_conflict";
const MAX_STATUS_CHANGE_ATTEMPTS = 3;
const ORDER_CHANGED_MESSAGE = "This order changed. Reload to see the latest.";

/** What a status command writes with the change, in the same batch. */
export interface OrderStatusChangeOptions {
    generic: boolean;
    /**
     * Delivered before the cash is in: a cash on delivery parcel your own
     * rider handed over, whose cash the rider or courier remits later.
     * The order stays unpaid ("Due on delivery") until Collect cash.
     */
    codCashPending?: boolean;
    /**
     * Writes that come first in the batch and that the change depends on (a
     * cash collection, a hand-over; prepared for each attempt, null when
     * already written): `fromVersion` is the order version they were prepared
     * from and `nextVersion` the one they leave. Their caller answers for the
     * order's money.
     */
    before?: () => Promise<{ statements: SQLiteBatchItem[]; fromVersion: number; nextVersion: number } | null>;
    /** The courier booking whose claim holds the order: `before` proves and ends it. */
    endsClaim?: string;
    /** `before` hands over what the status needs handed over (its caller checked the lines). */
    handsOver?: true;
    /** The timeline line of the change. Without a request key its id comes from the new version. */
    event?: {
        kind?: Exclude<OrderEventKind, "placed">;
        actorId?: string | null;
        body?: string | null;
        data?: Record<string, unknown>;
        requestKey?: string;
    };
    /** The customer message of the change, by `source`; a type and key override the status's own. */
    notify?: {
        source: string;
        notificationType?: OrderNotificationType;
        dedupeKey?: string;
        data?: Record<string, unknown>;
    };
    /** Write the event even when the status is unchanged (what `before` wrote is the news); a message goes only with a change. */
    recordUnchanged?: boolean;
}

async function attemptOrderStatusChange(
    db: Database,
    orderId: string,
    nextStatus: NonNullable<ReturnType<typeof normalizeOrderStatus>>,
    data: { trackingId?: string; expectedVersion?: number } | undefined,
    options: OrderStatusChangeOptions,
): Promise<StatusUpdateResult> {
    const existingOrder = await db.select({
        // The facts the order's actions are decided by, in this same read (the shared keys are the same columns).
        ...orderActionFactsSelection(),
        status: orders.status,
        requiresShipping: orders.requiresShipping,
        inventoryAction: orders.inventoryAction,
        version: orders.version,
        customerName: orders.customerName,
        customerEmail: orders.customerEmail,
        paymentMethod: orders.paymentMethod,
        paymentStatus: orders.paymentStatus,
        totalAmountMinor: orders.totalAmountMinor,
        paidAmountMinor: orders.paidAmountMinor,
        disputedMinor: orders.disputedMinor,
        balanceDueMinor: orders.balanceDueMinor,
        paymentTermsDays: orders.paymentTermsDays,
        currencyCode: orders.currencyCode,
        currencyDecimalPlaces: orders.currencyDecimalPlaces,
        shipmentClaimId: orders.shipmentClaimId,
        shipmentClaimExpiresAt: orders.shipmentClaimExpiresAt,
        // The claim's own attempt row: an expired claim with none (or a failed one) does not lock.
        shipmentClaimShipmentStatus: shipmentClaimShipmentStatusSql(),
    }).from(orders).where(eq(orders.id, orderId)).get();
    if (!existingOrder) throw new NotFoundError("Order not found");
    if (data?.expectedVersion !== undefined && existingOrder.version !== data.expectedVersion) {
        throw new OrderRevisionConflictError(ORDER_CHANGED_MESSAGE);
    }
    const currentStatus = normalizeOrderStatus(existingOrder.status);
    if (!currentStatus) {
        throw new ValidationError("Order has an unknown current status.");
    }
    const changed = currentStatus !== nextStatus;
    if (options.generic && changed) {
        assertGenericAdminOrderStatusTransition(currentStatus, nextStatus);
        // The status menu's moves are refused by the actions the order is read with: one rule for both.
        const move = orderActionsFromFacts(existingOrder).moves.find((candidate) => candidate.status === nextStatus);
        if (!move) throw new ConflictError(ORDER_CHANGED_MESSAGE);
        if (!move.available) await refuseOrderMove(db, orderId, move.reason, existingOrder);
    }
    if (!options.endsClaim || existingOrder.shipmentClaimId !== options.endsClaim) assertNoActiveShipmentClaim(existingOrder);
    await assertNoRefundLocksOrder(db, orderId);
    await assertNoActivePaymentSessionAttempt(db, orderId);
    const isDeliveredOrCompleted = nextStatus === OrderStatus.DELIVERED || nextStatus === OrderStatus.COMPLETED;
    const deliveredBeforeCash = nextStatus === OrderStatus.DELIVERED && (
        (options.codCashPending === true && existingOrder.paymentMethod === PaymentMethod.COD)
        // The money is recorded in this same batch, or was checked by the hand-over in it.
        || options.before !== undefined
    );
    if (nextStatus === OrderStatus.DELIVERED && changed && !options.handsOver) {
        // Delivered only once every line that is handed over by a real
        // action was (F7); digital and gift-card lines never block.
        await assertOrderLinesHandedOver(db, orderId, existingOrder.requiresShipping);
    }
    if (isDeliveredOrCompleted && !deliveredBeforeCash) {
        const refusal = orderMoneyRefusal(existingOrder, nextStatus);
        if (refusal) throw new ValidationError(refusal);
    }

    // Paid only by gift cards (no gateway or cash taken): cancelling gives
    // them back. Any other money goes through the refund flow first.
    let giftCardTenders: HeldGiftCardTender[] | null = null;
    if (changed) {
        // Validate the status transition before applying any side effects
        validateTransition("order", currentStatus, nextStatus);
        if (nextStatus === OrderStatus.CANCELLED) {
            await assertNothingOut(db, orderId);
            giftCardTenders = await giftCardOnlyTenders(db, orderId, existingOrder);
            if (!giftCardTenders) {
                await assertGenericCancellationPaymentSafe(db, orderId, existingOrder);
            }
        }
    }

    const before = options.before ? await options.before() : null;
    // What `before` writes was prepared from its own read: the order must be
    // the one this change validated (a parcel taken back in between is a conflict).
    if (before && before.fromVersion !== existingOrder.version) {
        throw new ConflictError(ORDER_CHANGED_MESSAGE);
    }
    const baseVersion = before?.nextVersion ?? existingOrder.version;
    const newVersion = changed ? baseVersion + 1 : baseVersion;
    // An online checkout nobody paid was never an order: it is put away, and its buyer hears nothing of it.
    const unplaced = changed && currentStatus === OrderStatus.INCOMPLETE && nextStatus === OrderStatus.CANCELLED
        ? await db.select().from(orders).where(eq(orders.id, orderId)).get()
        : undefined;
    const savedCheckout = unplaced ? await abandonedCheckoutInsert(db, unplaced, { byStaff: true }) : [];
    const inventory = await prepareInventoryForStatusChange(db, orderId, nextStatus);
    // The change took effect: every dependent write after the CAS is conditioned on it.
    const landed = sql`EXISTS (
        SELECT 1 FROM ${orders}
        WHERE ${orders.id} = ${orderId} AND ${orders.version} = ${newVersion} AND ${orders.status} = ${nextStatus}
    )`;
    const statements: SQLiteBatchItem[] = [...(before?.statements ?? [])];
    const casCondition = and(
        eq(orders.id, orderId),
        eq(orders.version, baseVersion),
        eq(orders.status, existingOrder.status),
        noRefundLocksOrderForIdCondition(orderId),
        noActivePaymentSessionAttemptForOrderIdCondition(orderId),
        ...(nextStatus === OrderStatus.CANCELLED
            ? [
                giftCardTenders
                    ? giftCardOnlyCancellationPaymentCondition(orderId, existingOrder.paidAmountMinor)
                    : noUnsafeCancellationPaymentCondition(orderId),
                nothingOutCondition(orderId),
            ]
            : []),
    )!;
    // The CAS's own precondition, proven before it: when it fails the whole
    // batch aborts, so a lost CAS writes nothing even if another writer
    // reached the same version and status (the `landed` rows below are then
    // exactly this change's).
    statements.push(buildBatchGuard(db, sql`EXISTS (SELECT 1 FROM ${orders} WHERE ${changed
        ? casCondition
        : and(eq(orders.id, orderId), eq(orders.version, baseVersion), eq(orders.status, existingOrder.status))})`,
    ORDER_STATUS_CONFLICT));
    // An unpaid checkout's end gives the use of its code back, and a new order takes its SKUs before its code's use: so its stock goes first.
    if (unplaced) statements.push(...inventory.statements);
    if (changed) {
        // The status CAS, its stock, its delivery evidence, timeline line and
        // customer message are one batch: they commit together or not at all.
        statements.push(db.update(orders).set({
            status: nextStatus,
            ...(unplaced ? { deletedAt: putAwaySql() } : {}),
            version: newVersion,
            updatedAt: sql`unixepoch()`,
        }).where(eq(orders.id, orderId)) as SQLiteBatchItem);
        if (unplaced) statements.push(...savedCheckout);
        else if (currentStatus === OrderStatus.INCOMPLETE) statements.push(checkoutPlacedLine(db, orderId) as SQLiteBatchItem);
    }
    if (isDeliveredOrCompleted) statements.push(manualDeliveryEvidenceUpdate(db, orderId));
    // Nobody pays a closed order: the payment page the buyer left open closes with it.
    if (changed && (PAYMENT_BLOCKED_ORDER_STATUSES as readonly string[]).includes(nextStatus)) statements.push(requestSessionCancelStatement(db, orderId, landed) as unknown as SQLiteBatchItem);

    // Build notification payload if the new status warrants one
    const notificationType = options.notify?.notificationType ?? (changed && !unplaced ? NOTIFICATION_STATUSES[nextStatus] : undefined);
    const notification = notificationType
        ? {
            orderId,
            customerEmail: existingOrder.customerEmail ?? undefined,
            customerName: existingOrder.customerName,
            notificationType,
            dedupeKey: options.notify?.dedupeKey ?? buildOrderStatusNotificationDedupeKey({
                orderId,
                notificationType,
                previousStatus: currentStatus,
                newStatus: nextStatus,
                version: newVersion,
            }),
            previousStatus: currentStatus,
            newStatus: nextStatus,
            version: newVersion,
            ...(nextStatus === OrderStatus.SHIPPED && data?.trackingId
                ? { trackingId: data.trackingId }
                : {}),
        }
        : undefined;
    if ((changed || options.recordUnchanged) && options.event) {
        const kind = options.event.kind ?? "status_changed";
        statements.push(buildOrderEventInsert(db, {
            // The line commits with the change, so it needs no key unless the caller replays one;
            // a time-sortable id keeps it in order with the lines written around it.
            id: options.event.requestKey ? await orderEventIdForRequest(orderId, kind, options.event.requestKey) : newOrderEventId(),
            orderId,
            kind,
            actorId: options.event.actorId ?? null,
            body: options.event.body ?? null,
            // A status line always names the move; other kinds carry their own facts.
            data: kind === "status_changed"
                ? { from: currentStatus, to: nextStatus, ...options.event.data }
                : options.event.data ?? null,
        }, landed) as SQLiteBatchItem);
    }
    const outboxIds: string[] = [];
    if (changed && options.notify && notification) {
        const outbox = buildOrderNotificationOutboxInsert(db, {
            orderId,
            notificationType: notification.notificationType,
            dedupeKey: notification.dedupeKey,
            source: options.notify.source,
            data: options.notify.data ?? (notification.trackingId ? { trackingId: notification.trackingId } : undefined),
        }, landed);
        statements.push(outbox.statement as SQLiteBatchItem);
        outboxIds.push(outbox.outboxId);
    }

    // Any other stock last: the SKUs' other buyers wait only for its moves.
    if (!unplaced) statements.push(...inventory.statements);

    try {
        await writeOrderRows(db, orderId, statements);
    } catch (error: unknown) {
        const refusal = inventory.translateError(error);
        if (refusal) throw refusal;
        if (!isBatchGuardError(error, ORDER_STATUS_CONFLICT) && !isOrderInventoryConflictError(error)) {
            if (isCODCollectionConflictError(error)) throw new ConflictError(ORDER_CHANGED_MESSAGE);
            throw error;
        }
        // Which race: the order itself under a change or a caller's version (a
        // conflict, as the CAS always was), or only stock (prepare again).
        const [now, casHolds] = await safeBatch(db, [
            db.select({ version: orders.version }).from(orders).where(eq(orders.id, orderId)),
            db.select({ id: orders.id }).from(orders).where(casCondition),
        ] as const);
        if (!now[0]) throw new NotFoundError("Order not found");
        // A caller that named the revision it read hears that it is stale, whichever write moved it.
        if (data?.expectedVersion !== undefined && now[0].version !== data.expectedVersion) {
            throw new OrderRevisionConflictError(ORDER_CHANGED_MESSAGE);
        }
        if (before ? now[0].version !== existingOrder.version : changed && casHolds.length === 0) {
            throw new ConflictError(ORDER_CHANGED_MESSAGE);
        }
        throw new StockMovedDuringStatusChange();
    }
    await inventory.afterCommit();

    if (nextStatus === OrderStatus.CANCELLED) {
        // After the stock is back: a gift card given back cannot be taken
        // again. When this fails, cancelling again or the stale-order sweep
        // gives them back (the unchanged-status path and its self-heal).
        const tenders = giftCardTenders ?? (changed ? null : await giftCardOnlyTenders(db, orderId, existingOrder));
        if (tenders) {
            await releaseCancelledOrderGiftCards(db, orderId, {
                version: newVersion,
                paidAmountMinor: existingOrder.paidAmountMinor,
                totalAmountMinor: existingOrder.totalAmountMinor,
            }, tenders);
        }
    }

    return {
        message: changed ? "Order status updated successfully" : "Status unchanged; inventory reconciled",
        ...(changed ? { notification } : {}),
        ...(outboxIds.length > 0 ? { outboxIds } : {}),
        availabilityTransitionVariantIds: inventory.availabilityTransitionVariantIds,
    };
}

/**
 * Units out of the building (with a courier, collected at the counter, or a
 * service performed) keep an order open: they must come back as a return, or
 * the hand-over be voided, first. A parcel on its way back is not back: its
 * courier may still deliver it.
 */
async function assertNothingOut(db: Database, orderId: string): Promise<void> {
    const rows = await db.select({
        type: orderItems.fulfillmentType,
        handedOver: sql<number>`coalesce(sum(${unitsOutSql()}), 0)`,
    }).from(orderItems).where(eq(orderItems.orderId, orderId)).groupBy(orderItems.fulfillmentType).all();
    const byType = new Map<string, number>(rows.map((row) => [row.type, Number(row.handedOver) || 0]));
    const count = (type: string) => byType.get(type) ?? 0;
    const units = (quantity: number) => (quantity === 1 ? "1 item is" : `${quantity} items are`);
    if (count("ship") > 0) {
        const comingBack = await db.select({ id: deliveryShipments.id }).from(deliveryShipments)
            .where(and(eq(deliveryShipments.orderId, orderId), isNotNull(deliveryShipments.returningAt))).limit(1).get();
        if (comingBack) throw new ValidationError('This order\'s parcel is on its way back. Press "It is here" once you have it, or "Send it again".');
        throw new ValidationError(`${units(count("ship"))} with the courier. Cancel the booking with the courier if nobody has picked it up, or press "It is here" on the parcel once it is back.`);
    }
    if (count("pickup") > 0) {
        throw new ValidationError(`${count("pickup") === 1 ? "1 item was" : `${count("pickup")} items were`} picked up. Take ${count("pickup") === 1 ? "it" : "them"} back as a return first.`);
    }
    const delivered = [...byType.values()].reduce((sum, quantity) => sum + quantity, 0);
    if (delivered > 0) {
        throw new ValidationError(`${delivered === 1 ? "1 item was" : `${delivered} items were`} already delivered to the buyer.`);
    }
}

/**
 * A line is handed over once none of its units is left to (`unitsLeftSql`). `ship` and
 * `pickup` lines always gate delivered;
 * `service` lines gate it when nothing ships (a courier's delivered is not
 * held back by an installation still to do); digital and gift-card lines
 * fulfil themselves after payment and never gate it.
 */
export async function assertOrderLinesHandedOver(
    db: Database,
    orderId: string,
    requiresShipping: boolean,
): Promise<void> {
    const gatingTypes = requiresShipping ? ["ship", "pickup"] : ["ship", "pickup", "service"];
    const row = await db.select({
        missing: sql<number>`coalesce(sum(${unitsLeftSql()}), 0)`,
    }).from(orderItems).where(and(
        eq(orderItems.orderId, orderId),
        inArray(orderItems.fulfillmentType, gatingTypes as ["ship", "pickup", "service"]),
    )).get();
    const missing = Number(row?.missing ?? 0);
    if (missing > 0) {
        throw new ValidationError(missing === 1
            ? "1 item hasn't been handed over yet."
            : `${missing} items haven't been handed over yet.`);
    }
}

/** A bulk confirm's refusal by the reason the order's actions block Confirmed. */
const BULK_CONFIRM_REFUSALS: Partial<Record<OrderActionBlock, string>> = {
    courier_check: SHIPMENT_CLAIM_CONFLICT_MESSAGE,
    refund_in_progress: ORDER_REFUND_MUTATION_BLOCKED_MESSAGE,
    payment_in_progress: ACTIVE_PAYMENT_SESSION_SETUP_MESSAGE,
    on_hold: "This order is on hold for review. Release the hold first.",
};

/** `deferred`: left for the caller's next request, neither done nor refused. */
type BulkConfirmResult = (BulkOrderActionResult & { outboxId?: string; deferred?: undefined })
    | { orderId: string; success: false; deferred: true; code?: undefined; error?: undefined; outboxId?: undefined };

const CANCEL_REQUESTED_GUARD = "order_cancel_requested";

/** Orders whose confirm statements share one batch (three statements each). */
const BULK_CONFIRM_BATCH_ORDERS = 30;

/**
 * Confirms each new order in the selection (the phone-confirmation queue).
 * Orders past that stage are reported as skipped, never changed. With a
 * request key, running the same selection again (double click, retry) reports
 * the orders it already confirmed as done instead of failed.
 *
 * Each order's status CAS, its timeline line and its customer message
 * (`outboxId`, for the caller's sender) commit in one batch, so a death or a
 * cut-off after the commit can lose neither, and a replay finds them all.
 * The line and the message are written only when the CAS's own precondition
 * holds, so a lost CAS writes neither. One read covers the whole selection;
 * the writes go in batches of BULK_CONFIRM_BATCH_ORDERS orders. An order
 * whose stock must be reserved again goes through the status kernel after
 * those batches, at most `maxStockRepairs` of them; the rest come back
 * `deferred` for the caller's next request.
 */
export async function bulkConfirmOrders(
    db: Database,
    orderIds: readonly string[],
    options: { requestKey?: string; actorId?: string | null; source?: string; maxStockRepairs?: number } = {},
): Promise<BulkConfirmResult[]> {
    const ids = [...new Set(orderIds)];
    const eventKey = options.requestKey ? `bulk-confirm:${options.requestKey}` : null;
    const source = options.source ?? "orders-bulk-confirm";
    const eventIds = new Map<string, string>();
    for (const orderId of ids) {
        eventIds.set(orderId, await orderEventIdForRequest(orderId, "status_changed", eventKey ?? `bulk-confirm:${orderId}`));
    }
    const rows: Array<{
        id: string;
        status: string;
        version: number;
        inventoryAction: string;
        shipmentClaimId: string | null;
        shipmentClaimExpiresAt: number | null;
    } & OrderActionFactsRow> = [];
    const replayed = new Set<string>();
    for (const slice of chunkForD1(ids)) {
        const [orderRows, eventRows] = await safeBatch(db, [
            db.select({
                // The facts each order's actions are decided by, in this same read.
                ...orderActionFactsSelection(),
                id: orders.id,
                status: orders.status,
                version: orders.version,
                inventoryAction: orders.inventoryAction,
                shipmentClaimId: orders.shipmentClaimId,
                shipmentClaimExpiresAt: orders.shipmentClaimExpiresAt,
                // The claim's own attempt row: an expired claim with none (or a failed one) does not lock.
                shipmentClaimShipmentStatus: shipmentClaimShipmentStatusSql(),
            }).from(orders).where(inJsonArray(orders.id, slice)),
            db.select({ id: orderEvents.id }).from(orderEvents)
                .where(inJsonArray(orderEvents.id, eventKey ? slice.map((orderId) => eventIds.get(orderId)!) : [])),
        ] as const);
        rows.push(...(orderRows as typeof rows));
        const done = new Set((eventRows as Array<{ id: string }>).map((row) => row.id));
        for (const orderId of slice) if (done.has(eventIds.get(orderId)!)) replayed.add(orderId);
    }
    const byId = new Map(rows.map((row) => [row.id, row]));

    const results = new Map<string, BulkConfirmResult>();
    const stockRepairs: Array<{ orderId: string; status: string; version: number }> = [];
    const fail = (orderId: string, code: OrderRunRefusal, error: string) => results.set(orderId, refusedOrder(orderId, code, error));
    const pending: Array<{ orderId: string; statements: SQLiteBatchItem[]; outboxId: string }> = [];
    for (const orderId of ids) {
        const order = byId.get(orderId);
        if (!order) { fail(orderId, "order_gone", "Order not found"); continue; }
        // The confirm with this key already committed, with its line and message.
        if (replayed.has(orderId)) { results.set(orderId, { orderId, success: true }); continue; }
        // Confirmed is refused by the actions the order is read with, as the single status command does.
        const confirm = orderActionsFromFacts(order).moves.find((move) => move.status === OrderStatus.CONFIRMED);
        if (!confirm) {
            fail(orderId, "not_new", "Only new orders can be confirmed.");
            continue;
        }
        if (!confirm.available) {
            fail(orderId, refusalOfBlock(confirm.reason), BULK_CONFIRM_REFUSALS[confirm.reason!] ?? ORDER_CHANGED_MESSAGE);
            continue;
        }
        if (order.openRequest === "cancel_pre_shipment") { results.set(orderId, refusedCancelRequested(orderId)); continue; }
        if (order.inventoryAction === "restored") {
            // Its stock must be reserved again: the status kernel does that in
            // the confirm's batch, after the cheap batches below.
            stockRepairs.push({ orderId, status: order.status, version: order.version });
            continue;
        }
        const version = order.version + 1;
        const confirmable = and(
            eq(orders.id, orderId),
            eq(orders.version, order.version),
            eq(orders.status, order.status),
            eq(orders.inventoryAction, order.inventoryAction),
            noActiveShipmentClaimCondition(),
            noRefundLocksOrderForIdCondition(orderId),
            noActivePaymentSessionAttemptForOrderIdCondition(orderId),
            noOpenOrderHoldCondition(orderId),
            noOpenCancelRequestCondition(orderId),
        )!;
        // The CAS's own precondition, so a lost CAS (another writer reaching
        // the same version and status) writes no line and no message. The
        // rows go just before the CAS, which then applies in the same transaction.
        const claimable = sql`EXISTS (SELECT 1 FROM ${orders} WHERE ${confirmable})`;
        const notificationType = NOTIFICATION_STATUSES[OrderStatus.CONFIRMED]!;
        const outbox = buildOrderNotificationOutboxInsert(db, {
            orderId,
            notificationType,
            dedupeKey: buildOrderStatusNotificationDedupeKey({
                orderId,
                notificationType,
                previousStatus: order.status,
                newStatus: OrderStatus.CONFIRMED,
                version,
            }),
            source,
        }, claimable);
        pending.push({
            orderId,
            outboxId: outbox.outboxId,
            statements: [
                buildOrderEventInsert(db, {
                    id: eventKey ? eventIds.get(orderId)! : newOrderEventId(),
                    orderId,
                    kind: "status_changed",
                    actorId: options.actorId ?? null,
                    data: { from: order.status, to: OrderStatus.CONFIRMED },
                }, claimable) as SQLiteBatchItem,
                outbox.statement as SQLiteBatchItem,
                db.update(orders).set({
                    status: OrderStatus.CONFIRMED,
                    version,
                    updatedAt: sql`unixepoch()`,
                }).where(confirmable).returning({ id: orders.id }) as SQLiteBatchItem,
            ],
        });
    }

    for (let offset = 0; offset < pending.length; offset += BULK_CONFIRM_BATCH_ORDERS) {
        const slice = pending.slice(offset, offset + BULK_CONFIRM_BATCH_ORDERS);
        try {
            const written = await writeOrderRows(db, slice.map((entry) => entry.orderId), slice.flatMap((entry) => entry.statements));
            slice.forEach((entry, index) => {
                const claimed = written[index * 3 + 2] as Array<{ id: string }> | undefined;
                if ((claimed?.length ?? 0) > 0) {
                    results.set(entry.orderId, { orderId: entry.orderId, success: true, outboxId: entry.outboxId });
                } else {
                    fail(entry.orderId, "order_changed", ORDER_CHANGED_MESSAGE);
                }
            });
        } catch (error: unknown) {
            console.error("[orders.bulk-confirm] a confirm batch failed", error instanceof Error ? error.message : "unknown");
            for (const entry of slice) fail(entry.orderId, "failed", "Couldn't confirm this order. Try again.");
        }
    }
    const maxStockRepairs = options.maxStockRepairs ?? Number.POSITIVE_INFINITY;
    for (const [index, repair] of stockRepairs.entries()) {
        if (index >= maxStockRepairs) {
            results.set(repair.orderId, { orderId: repair.orderId, success: false, deferred: true });
            continue;
        }
        try {
            const update = await applyOrderStatusChange(db, repair.orderId, OrderStatus.CONFIRMED, { expectedVersion: repair.version }, {
                generic: true,
                event: { actorId: options.actorId ?? null, requestKey: eventKey ?? undefined, data: { from: repair.status, to: OrderStatus.CONFIRMED } },
                notify: { source },
                // Asked again in the write: a request to cancel may come between.
                before: async () => ({
                    statements: [buildBatchGuard(db, noOpenCancelRequestCondition(repair.orderId), CANCEL_REQUESTED_GUARD) as SQLiteBatchItem],
                    fromVersion: repair.version,
                    nextVersion: repair.version,
                }),
            });
            results.set(repair.orderId, { orderId: repair.orderId, success: true, outboxId: update.outboxIds?.[0] });
        } catch (error: unknown) {
            results.set(repair.orderId, isBatchGuardError(error, CANCEL_REQUESTED_GUARD) ? refusedCancelRequested(repair.orderId) : refusalOfError(repair.orderId, error));
        }
    }
    return ids.map((orderId) => results.get(orderId)!);
}
