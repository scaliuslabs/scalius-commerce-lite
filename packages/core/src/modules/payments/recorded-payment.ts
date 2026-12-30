// Money received by hand (a bKash transfer, a cheque, cash), recorded by staff
// or an app on any open order that owes it: an invoice, a cash order, one
// placed for online payment and never paid there, one paid as it was placed.
// No provider is called. The payment row (`payment_method` "manual",
// RECORDED_PAYMENT_METHOD), the order's new paid amount and all that still
// asked for the money (its cash record, its deposit plan, a card held for it,
// its pay links once nothing is due) move in one guarded batch; its insert
// emits `payment.updated` and a fully paid order emits `order.paid` (event
// outbox triggers). A refund of it is a confirmed manual settlement.
//
// The transaction id staff type (without capitals and spaces) is the
// payment's provider reference, unique among recorded payments: the same id a
// second time is refused with the order it is on, unless staff say so.
//
// Idempotent: the caller's request key names the payment row, so a retry
// returns the first result and a different payment under the same key is
// refused. The caller's timeline lines (`timelineLines`) commit in the same
// batch, so a payment has its line exactly once, whatever is retried or lost.
import { and, eq, inArray, sql, type SQL } from "drizzle-orm";
import type { BatchItem } from "drizzle-orm/batch";
import {
  codTracking,
  deliveryShipments,
  orders,
  orderPayments,
  OrderStatus,
  PaymentPlanStatus,
  paymentPlans,
  PaymentRecordStatus,
  paymentSessionAttempts,
} from "@scalius/database/schema";
import { buildBatchGuard, CONSTRAINT_KINDS, isBatchGuardError, isDatabaseError, type Database } from "@scalius/database/client";
import { AppError, ConflictError, NotFoundError, OrderRevisionConflictError, ValidationError } from "@scalius/core/errors";
import { sha256Hex } from "@scalius/shared/hash";
import { presentedSettlement } from "@scalius/shared/money-chain";
import { COD_MACHINE } from "@scalius/shared/order-state";
import { chargeKind } from "@scalius/shared/payment-record-state";
import { RECORDED_PAYMENT_METHOD, RECORDED_PAYMENT_VIAS, type RecordedPaymentVia } from "@scalius/shared/payment-terms";
import { deriveOrderPaymentState, ledgerTotalsCondition, paymentLedgerTotalsSql, withReceived } from "./payment-state";
import { resolveOrderCurrencySnapshot } from "./order-currency";
import { bookingNowCondition, checkoutPlacedLine, planAfterDepositSql, courierBookedUntil, keepPlacedLine, orderWriteConflict, turnOffPayLinksStatements, writeOrderRows } from "../order-kernel";
import { buildOrderCreatedNotificationDedupeKey, buildOrderNotificationOutboxInsertOnce, orderCreatedNotificationOutboxId } from "../notifications";
import { buildMetaPurchaseOutboxClaimInsert, isOrderEligibleForMetaPurchase } from "../../integrations/meta/purchase-outbox";
import { formatOrderMoney } from "./cod";
import { heldPaymentIdSql, letHoldGoStatements } from "./held-payment";
import { openPaymentAttemptCondition, readOpenPaymentAttempt, requestSessionCancelStatement } from "./session-lifecycle";

/** 409 `payment_in_progress`, naming the attempt a recorded payment would overlap. */
function openAttemptRefusal(attempt: { id: string; status: string; running: boolean }): AppError {
  return new AppError(409, "payment_in_progress", attempt.running
    ? "A payment for this order is being set up or charged right now. Try again shortly."
    : "The buyer has a payment page open for this order that could still be paid. Wait for it, or record the payment anyway: the page is closed, and money it still takes is refunded.",
  { paymentAttemptId: attempt.id, status: attempt.status });
}

type SQLiteBatchItem = BatchItem<"sqlite">;

const RECORDED_PAYMENT_BATCH_GUARD = "recorded_payment_state_changed";

export interface RecordOrderPaymentInput {
  orderId: string;
  /** Integer minor units of the order's currency; at most the balance due. */
  amountMinor: number;
  via: RecordedPaymentVia;
  /** The bank or cheque reference, shown to staff. */
  reference?: string | null;
  note?: string | null;
  /** Who recorded it: a staff user id, or the app's id. */
  recordedBy: string;
  /** The caller's retry key (Idempotency-Key): one key, one payment. */
  requestKey: string;
  /** The order version the caller saw; a different one is refused (409) and nothing is recorded. */
  expectedVersion?: number;
  /**
   * Record it even though a hosted payment session the buyer could still pay
   * is open: that session is cancelled at its provider in the same write, and
   * money it still takes is refunded as a late payment. Without it, an open
   * session (or any payment being set up or charged right now) refuses the
   * payment with 409 `payment_in_progress`. A claim still running is refused
   * either way: retry shortly.
   */
  allowOpenAttempt?: boolean;
  /** The same transaction paid another recorded payment too (one transfer for two orders): record it all the same. */
  allowReusedReference?: boolean;
  /**
   * The timeline lines for this payment, written in its own batch (the orders
   * module builds them: `recordedPaymentLines`): the order's own, and the other
   * order's when one transaction paid both. `landed` holds once the payment
   * and the order's new paid amount are written. Not called on a replay: the
   * first write committed them. They come back wrapped: a query builder is a
   * thenable, so a promise resolved with it bare would run it on its own.
   */
  timelineLines?: (payment: RecordedPaymentLine & { orderNumber: number | null; alsoPaid: ReferenceUse | null }) => Promise<{ statements: unknown[] }>;
  /**
   * A review hold written in the same batch (an app recorded the payment:
   * the orders module's `buildAppPaymentReviewHoldInsert`), so no automatic
   * hand-over can run between the payment landing and the hold.
   */
  reviewHold?: (payment: RecordedPaymentLine) => Promise<{ statement: unknown }>;
}

export interface RecordedPaymentLine {
  paymentId: string;
  currency: { code: string; decimalPlaces: number };
  landed: SQL;
}

export interface RecordOrderPaymentResult {
  paymentId: string;
  paymentStatus: string;
  paidAmountMinor: number;
  balanceDueMinor: number;
  /** True when this key had already recorded the payment. */
  replayed: boolean;
  /** The buyer's order message, when this payment finished an online checkout nobody had paid. */
  notificationOutboxId?: string;
}

interface RecordedPaymentMetadata {
  via: RecordedPaymentVia;
  reference: string | null;
  note: string | null;
  recordedBy: string;
}

function trimmed(value: string | null | undefined, max: number): string | null {
  const text = value?.trim();
  return text ? text.slice(0, max) : null;
}

/** A transaction id as it is compared: people type it with other capitals and spaces. Cash has none: its reference is a word. */
const transactionKey = ({ via, reference }: { via: RecordedPaymentVia; reference: string | null }): string | null =>
  via === "cash" || via === "other" ? null : reference?.toLowerCase().replace(/\s+/gu, "") || null;

/** The order whose recorded payment claims this transaction. */
export interface ReferenceUse {
  orderId: string;
  orderNumber: number | null;
}

async function findReferenceUse(db: Database, paymentId: string, key: string | null): Promise<ReferenceUse | null> {
  if (!key) return null;
  const used = await db.select({ id: orderPayments.id, orderId: orderPayments.orderId, orderNumber: orders.orderNumber })
    .from(orderPayments).innerJoin(orders, eq(orders.id, orderPayments.orderId))
    .where(and(eq(orderPayments.paymentMethod, RECORDED_PAYMENT_METHOD), eq(orderPayments.providerRef, key))).get();
  return used && used.id !== paymentId ? { orderId: used.orderId, orderNumber: used.orderNumber } : null;
}

/** 409 `payment_reference_used`: a recorded payment already claims this transaction, on the order it names. */
function referenceUsedError(used: ReferenceUse, orderId: string): AppError {
  const sameOrder = used.orderId === orderId;
  return new AppError(409, "payment_reference_used", sameOrder
    ? "This transaction is already recorded on this order."
    : `This transaction is already recorded on order ${used.orderNumber === null ? used.orderId : `#${used.orderNumber}`}. If it paid both, record it anyway.`,
  { ...used, sameOrder });
}

async function recordedPaymentId(orderId: string, requestKey: string): Promise<string> {
  return `recorded:${orderId}:${(await sha256Hex(`${orderId}\n${requestKey}`)).slice(0, 32)}`;
}

function readMetadata(value: string | null): Partial<RecordedPaymentMetadata> {
  if (!value) return {};
  try {
    const parsed = JSON.parse(value) as unknown;
    return parsed && typeof parsed === "object" ? parsed as Partial<RecordedPaymentMetadata> : {};
  } catch {
    return {};
  }
}

/** Orders a recorded payment can never land on. */
const CLOSED_STATUSES = new Set<string>([OrderStatus.CANCELLED, OrderStatus.REFUNDED, OrderStatus.RETURNED]);

/**
 * Every read and refusal of a recorded payment, writing nothing: a replay's
 * result, or the payment to record. An agent's payment is prepared before the
 * merchant is asked to approve it, and `recordOrderPayment` runs this plan.
 */
export async function prepareOrderPayment(db: Database, input: RecordOrderPaymentInput) {
  if (!(RECORDED_PAYMENT_VIAS as readonly string[]).includes(input.via)) {
    throw new ValidationError("Choose how the payment was received.");
  }
  if (!Number.isSafeInteger(input.amountMinor) || input.amountMinor <= 0) {
    throw new ValidationError("Enter the amount received.");
  }
  const requestKey = input.requestKey.trim();
  if (requestKey.length < 8 || requestKey.length > 200) {
    throw new ValidationError("A retry key of 8 to 200 characters is required.");
  }
  const metadata: RecordedPaymentMetadata = {
    via: input.via,
    reference: trimmed(input.reference, 120),
    note: trimmed(input.note, 500),
    recordedBy: input.recordedBy.slice(0, 160),
  };
  const paymentId = await recordedPaymentId(input.orderId, requestKey);

  const [order, existing] = await Promise.all([
    db.select({
      id: orders.id,
      orderNumber: orders.orderNumber,
      status: orders.status,
      totalAmountMinor: orders.totalAmountMinor,
      paidAmountMinor: orders.paidAmountMinor,
      balanceDueMinor: orders.balanceDueMinor,
      paymentStatus: orders.paymentStatus,
      paymentTermsDays: orders.paymentTermsDays,
      paymentMethod: orders.paymentMethod,
      version: orders.version,
      deletedAt: orders.deletedAt,
      currencyCode: orders.currencyCode,
      currencyDecimalPlaces: orders.currencyDecimalPlaces,
      shipmentClaimId: orders.shipmentClaimId,
      shipmentClaimExpiresAt: orders.shipmentClaimExpiresAt,
      // The payment ledger, read with the row the write's CAS pins.
      ...paymentLedgerTotalsSql(input.orderId),
      heldPaymentId: heldPaymentIdSql(input.orderId),
    }).from(orders).where(eq(orders.id, input.orderId)).get(),
    db.select({
      amountMinor: orderPayments.amountMinor,
      status: orderPayments.status,
      metadata: orderPayments.metadata,
    }).from(orderPayments).where(eq(orderPayments.id, paymentId)).get(),
  ]);
  if (!order || order.deletedAt) throw new NotFoundError("Order not found");

  if (existing) {
    const recorded = readMetadata(existing.metadata);
    if (existing.amountMinor !== input.amountMinor || recorded.via !== input.via) {
      throw new AppError(422, "idempotency_key_reused", "This retry key already recorded a different payment. Use a new key.");
    }
    const result: RecordOrderPaymentResult = {
      paymentId,
      paymentStatus: order.paymentStatus,
      paidAmountMinor: order.paidAmountMinor,
      balanceDueMinor: order.balanceDueMinor,
      replayed: true,
    };
    return { kind: "replay" as const, result };
  }

  if (input.expectedVersion !== undefined && input.expectedVersion !== order.version) {
    throw new OrderRevisionConflictError("This order changed. Reload it and record the payment again.");
  }
  const openAttempt = await readOpenPaymentAttempt(db, input.orderId);
  if (openAttempt && (openAttempt.running || !input.allowOpenAttempt)) throw openAttemptRefusal(openAttempt);
  if (CLOSED_STATUSES.has(order.status)) {
    throw new ValidationError("This order is closed, so no payment can be recorded on it.");
  }
  if (order.balanceDueMinor <= 0) {
    throw new ValidationError("This order has nothing left to pay.");
  }
  const currency = resolveOrderCurrencySnapshot(order);
  if (input.amountMinor > order.balanceDueMinor) {
    throw new ValidationError(`The amount is more than the balance due of ${formatOrderMoney(order.balanceDueMinor, currency)}.`, {
      balanceDueMinor: order.balanceDueMinor,
    });
  }
  // A courier booked right now is told what to collect: its amount and this payment must not cross. A booking that
  // died ends with its lease, and one held for staff to check does not wait for them: the money is real either way.
  const bookedUntil = courierBookedUntil(order);
  if (bookedUntil !== null) {
    throw new AppError(409, "courier_booking", "A courier is being booked for this order right now, and is told what to collect. Try again in a minute.", { until: bookedUntil });
  }
  const used = await findReferenceUse(db, paymentId, transactionKey(metadata));
  if (used && !input.allowReusedReference) throw referenceUsedError(used, input.orderId);
  const next = deriveOrderPaymentState({
    totalAmountMinor: order.totalAmountMinor,
    deferred: order.paymentTermsDays !== null,
    ledger: withReceived(order, input.amountMinor),
  });
  const nextVersion = order.version + 1;
  const paymentType = order.paidAmountMinor === 0 && next.balanceDueMinor === 0 ? "full" as const : "balance" as const;
  return { kind: "record" as const, order, paymentId, metadata, currency, next, nextVersion, paymentType, used };
}

/**
 * What else asked for the money, in the payment's own batch. Paid in full: the
 * cash record goes (no rider collects) unless a parcel is out already, whose
 * holder was told an amount: staff are warned to tell them, and cash they
 * bring all the same can be recorded; the pay links are turned off and the
 * plan is done. Paid in part: a plan's deposit counts as made, and the rest is
 * what the door or the link still asks.
 */
function settleWhatAsked(
  db: Database,
  order: { id: string },
  next: { paidAmountMinor: number; balanceDueMinor: number },
  paidInFull: boolean,
): SQLiteBatchItem[] {
  const openPlan = and(eq(paymentPlans.orderId, order.id), inArray(paymentPlans.status, [PaymentPlanStatus.PENDING, PaymentPlanStatus.DEPOSIT_PAID]));
  return [
    db.update(paymentPlans).set({
      depositPaidAt: sql`coalesce(${paymentPlans.depositPaidAt}, unixepoch())`,
      ...(paidInFull
        ? { status: PaymentPlanStatus.COMPLETED, balancePaidAt: sql`unixepoch()` }
        : { status: planAfterDepositSql(), depositAmountMinor: next.paidAmountMinor, agreedDepositMinor: next.paidAmountMinor, balanceDueMinor: next.balanceDueMinor }),
      updatedAt: sql`unixepoch()`,
    }).where(openPlan) as unknown as SQLiteBatchItem,
    ...(paidInFull ? [
      db.delete(codTracking).where(and(eq(codTracking.orderId, order.id), inArray(codTracking.codStatus, [...COD_MACHINE.moves.collected.from]),
        sql`NOT EXISTS (SELECT 1 FROM ${deliveryShipments} AS sent WHERE sent.order_id = ${order.id} AND sent.status NOT IN ('failed', 'cancelled'))`)) as unknown as SQLiteBatchItem,
      ...turnOffPayLinksStatements(db, order.id) as unknown as SQLiteBatchItem[],
    ] : []),
  ];
}

export async function recordOrderPayment(
  db: Database,
  input: RecordOrderPaymentInput,
): Promise<RecordOrderPaymentResult> {
  const plan = await prepareOrderPayment(db, input);
  if (plan.kind === "replay") return plan.result;
  const { order, paymentId, metadata, currency, next, nextVersion, paymentType, used } = plan;
  // Holds only if this batch claimed the order: its own payment row exists
  // and the order moved to exactly this payment's state.
  const landed = sql`EXISTS (
      SELECT 1 FROM ${orders}
      WHERE ${orders.id} = ${order.id}
        AND EXISTS (SELECT 1 FROM ${orderPayments} WHERE ${orderPayments.id} = ${paymentId})
        AND ${orders.version} = ${nextVersion}
        AND ${orders.paidAmountMinor} = ${next.paidAmountMinor}
        AND ${orders.balanceDueMinor} = ${next.balanceDueMinor}
    )`;
  const timelineLines = input.timelineLines
    ? (await input.timelineLines({ paymentId, currency, landed, orderNumber: order.orderNumber, alsoPaid: used })).statements
    : [];
  const reviewHold = input.reviewHold
    ? (await input.reviewHold({ paymentId, currency, landed })).statement
    : undefined;

  const settlement = presentedSettlement(input.amountMinor, currency.code);
  const reference = transactionKey(metadata);
  const paidInFull = next.balanceDueMinor === 0;
  // A checkout left for an online payment is an order now, as when that payment lands.
  const placed = order.status === OrderStatus.INCOMPLETE;
  const status = placed ? OrderStatus.PENDING : order.status;
  const orderUnchanged = and(
    eq(orders.id, order.id),
    eq(orders.version, order.version),
    eq(orders.paidAmountMinor, order.paidAmountMinor),
    eq(orders.balanceDueMinor, order.balanceDueMinor),
    sql`${orders.deletedAt} IS NULL`,
    sql`NOT ${bookingNowCondition()}`,
    // No payment attempt opened since the read (or, recording anyway, none being set up now).
    input.allowOpenAttempt
      ? sql`NOT EXISTS (SELECT 1 FROM ${paymentSessionAttempts} WHERE ${paymentSessionAttempts.orderId} = ${order.id}
          AND ${paymentSessionAttempts.status} = 'processing' AND ${paymentSessionAttempts.claimExpiresAt} > unixepoch())`
      : sql`NOT ${openPaymentAttemptCondition(sql`${order.id}`)}`,
  );
  const statements: SQLiteBatchItem[] = [
    (placed ? checkoutPlacedLine(db, order.id) : keepPlacedLine(db, order.id)) as unknown as SQLiteBatchItem,
    // The payment row first, and only while the order is still the one read:
    // its id is the claim (a racing retry inserts nothing), and a payment
    // racing under another key finds the order moved and inserts nothing, so
    // no row is ever left that the order's paid amount does not count.
    db.insert(orderPayments).select(db.select({
      id: sql<string>`${paymentId}`.as("id"),
      orderId: orders.id,
      amountMinor: sql<number>`${input.amountMinor}`.as("amount_minor"),
      currency: sql<string>`${currency.code}`.as("currency"),
      // Money received in hand or in the bank is settled as presented.
      settlementCurrency: sql<string>`${settlement.settlementCurrency}`.as("settlement_currency"),
      settlementAmountMinor: sql<number>`${settlement.settlementAmountMinor}`.as("settlement_amount_minor"),
      settlementRate: sql<string>`${settlement.settlementRate}`.as("settlement_rate"),
      exchangeAdjustmentMinor: sql<number>`${settlement.exchangeAdjustmentMinor}`.as("exchange_adjustment_minor"),
      paymentMethod: sql<string>`${RECORDED_PAYMENT_METHOD}`.as("payment_method"),
      paymentType: sql<string>`${chargeKind(paymentType)}`.as("payment_type"),
      status: sql<string>`${PaymentRecordStatus.SUCCEEDED}`.as("status"),
      // The transaction's first payment claims it (unique per method); one allowed beside it names it only in its metadata.
      providerRef: (reference && input.allowReusedReference
        ? sql<string | null>`CASE WHEN EXISTS (SELECT 1 FROM ${orderPayments} AS claimed WHERE claimed.payment_method = ${RECORDED_PAYMENT_METHOD} AND claimed.provider_ref = ${reference}) THEN NULL ELSE ${reference} END`
        : sql<string | null>`${reference}`).as("provider_ref"),
      providerSecondaryRef: sql<null>`NULL`.as("provider_secondary_ref"),
      codCollectedBy: sql<null>`NULL`.as("cod_collected_by"),
      codCollectedAt: sql<null>`NULL`.as("cod_collected_at"),
      codReceiptUrl: sql<null>`NULL`.as("cod_receipt_url"),
      metadata: sql<string>`${JSON.stringify(metadata)}`.as("metadata"),
      createdAt: sql<Date>`unixepoch()`.as("created_at"),
      updatedAt: sql<Date>`unixepoch()`.as("updated_at"),
      settlementProvenance: sql<typeof settlement.settlementProvenance>`${settlement.settlementProvenance}`.as("settlement_provenance"),
      notForgivenMinor: sql<number>`0`.as("not_forgiven_minor"),
      settlementFeeMinor: sql<null>`NULL`.as("settlement_fee_minor"),
    }).from(orders).where(orderUnchanged)).onConflictDoNothing({ target: orderPayments.id }) as unknown as SQLiteBatchItem,
    db.update(orders).set({
      ...(placed ? { status } : {}),
      // Paid in full by hand, the order asks for no cash and no gateway; an invoice stays one.
      ...(paidInFull && order.paymentTermsDays === null ? { paymentMethod: RECORDED_PAYMENT_METHOD, paymentKind: null } : {}),
      paymentStatus: next.paymentStatus,
      paidAmountMinor: next.paidAmountMinor,
      balanceDueMinor: next.balanceDueMinor,
      version: nextVersion,
      updatedAt: sql`unixepoch()`,
    }).where(and(
      orderUnchanged,
      sql`EXISTS (SELECT 1 FROM ${orderPayments} WHERE ${orderPayments.id} = ${paymentId} AND ${orderPayments.amountMinor} = ${input.amountMinor})`,
      // The rows the new state counts: as read, plus this payment (inserted above).
      ledgerTotalsCondition(order.id, withReceived(order, input.amountMinor)),
    )) as unknown as SQLiteBatchItem,
    ...timelineLines as SQLiteBatchItem[],
    ...(reviewHold ? [reviewHold as SQLiteBatchItem] : []),
    // A card held for the order has nothing left to pay.
    ...await letHoldGoStatements(db, { orderId: order.id, heldPaymentId: order.heldPaymentId, reason: "The order was paid another way" }),
    // Recording anyway: the buyer's open sessions become cancel commands the drain closes at their provider.
    // Always, not only for a page seen at the read: one handed out since is closed too.
    ...(input.allowOpenAttempt ? [requestSessionCancelStatement(db, order.id, landed) as unknown as SQLiteBatchItem] : []),
    ...settleWhatAsked(db, order, next, paidInFull),
    ...(placed ? [buildOrderNotificationOutboxInsertOnce(db, {
      id: orderCreatedNotificationOutboxId(order.id),
      dedupeKey: buildOrderCreatedNotificationDedupeKey(order.id),
      notificationType: "order_created",
      orderId: order.id,
      source: "recorded-payment",
    }) as unknown as SQLiteBatchItem] : []),
    ...(isOrderEligibleForMetaPurchase({ status, deletedAt: order.deletedAt })
      ? [buildMetaPurchaseOutboxClaimInsert(db, { orderId: order.id, source: "recorded-payment" }) as unknown as SQLiteBatchItem]
      : []),
    buildBatchGuard(db, landed, RECORDED_PAYMENT_BATCH_GUARD) as SQLiteBatchItem,
  ];

  try {
    await writeOrderRows(db, order.id, statements);
  } catch (error) {
    // The transaction was recorded elsewhere since the read: say where. Any other refusal of the database is a failure.
    if (isDatabaseError(error, CONSTRAINT_KINDS)) {
      const claimed = await findReferenceUse(db, paymentId, reference);
      if (claimed && !input.allowReusedReference) throw referenceUsedError(claimed, order.id);
      if (claimed) throw new ConflictError("This transaction was recorded somewhere else at the same moment. Try again.");
    }
    if (isBatchGuardError(error, RECORDED_PAYMENT_BATCH_GUARD)) {
      // A retry that lost the race to itself replays; anything else changed the order.
      const replay = await db.select({ amountMinor: orderPayments.amountMinor })
        .from(orderPayments).where(eq(orderPayments.id, paymentId)).get();
      if (replay) return recordOrderPayment(db, input);
      const opened = await readOpenPaymentAttempt(db, input.orderId);
      if (opened && (opened.running || !input.allowOpenAttempt)) throw openAttemptRefusal(opened);
      throw await orderWriteConflict(db, input.orderId, input.expectedVersion, "The order's payment changed while this payment was being recorded. Reload and try again.");
    }
    throw error;
  }

  return {
    paymentId,
    paymentStatus: next.paymentStatus,
    paidAmountMinor: next.paidAmountMinor,
    balanceDueMinor: next.balanceDueMinor,
    replayed: false,
    ...(placed ? { notificationOutboxId: orderCreatedNotificationOutboxId(order.id) } : {}),
  };
}
