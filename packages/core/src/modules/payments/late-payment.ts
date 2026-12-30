// Money that arrives for an order that cannot take it (it is closed or
// already paid, or owes another amount) is never dropped and never left in a
// manual queue: `processPaymentConfirmed` records it on the order, marked
// late and to be returned (late-mark.ts), and this refunds it through the
// ordinary refund path, exactly once: the refund's request key is fixed by
// the payment row, so a retried event replays the same refund, and the
// provider call carries the refund's own idempotency key. The refund writes
// the order's `refund_recorded` line (reason `late_payment`) and the buyer's
// notice with its money, like any refund. A hold such an order cannot take
// is let go the same way (`releaseLateHold`). Until either is done, the mark
// keeps the order in Money to return.
import { and, eq, isNotNull, sql, type SQL, type SQLWrapper } from "drizzle-orm";
import type { Database } from "@scalius/database/client";
import { notificationOutbox, orderPayments, orders, paymentDisputes, PaymentRecordStatus, refundAttempts } from "@scalius/database/schema";
import { ConflictError, NotFoundError, ValidationError } from "@scalius/core/errors";
import { getDecimalPlaces } from "@scalius/shared/currency";
import { fromMinor } from "@scalius/shared/money";
import { LATE_PAYMENT_REFUND_REASON } from "@scalius/shared/refund-reasons";
import { ACTIVE_REFUND_ATTEMPT_STATUSES, assertNoActiveRefundAttempt, beyondTotalMinorSql, writeOrderRows } from "../order-kernel";
import { createOrderNotificationOutboxInsertValues } from "../notifications";
import { PAYMENT_BLOCKED_ORDER_STATUSES } from "./payable-order";
import { paymentProvidersFor, type PaymentProvidersSource } from "./gateways/registry";
import { heldUntilOf, lateMoneyUsedStatement, latePaymentOf, lateReturnDueSql, leftToStaff, withLateMark, type LatePaymentMark } from "./late-mark";
import { DISPUTE_FUNDS_WITHDRAWN } from "./payment-state";
import { dueHoldReleases, latePaymentEventStatement } from "./held-payment";
import { processRefund, refundNotificationOutboxId, refundRequestAttemptKeyPrefix, type RefundResult } from "./refund-service";
import { voidAuthorizedPayment, type AuthorizationCommandInput } from "./saved-method-charges";

/** The refund request key of one late payment: one refund per payment row, ever. */
export function latePaymentRefundKey(paymentId: string): string {
  return `late-payment:${paymentId}`;
}

/** The refund attempt (its key column) is a late payment's own automatic refund: nobody's decision, the store sending back what the order's sums or the payment's mark say. */
export const automaticLateRefundSql = (attemptKey: SQLWrapper): SQL => sql`${attemptKey} LIKE '%:late-payment:%'`;

export type LatePaymentRefundOutcome =
  /** The money went back: by this refund (`result`), or by one staff made meanwhile. */
  | { status: "refunded"; result?: RefundResult }
  /** Sent, and its outcome is being reconciled: reconciliation finishes it. */
  | { status: "pending" }
  /** The order costs more since it came, and all of it pays for that now. */
  | { status: "kept" }
  /**
   * It cannot be refunded automatically (the provider has no refund, is not
   * configured, or refused it): staff must return the money. The order's
   * timeline says so, and the buyer's `refund_failed` notice (which also
   * reaches staff) is queued: `notificationOutboxId`.
   */
  | { status: "manual"; reason: string; notificationOutboxId: string };

/**
 * A late payment's refund waits: another refund of its order is still on its
 * way, and an order sends one at a time. The event is parked, uncounted, and
 * the other refund's settling wakes it.
 */
export class LateRefundWaitsForRefundError extends ConflictError {
  constructor() {
    super("Another refund on this order is still on its way. This payment goes back once it settles.");
  }
}

export function isLateRefundWaitingForRefundError(error: unknown): error is LateRefundWaitsForRefundError {
  return error instanceof LateRefundWaitsForRefundError;
}

async function readLatePayment(db: Database, input: { orderId: string; paymentId: string }) {
  const payment = await db.select({
    amountMinor: orderPayments.amountMinor,
    currency: orderPayments.currency,
    paymentMethod: orderPayments.paymentMethod,
    metadata: orderPayments.metadata,
  }).from(orderPayments).where(and(eq(orderPayments.id, input.paymentId), eq(orderPayments.orderId, input.orderId))).get();
  const mark = latePaymentOf(payment?.metadata ?? null);
  if (!payment || !mark) throw new Error(`Payment ${input.paymentId} is not a late payment of order ${input.orderId}`);
  return { ...payment, mark };
}

/**
 * Refund one late payment, exactly once: all of it the store still holds, or,
 * when an edit since put some of it to use, what is still beyond the total. A
 * refund that cannot be made is never reported as made: it ends `manual` (see
 * the outcome). Another refund on its way makes it wait
 * (`LateRefundWaitsForRefundError`); another transient failure throws, and a
 * retry replays the same refund. On the caller's `lastAttempt` such a
 * failure is put before staff instead.
 */
export async function refundLatePayment(
  db: Database,
  input: { orderId: string; paymentId: string },
  deps: { encryptionKey: string | undefined; providers: PaymentProvidersSource; lastAttempt?: boolean },
): Promise<LatePaymentRefundOutcome> {
  try {
    return await sendLateRefund(db, input, deps);
  } catch (error: unknown) {
    if (!deps.lastAttempt || isLateRefundWaitingForRefundError(error)) throw error;
    // Its refund was sent and only writing that down failed: it is made or on its way, never asked of staff too.
    const [sent] = await ownRefundAttempts(db, input);
    if (sent?.status === "refunded") return { status: "refunded" };
    if (isActiveRefund(sent)) return { status: "pending" };
    return putLateRefundBeforeStaff(db, { ...input, ...await readLatePayment(db, input), reason: error instanceof Error ? error.message : "The refund failed", permanent: false });
  }
}

const isActiveRefund = (attempt: { status: string } | undefined) => (ACTIVE_REFUND_ATTEMPT_STATUSES as readonly string[]).includes(attempt?.status ?? "");

async function sendLateRefund(
  db: Database,
  input: { orderId: string; paymentId: string },
  deps: { encryptionKey: string | undefined; providers: PaymentProvidersSource },
): Promise<LatePaymentRefundOutcome> {
  const payment = await readLatePayment(db, input);
  // `permanent`: the provider has no refund at all; otherwise the failure may heal.
  const manual = (reason: string, permanent = false) => putLateRefundBeforeStaff(db, { ...input, ...payment, reason, permanent });
  const own = await ownRefundAttempts(db, input);
  const { refundedMinor, withdrawnMinor } = await goneBack(db, input.paymentId);
  const heldMinor = payment.amountMinor - refundedMinor - withdrawnMinor;
  // Staff returned it, or a bank took it back, before this ran. The bank may still give it back: the mark stays for that.
  if (heldMinor <= 0 && own[0]?.status !== "refunded") return { status: "refunded" };
  // The order's own money since: an edit put it to use, or its twin went back, before this ran.
  if (payment.mark.refund === undefined && (!own[0] || own[0].status === "failed")) return { status: "kept" };
  // Sent once, or put before staff: theirs to finish (through the provider or by hand), never sent again automatically.
  const staffs = payment.mark.refund !== undefined && !payment.mark.sending;
  if (staffs && own.some(isActiveRefund)) return { status: "pending" };
  if (staffs) return manual("This payment is left for staff to return.", payment.mark.refund === "manual");
  // Tried, and only putting that before staff was lost: it is not sent a second time, whatever the order comes to by now.
  if (own[0]?.status === "failed") return manual(own[0].lastError ?? "The refund failed");
  // Until it is sent, an edit may put it to use: what goes back is asked of the order as it is now, and sent on that version only.
  const now = own.length > 0 || payment.mark.counts === "no" ? null : await beyondTotalNow(db, input.orderId);
  if (now && now.minor <= 0) {
    await writeOrderRows(db, input.orderId, [lateMoneyUsedStatement(db, input.orderId)]);
    return { status: "kept" };
  }
  const gateway = (await paymentProvidersFor(deps.providers, payment.paymentMethod)).get(payment.paymentMethod);
  if (!gateway?.refund) return manual(`${gateway?.label ?? payment.paymentMethod} cannot refund payments`, true);
  let result: RefundResult;
  try {
    result = await processRefund(db, {
      orderId: input.orderId,
      amountMinor: own.length > 0 ? own.reduce((sum, attempt) => sum + attempt.amountMinor, 0) : Math.min(heldMinor, now?.minor ?? heldMinor),
      expectedVersion: now?.version,
      gateway: payment.paymentMethod,
      sourcePaymentId: input.paymentId,
      reason: LATE_PAYMENT_REFUND_REASON,
      requestKey: latePaymentRefundKey(input.paymentId),
    }, deps.encryptionKey, deps.providers);
  } catch (error: unknown) {
    const attempt = (await ownRefundAttempts(db, input))[0];
    // Sent with an unknown outcome: the attempt stays claimed and reconciliation settles it.
    if (isActiveRefund(attempt)) {
      await markLateRefundSent(db, input, payment);
      return { status: "pending" };
    }
    // It was tried and ended failed (rejected, not configured, never sent): staff return the money.
    if (attempt?.status === "failed") return manual(attempt.lastError ?? (error instanceof Error ? error.message : "The refund failed"));
    if (error instanceof ValidationError) return manual(error.message);
    if (await anotherRefundInFlight(db, input.orderId)) throw new LateRefundWaitsForRefundError();
    throw error;
  }
  // A replay of a refund that failed is not a refund.
  if (!result.success) return manual(result.error ?? "The refund failed");
  await markLateRefundSent(db, input, payment);
  return { status: "refunded", result };
}

/** The attempts of this payment's own automatic refund, newest first. */
async function ownRefundAttempts(db: Database, input: { orderId: string; paymentId: string }) {
  const prefix = refundRequestAttemptKeyPrefix(input.orderId, latePaymentRefundKey(input.paymentId));
  return db.select({ status: refundAttempts.status, lastError: refundAttempts.lastError, amountMinor: refundAttempts.amountMinor })
    .from(refundAttempts)
    .where(and(eq(refundAttempts.orderId, input.orderId), sql`substr(${refundAttempts.attemptKey}, 1, ${prefix.length}) = ${prefix}`))
    .orderBy(sql`${refundAttempts.createdAt} DESC, ${refundAttempts.id} DESC`);
}

/** What of a payment is with the buyer already. */
async function goneBack(db: Database, paymentId: string): Promise<{ refundedMinor: number; withdrawnMinor: number }> {
  const row = await db.select({
    refundedMinor: sql<number>`(SELECT coalesce(sum(${refundAttempts.amountMinor}), 0) FROM ${refundAttempts}
      WHERE ${refundAttempts.sourcePaymentId} = ${paymentId} AND ${refundAttempts.status} = 'refunded')`.mapWith(Number),
    withdrawnMinor: sql<number>`(SELECT coalesce(sum(${paymentDisputes.countedMinor}), 0) FROM ${paymentDisputes}
      WHERE ${paymentDisputes.paymentId} = ${paymentId} AND ${paymentDisputes.funds} = ${DISPUTE_FUNDS_WITHDRAWN})`.mapWith(Number),
  }).from(orderPayments).where(eq(orderPayments.id, paymentId)).get();
  return row ?? { refundedMinor: 0, withdrawnMinor: 0 };
}

/** What an order that goes on holds beyond its total, and the version that says so; null for one that is over, which gives all of it back. */
async function beyondTotalNow(db: Database, orderId: string): Promise<{ minor: number; version: number } | null> {
  const order = await db.select({ status: orders.status, version: orders.version, minor: beyondTotalMinorSql() }).from(orders).where(eq(orders.id, orderId)).get();
  return !order || (PAYMENT_BLOCKED_ORDER_STATUSES as readonly string[]).includes(order.status) ? null : order;
}

async function anotherRefundInFlight(db: Database, orderId: string): Promise<boolean> {
  try {
    await assertNoActiveRefundAttempt(db, orderId);
    return false;
  } catch (error: unknown) {
    if (error instanceof ConflictError) return true;
    throw error;
  }
}

/**
 * The provider has the refund. Unless it is made already (its settling took
 * the mark off), it may still fail: the money is staff's to return then, and
 * the order is in view and listed the moment that refund ends.
 */
async function markLateRefundSent(db: Database, { orderId, paymentId }: { orderId: string; paymentId: string }, payment: { metadata: string | null; mark: LatePaymentMark }): Promise<void> {
  await writeOrderRows(db, orderId, [
    db.update(orderPayments)
      .set({ metadata: withLateMark(payment.metadata, leftToStaff(payment.mark, payment.mark.refund ?? "retry")), updatedAt: sql`unixepoch()` })
      .where(and(eq(orderPayments.id, paymentId), sql`json_extract(${orderPayments.metadata}, '$.latePayment.refund') IS NOT NULL`)),
    backInView(db, orderId, paymentId),
  ]);
}

/** An order out of sight (the sweep's, or trashed) comes back while its late payment still has to go back. */
function backInView(db: Database, orderId: string, paymentId: string) {
  return db.update(orders).set({ deletedAt: null, version: sql`${orders.version} + 1`, updatedAt: sql`unixepoch()` })
    .where(and(eq(orders.id, orderId), isNotNull(orders.deletedAt), lateReturnDueSql(sql`${paymentId}`)));
}

/**
 * The late payment could not be refunded automatically: in one batch, the
 * order's `late_payment` line says so (staff refund it by hand) and the
 * buyer's `refund_failed` notice is queued (it reaches staff as well). Once
 * per payment, whatever the retries.
 */
async function putLateRefundBeforeStaff(
  db: Database,
  input: { orderId: string; paymentId: string; amountMinor: number; currency: string; paymentMethod: string; metadata: string | null; mark: LatePaymentMark; reason: string; permanent: boolean },
): Promise<LatePaymentRefundOutcome> {
  const now = input.mark.counts === "no" ? null : await beyondTotalNow(db, input.orderId);
  const amount = fromMinor(Math.min(input.amountMinor, now?.minor ?? input.amountMinor), getDecimalPlaces(input.currency));
  const dedupeKey = `late-payment-refund-failed:${input.paymentId}`;
  const notificationOutboxId = await refundNotificationOutboxId(dedupeKey);
  await writeOrderRows(db, input.orderId, [
    ...await askStaffStatements(db, { ...input, data: { amount, provider: input.paymentMethod, reason: input.reason.slice(0, 300) } }),
    db.insert(notificationOutbox).values({
      ...createOrderNotificationOutboxInsertValues({
        orderId: input.orderId,
        notificationType: "refund_failed",
        dedupeKey,
        source: "late-payment",
        data: { amount },
      }),
      id: notificationOutboxId,
    }).onConflictDoNothing({ target: notificationOutbox.dedupeKey }),
  ]);
  return { status: "manual", reason: input.reason, notificationOutboxId };
}

/**
 * The payment is staff's now: `manual` when its provider cannot do it at all
 * (a hand return), `retry` when the failure may heal (the provider stays the
 * default; returning it by hand is a decision staff record). An order the
 * sweep archived comes back into view, and its timeline says why.
 */
async function askStaffStatements(
  db: Database,
  input: { orderId: string; paymentId: string; metadata: string | null; mark: LatePaymentMark; permanent: boolean; data: Record<string, unknown> },
): Promise<unknown[]> {
  const { statement: line } = await latePaymentEventStatement(db, { orderId: input.orderId, paymentId: input.paymentId, refund: "failed", data: input.data });
  return [
    db.update(orderPayments).set({
      metadata: withLateMark(input.metadata, leftToStaff(input.mark, input.permanent ? "manual" : "retry")),
      updatedAt: sql`unixepoch()`,
    }).where(eq(orderPayments.id, input.paymentId)),
    backInView(db, input.orderId, input.paymentId),
    line,
  ];
}

export type LateHoldOutcome =
  /** The provider let the hold go. */
  | { status: "released" }
  /** It took the request; its event, or the command sweep, finishes it. */
  | { status: "pending" }
  /** It cannot be let go automatically: staff do it at the provider, or wait for it to end (`heldUntil`, when the provider said). */
  | { status: "manual"; reason: string; amountMinor: number; currency: string; heldUntil: number | null };

/**
 * Have the provider let go of a hold its order cannot take
 * (`processPaymentAuthorized` recorded it set aside). A hold it cannot let go
 * is put before staff; an unknown outcome throws, and a retry asks again under
 * the same key.
 */
export async function releaseLateHold(
  db: Database,
  input: { orderId: string; paymentId: string },
  deps: Omit<AuthorizationCommandInput, "paymentId" | "actor"> & { lastAttempt?: boolean },
): Promise<LateHoldOutcome> {
  const payment = await readLatePayment(db, input);
  const manual = (reason: string, permanent = false) => leaveHoldToStaff(db, input, payment, reason, permanent);
  try {
    const { lastAttempt: _lastAttempt, ...command } = deps;
    const outcome = await voidAuthorizedPayment(db, { ...command, actor: { kind: "staff" }, paymentId: input.paymentId });
    if (outcome.outcome === "voided") return { status: "released" };
    if (outcome.outcome === "pending") return { status: "pending" };
    return await manual(outcome.declineReason ?? "The provider did not release the hold");
  } catch (error: unknown) {
    // Released, or captured (its confirmed event records that money), while this asked.
    const row = await db.select({ status: orderPayments.status }).from(orderPayments).where(eq(orderPayments.id, input.paymentId)).get();
    if (row?.status !== PaymentRecordStatus.AUTHORIZED) return { status: "released" };
    if (error instanceof ValidationError || error instanceof NotFoundError) return manual(error.message, true);
    if (deps.lastAttempt) return manual(error instanceof Error ? error.message : "The hold could not be released");
    throw error;
  }
}

/** The store asks the provider no more: staff release the hold there, or wait for it to end. */
async function leaveHoldToStaff(
  db: Database,
  input: { orderId: string; paymentId: string },
  payment: Awaited<ReturnType<typeof readLatePayment>>,
  reason: string,
  permanent = false,
): Promise<LateHoldOutcome> {
    const heldUntil = heldUntilOf(payment.metadata);
    await writeOrderRows(db, input.orderId, await askStaffStatements(db, {
      ...input,
      ...payment,
      permanent,
      data: {
        amount: fromMinor(payment.amountMinor, getDecimalPlaces(payment.currency)),
        provider: payment.paymentMethod,
        reason: reason.slice(0, 300),
        held: true,
        ...(heldUntil ? { heldUntil } : {}),
      },
    }));
    return { status: "manual", reason, amountMinor: payment.amountMinor, currency: payment.currency, heldUntil };
}

/** How long the drain asks a provider to release a hold before staff are asked instead. */
const RELEASE_GIVES_UP_SECONDS = 3 * 60 * 60;

/** The tick's part: each marked hold nobody has released yet is let go at its provider. */
export async function releaseDueHolds(
  db: Database,
  deps: Omit<AuthorizationCommandInput, "paymentId" | "actor">,
  limit: number,
): Promise<{ scanned: number; released: number }> {
  const due = await dueHoldReleases(db, Math.max(1, Math.min(limit, 100))).all();
  let released = 0;
  for (const hold of due) {
    try {
      const payment = { orderId: hold.orderId, paymentId: hold.id };
      const over = hold.tried === 1 && Math.floor(Date.now() / 1000) - hold.markedAt > RELEASE_GIVES_UP_SECONDS;
      const outcome = over
        ? await leaveHoldToStaff(db, payment, await readLatePayment(db, payment), "The provider never confirmed the release")
        : await releaseLateHold(db, payment, deps);
      if (outcome.status === "released") released += 1;
    } catch (error: unknown) {
      console.warn("[payments] A held payment could not be released; a later tick retries:", error instanceof Error ? error.name : "error");
    }
  }
  return { scanned: due.length, released };
}
