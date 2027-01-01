// src/modules/payments/cod.ts
// Cash on Delivery (COD) tracking and management.
// No external gateway — tracks delivery attempts and cash collection in DB.

import { and, eq, inArray, notInArray, sql } from "drizzle-orm";
import type { BatchItem } from "drizzle-orm/batch";
import {
  codTracking,
  CodStatus,
  orders,
  orderPayments,
  paymentPlans,
  PaymentMethod,
  PaymentPlanStatus,
  PaymentRecordStatus,
  PaymentStatus,
} from "@scalius/database/schema";
import {
  buildBatchGuard,
  isBatchGuardError,
  type Database,
} from "@scalius/database/client";
import type {
  RecordCODCollectionParams,
  RecordCODFailureParams,
} from "./types";
import { AppError, NotFoundError, StateConflictError, ValidationError } from "@scalius/core/errors";
import { COD_MACHINE, type OrderCodAction } from "@scalius/shared/order-state";
import { cashForDueMinor, cashOnDeliveryIncrementMinor } from "@scalius/shared/currency-policy";
import { chargeKind } from "@scalius/shared/payment-record-state";
import { presentedSettlement } from "@scalius/shared/money-chain";
import { assertMinorAmount, fromMinor, isIncrementMultipleMinor, priceIncrementMessage } from "@scalius/shared/money";
import { deriveOrderPaymentState, ledgerTotalsCondition, paymentLedgerTotalsSql, withReceived } from "./payment-state";
import { heldPaymentIdSql, latePaymentEventStatement, letHoldGoStatements } from "./held-payment";
import { withLateMark } from "./late-mark";
import { closedOrderPaymentReason, countsLateMoney, PAYMENT_BLOCKED_ORDER_STATUSES } from "./payable-order";
import { requestSessionCancelStatement } from "./session-lifecycle";
import { assertOrderPaymentCurrency, resolveOrderCurrencySnapshot } from "./order-currency";
import { formatAmount, moneyLocale } from "@scalius/shared/money-format";
import { orderPlanInForce, writeOrderRow } from "../order-kernel";

interface CodCollectionOrderSnapshot {
  status?: string;
  paymentStatus?: string;
  totalAmountMinor: number;
  paidAmountMinor: number;
  balanceDueMinor: number;
  currencyCode: string;
  currencyDecimalPlaces: number;
}

interface NormalizedCodCollection {
  collectedBy: string;
  /** All the cash that was handed over. */
  collectedAmountMinor: number;
  /** What of it pays the order: its balance. */
  paysMinor: number;
  /** What is above the balance: recorded, and to be given back by hand. */
  aboveMinor: number;
}

const COD_COLLECTION_BATCH_GUARD = "cod_collection_state_changed";
type SQLiteBatchItem = BatchItem<"sqlite">;

function codCollectionPaymentId(orderId: string): string {
  return `cod_collection:${orderId}`;
}

/**
 * The cash above what the order owed, a payment of its own: it goes back to the
 * buyer. A refund draws on the payments newest first, of one moment the higher
 * id first (`listRefundSources`): the cash that paid the order, then this.
 */
function codAbovePaymentId(orderId: string): string {
  return `cod_above:${orderId}`;
}

function assertPositiveMinor(amountMinor: number): void {
  if (!Number.isSafeInteger(amountMinor) || amountMinor <= 0) {
    throw new ValidationError("COD collected amount must be a positive finite number.");
  }
}

/** Money for a merchant-facing sentence: "৳2,480" / "৳1,234.50" (lakh grouping for taka). */
export function formatOrderMoney(amountMinor: number, currency: { code: string; decimalPlaces: number }): string {
  const number = formatAmount(fromMinor(amountMinor, currency.decimalPlaces), moneyLocale(currency.code), currency.decimalPlaces, true);
  return currency.code === "BDT" ? `৳${number}` : `${currency.code} ${number}`;
}

/**
 * Cash a rider or the counter collected, or a parcel's amount to collect, in
 * integer minor units: refused unless it is a non-negative whole number of
 * minor units within the money ceiling, on the cash increment cash on
 * delivery collects (`cashOnDeliveryIncrementMinor`: whole taka in BDT).
 */
export function onCashOnDeliveryIncrementMinor(amountMinor: number, currency: { code: string; decimalPlaces: number }): number {
  if (!Number.isSafeInteger(amountMinor) || amountMinor < 0) {
    throw new ValidationError("Send the cash amount as a whole number of minor units.");
  }
  try {
    assertMinorAmount(amountMinor);
  } catch {
    throw new ValidationError("That cash amount is more than an order can hold.");
  }
  const increment = cashOnDeliveryIncrementMinor(currency.code);
  if (!isIncrementMultipleMinor(amountMinor, increment)) throw new ValidationError(priceIncrementMessage(currency.code, increment));
  return amountMinor;
}

/**
 * Who has the cash and how much: at least what the order still owes. Money a
 * rider brings is money the store has, so an order paid online meanwhile, or
 * cash above the balance, is recorded all the same and goes back.
 */
export function validateCODCollectionDetails(
  order: CodCollectionOrderSnapshot,
  params: Pick<RecordCODCollectionParams, "collectedBy" | "collectedAmountMinor">,
): NormalizedCodCollection {
  const currency = resolveOrderCurrencySnapshot(order);
  if (typeof params.collectedBy !== "string") {
    throw new ValidationError("Enter who collected the cash.");
  }

  const collectedBy = params.collectedBy.trim();
  if (!collectedBy) {
    throw new ValidationError("Enter who collected the cash.");
  }

  assertPositiveMinor(params.collectedAmountMinor);

  const expectedAmountMinor = order.balanceDueMinor;
  if (params.collectedAmountMinor < expectedAmountMinor) {
    const expectedAmount = fromMinor(expectedAmountMinor, currency.decimalPlaces);
    throw new ValidationError(
      `Record the full cash balance of ${formatOrderMoney(expectedAmountMinor, currency)}. If the customer sent something back, record its return first: the balance then becomes what they kept.`,
      { expectedAmount, collectedAmount: fromMinor(params.collectedAmountMinor, currency.decimalPlaces) },
    );
  }

  return {
    collectedBy,
    collectedAmountMinor: params.collectedAmountMinor,
    paysMinor: expectedAmountMinor,
    // A rest between two cash steps is paid with the next one: that rounding is no money of the buyer's to return.
    aboveMinor: Math.max(0, params.collectedAmountMinor - cashForDueMinor(expectedAmountMinor, currency.code)),
  };
}

/**
 * Canonical initial COD authority. Order-creation paths use these values in
 * the same D1 batch as the order row so a committed COD order can never exist
 * without its collection lifecycle record.
 */
export function createCODTrackingInsertValues(orderId: string) {
  return {
    id: crypto.randomUUID(),
    orderId,
    deliveryAttempts: 0,
    codStatus: "pending" as const,
    createdAt: sql`unixepoch()`,
    updatedAt: sql`unixepoch()`,
  };
}

/** A cash collection prepared for the caller's own batch (`prepareCODCollection`). */
export type PreparedCODCollection =
  /** The same collection is already recorded in full: nothing to write. */
  | { alreadyRecorded: true }
  | {
    alreadyRecorded: false;
    /** The guard that proves the order is still the one read, then the order, payment, tracking and plan writes. */
    statements: SQLiteBatchItem[];
    /** The order version the collection was prepared from. */
    fromVersion: number;
    /** The order version the batch leaves. */
    nextVersion: number;
  };

/** The batch of a prepared collection aborted: the order's payment changed since it was read. */
export function isCODCollectionConflictError(error: unknown): boolean {
  return isBatchGuardError(error, COD_COLLECTION_BATCH_GUARD);
}

/**
 * A successful cash collection's writes, without sending them: reads and
 * checks only, so the caller commits the cash record in the same batch as what
 * depends on it (a hand-over, a delivered status, its stock, timeline line and
 * customer message). A batch that loses to another writer changes nothing
 * (`isCODCollectionConflictError`).
 */
export async function prepareCODCollection(
  db: Database,
  params: RecordCODCollectionParams,
): Promise<PreparedCODCollection> {
  const order = await db
    .select({
      id: orders.id,
      totalAmountMinor: orders.totalAmountMinor,
      paidAmountMinor: orders.paidAmountMinor,
      balanceDueMinor: orders.balanceDueMinor,
      paymentMethod: orders.paymentMethod,
      paymentStatus: orders.paymentStatus,
      status: orders.status,
      version: orders.version,
      deletedAt: orders.deletedAt,
      currencyCode: orders.currencyCode,
      currencyDecimalPlaces: orders.currencyDecimalPlaces,
      paymentTermsDays: orders.paymentTermsDays,
      // The payment ledger, read with the row the write's CAS pins.
      ...paymentLedgerTotalsSql(params.orderId),
      heldPaymentId: heldPaymentIdSql(params.orderId),
    })
    .from(orders)
    .where(eq(orders.id, params.orderId))
    .get();

  if (!order) {
    throw new NotFoundError(`Order ${params.orderId} not found`);
  }
  // A cancelled, returned or refunded order takes no cash at the door.
  if ((PAYMENT_BLOCKED_ORDER_STATUSES as readonly string[]).includes(order.status)) throw new ValidationError(closedOrderPaymentReason(order)!);
  const currency = resolveOrderCurrencySnapshot(order);
  const paymentPlan = await db
    .select({
      id: paymentPlans.id,
      status: paymentPlans.status,
    })
    .from(paymentPlans)
    .where(orderPlanInForce(params.orderId))
    .get();

  // The collection's rows (what paid the order, and what was above it) are
  // the durable idempotency claim, for a full cash order and for the cash
  // balance of an advance-payment plan.
  const existingPayments = await db
    .select({
      amountMinor: orderPayments.amountMinor,
      currency: orderPayments.currency,
      codCollectedBy: orderPayments.codCollectedBy,
    })
    .from(orderPayments)
    .where(
      and(
        eq(orderPayments.orderId, params.orderId),
        eq(orderPayments.paymentMethod, PaymentMethod.COD),
        eq(orderPayments.status, PaymentRecordStatus.SUCCEEDED),
      ),
    )
    .all();
  const tracking = await db
    .select({
      id: codTracking.id,
      codStatus: codTracking.codStatus,
      collectedBy: codTracking.collectedBy,
      collectedAmountMinor: codTracking.collectedAmountMinor,
    })
    .from(codTracking)
    .where(eq(codTracking.orderId, params.orderId))
    .get();

  if (existingPayments.length > 0) {
    for (const payment of existingPayments) assertOrderPaymentCurrency(payment.currency, currency, "Existing COD payment");
    const collectedAmountMinor = params.collectedAmountMinor;
    assertPositiveMinor(collectedAmountMinor);
    const recordedMinor = existingPayments.reduce((sum, payment) => sum + payment.amountMinor, 0);
    if (cashForDueMinor(recordedMinor, currency.code) !== collectedAmountMinor) {
      throw new ValidationError("COD collection was already recorded with a different amount.", {
        recordedAmount: fromMinor(recordedMinor, currency.decimalPlaces),
        collectedAmount: fromMinor(collectedAmountMinor, currency.decimalPlaces),
      });
    }
    const collectedBy = typeof params.collectedBy === "string"
      ? params.collectedBy.trim()
      : "";
    if (!collectedBy) {
      throw new ValidationError("Collector name is required for COD collection.");
    }
    const hasCompleteEvidence =
      existingPayments.every((payment) => payment.codCollectedBy === collectedBy) &&
      tracking?.codStatus === CodStatus.COLLECTED &&
      tracking.collectedBy === collectedBy &&
      tracking.collectedAmountMinor === collectedAmountMinor;
    if (!hasCompleteEvidence) {
      throw new ValidationError(
        "Cash collection evidence is incomplete or conflicts with the saved order. Review the payment before retrying.",
      );
    }
    return { alreadyRecorded: true }; // Already recorded — idempotent
  }

  if (tracking?.codStatus === CodStatus.COLLECTED) {
    throw new ValidationError(
      "Cash collection tracking exists without a successful payment record. Review the payment before retrying.",
    );
  }

  const collection = validateCODCollectionDetails(order, params);
  const { paysMinor, aboveMinor } = collection;
  const stateAfter = (receivedMinor: number) => deriveOrderPaymentState({
    totalAmountMinor: order.totalAmountMinor,
    deferred: order.paymentTermsDays !== null,
    ledger: withReceived(order, receivedMinor),
  });
  // What is above counts as received, like any money that comes late, unless the order was given money back.
  const countsAbove = countsLateMoney({ status: order.status, paymentStatus: stateAfter(paysMinor).paymentStatus });
  const next = stateAfter(countsAbove ? paysMinor + aboveMinor : paysMinor);
  const isBalanceCollection = paymentPlan != null && paysMinor > 0 && paymentPlan.status !== PaymentPlanStatus.COMPLETED;
  if (isBalanceCollection) {
    if (paymentPlan.status !== PaymentPlanStatus.DEPOSIT_PAID) {
      throw new ValidationError(
        "The online deposit must be paid before collecting the cash balance on delivery.",
      );
    }
  } else if (order.paymentMethod !== PaymentMethod.COD && !tracking && !paymentPlan) {
    throw new ValidationError(
      "Cash collection is available only for cash-on-delivery orders or a paid-deposit balance.",
    );
  }

  const paymentId = codCollectionPaymentId(params.orderId);
  const aboveId = codAbovePaymentId(params.orderId);
  const paymentType = isBalanceCollection ? "balance" : "full";
  const claim = and(
    eq(orders.id, params.orderId),
    eq(orders.version, order.version),
    eq(orders.status, order.status),
    notInArray(orders.status, [...PAYMENT_BLOCKED_ORDER_STATUSES]),
    eq(orders.paymentStatus, order.paymentStatus),
    eq(orders.paidAmountMinor, order.paidAmountMinor),
    eq(orders.balanceDueMinor, order.balanceDueMinor),
    sql`${orders.deletedAt} IS NULL`,
    isBalanceCollection
      ? sql`EXISTS (
          SELECT 1 FROM ${paymentPlans}
          WHERE ${paymentPlans.orderId} = ${params.orderId}
            AND ${paymentPlans.status} = ${PaymentPlanStatus.DEPOSIT_PAID}
        )`
      : undefined,
    // The rows the new state counts: as read, the cash not among them yet.
    ledgerTotalsCondition(params.orderId, order),
    sql`NOT EXISTS (SELECT 1 FROM ${orderPayments} WHERE ${orderPayments.id} IN (${paymentId}, ${aboveId}))`,
    sql`NOT EXISTS (
      SELECT 1 FROM ${codTracking}
      WHERE ${codTracking.orderId} = ${params.orderId}
        AND ${notInArray(codTracking.codStatus, [...COD_MACHINE.moves.collected.from])}
    )`,
  );

  // One hand-over of cash is one moment, though each statement of the batch reads the clock for itself: as a
  // second ended, the cash above would be the newer payment, and a refund of the goods would use it up first.
  const collectedAt = sql`coalesce((SELECT paid.created_at FROM ${orderPayments} AS paid WHERE paid.id = ${paymentId}), unixepoch())`;
  const cashRow = (id: string, amountMinor: number, kind: Parameters<typeof chargeKind>[0], metadata: string | null) => db
    .insert(orderPayments)
    .values({
      id,
      orderId: params.orderId,
      amountMinor,
      currency: currency.code,
      // Cash in hand is settled as collected.
      ...presentedSettlement(amountMinor, currency.code),
      paymentMethod: PaymentMethod.COD,
      paymentType: chargeKind(kind),
      status: PaymentRecordStatus.SUCCEEDED,
      codCollectedBy: collection.collectedBy,
      codCollectedAt: sql`unixepoch()`,
      codReceiptUrl: params.receiptUrl ?? null,
      metadata,
      createdAt: collectedAt,
      updatedAt: sql`unixepoch()`,
    });
  const statements: SQLiteBatchItem[] = [
    // The order as read, proven before anything is written. The version and
    // amounts it ends with would prove nothing: an online payment of the same
    // balance leaves the order exactly so.
    buildBatchGuard(db, sql`EXISTS (SELECT 1 FROM ${orders} WHERE ${claim})`, COD_COLLECTION_BATCH_GUARD),

    db
      .update(orders)
      .set({
        paymentStatus: next.paymentStatus,
        paidAmountMinor: next.paidAmountMinor,
        balanceDueMinor: next.balanceDueMinor,
        version: order.version + 1,
        updatedAt: sql`unixepoch()`,
      })
      .where(eq(orders.id, params.orderId)),

    ...(paysMinor > 0 ? [cashRow(paymentId, paysMinor, paymentType, null)] : []),
    ...(aboveMinor > 0 ? [
      cashRow(aboveId, aboveMinor, paymentType, withLateMark(null, {
        reason: "Cash above what the order owed",
        ...(countsAbove ? {} : { counts: "no" as const }),
        refund: "manual",
      })),
      (await latePaymentEventStatement(db, {
        orderId: params.orderId,
        paymentId: aboveId,
        refund: "failed",
        data: { amount: fromMinor(aboveMinor, currency.decimalPlaces), provider: PaymentMethod.COD, cash: true },
      })).statement,
    ] : []),

    db
      .insert(codTracking)
      .values(createCODTrackingInsertValues(params.orderId))
      .onConflictDoNothing({ target: codTracking.orderId }),

    db
      .update(codTracking)
      .set({
        codStatus: CodStatus.COLLECTED,
        collectedBy: collection.collectedBy,
        collectedAmountMinor: collection.collectedAmountMinor,
        collectedAt: sql`unixepoch()`,
        receiptUrl: params.receiptUrl ?? null,
        deliveryAttempts: sql`${codTracking.deliveryAttempts} + 1`,
        lastAttemptAt: sql`unixepoch()`,
        updatedAt: sql`unixepoch()`,
      })
      .where(and(
        eq(codTracking.orderId, params.orderId),
        inArray(codTracking.codStatus, [...COD_MACHINE.moves.collected.from]),
      )),
  ];

  // The cash settles the order: a payment page the buyer left open would take the money again, and a card held for it is let go.
  statements.push(...await letHoldGoStatements(db, { orderId: params.orderId, heldPaymentId: order.heldPaymentId, reason: "The order was paid in cash" }));
  statements.push(requestSessionCancelStatement(db, params.orderId, sql`1 = 1`) as unknown as SQLiteBatchItem);
  if (isBalanceCollection) {
    statements.push(
      db
        .update(paymentPlans)
        .set({
          status: PaymentPlanStatus.COMPLETED,
          balancePaidAt: sql`unixepoch()`,
          updatedAt: sql`unixepoch()`,
        })
        .where(and(
          eq(paymentPlans.orderId, params.orderId),
          eq(paymentPlans.status, PaymentPlanStatus.DEPOSIT_PAID),
        )),
    );
  }

  return { alreadyRecorded: false, statements, fromVersion: order.version, nextVersion: order.version + 1 };
}

/**
 * Refuses a cash record its state does not allow (`COD_MACHINE`): collected
 * cash is never overwritten by a failed attempt or a parcel that comes back. A
 * record already in the move's target passes, so a repeated request finishes
 * what its first run started.
 */
export async function assertCodMove(db: Database, orderId: string, move: OrderCodAction): Promise<void> {
  const row = await db.select({ codStatus: codTracking.codStatus }).from(codTracking).where(eq(codTracking.orderId, orderId)).get();
  if (!row) throw new ValidationError("COD tracking record is missing for this order.");
  if (row.codStatus === COD_MACHINE.moves[move].to || COD_MACHINE.can(row.codStatus, move)) return;
  throw new StateConflictError(
    COD_MACHINE,
    row.codStatus,
    move,
    row.codStatus === CodStatus.COLLECTED
      ? "Cash for this order was already collected. To give it back, refund the order."
      : undefined,
  );
}

/** The one way a cash record moves: the update of `move`, from its source states only (for a caller's own batch too). */
export function codMoveStatement(
  db: Database,
  orderId: string,
  move: Exclude<OrderCodAction, "collected">,
  extra: Partial<typeof codTracking.$inferInsert> | Record<string, unknown> = {},
) {
  return db
    .update(codTracking)
    .set({ ...extra, codStatus: COD_MACHINE.moves[move].to, updatedAt: sql`unixepoch()` })
    .where(and(eq(codTracking.orderId, orderId), inArray(codTracking.codStatus, [...COD_MACHINE.moves[move].from])))
    .returning({ id: codTracking.id });
}

async function codMove(
  db: Database,
  orderId: string,
  move: Exclude<OrderCodAction, "collected">,
  extra: Partial<typeof codTracking.$inferInsert> | Record<string, unknown> = {},
): Promise<void> {
  const moved = await writeOrderRow(db, orderId, codMoveStatement(db, orderId, move, extra));
  // Nothing moved: say why (no record, or a state that refuses), or pass a repeat.
  if (moved.length === 0) await assertCodMove(db, orderId, move);
}

/**
 * Record a failed COD delivery attempt.
 * Increments the attempt counter and logs the failure reason.
 */
export async function recordCODFailure(
  db: Database,
  params: RecordCODFailureParams
): Promise<{ success: boolean; error?: string }> {
  try {
    await codMove(db, params.orderId, "failed", {
      failureReason: params.reason,
      failureNote: params.notes?.trim() || null,
      deliveryAttempts: sql`${codTracking.deliveryAttempts} + 1`,
      lastAttemptAt: sql`unixepoch()`,
    });
    return { success: true };
  } catch (err: unknown) {
    if (err instanceof AppError) throw err;
    const message = err instanceof Error ? err.message : "Failed to record COD failure";
    return { success: false, error: message };
  }
}

