import {
  buildBatchGuard,
  isBatchGuardError,
  type Database,
} from "@scalius/database/client";
import {
  OrderStatus,
  PaymentStatus,
  orderPayments,
  orders,
  paymentSessionAttempts,
} from "@scalius/database/schema";
import {
  and,
  desc,
  eq,
  inArray,
  notInArray,
  sql,
} from "drizzle-orm";
import { setAsideRowSql } from "./late-mark";
import type { PaymentType } from "./types";
import { sessionReason } from "@scalius/shared/payment-session-state";
import { PAYMENT_HOLDING_STATUSES, PAYMENT_IN_FLIGHT_STATUSES } from "@scalius/shared/payment-record-state";
import { noActiveShipmentClaimCondition, writeOrderRows } from "../order-kernel";
import { hostedSession, sessionTransition } from "./session-lifecycle";

export type HostedPaymentReturnResult = "failed" | "cancelled";

export type HostedPaymentReturnOutcome =
  | "retry_ready"
  | "retry_suppressed"
  | "ignored";

export interface ReconcileHostedPaymentReturnInput {
  orderId: string;
  gateway: string;
  paymentType: PaymentType;
  result: HostedPaymentReturnResult;
  /**
   * Provider correlation supplied by the hosted return. It is never authority
   * by itself and must exactly match the latest server-created attempt.
   */
  providerCorrelationId: string;
}

const HOSTED_PAYMENT_RETURN_GUARD = "hosted_payment_return_conflict";
/** A placed order may hold earlier payments (a deposit): only one still on its way blocks another. */
const blockingPaymentStatuses = (order: { status: string }) =>
  [...(isPlaced(order) ? PAYMENT_IN_FLIGHT_STATUSES : PAYMENT_HOLDING_STATUSES)];
const RETRYABLE_ATTEMPT_STATUSES = new Set(["failed"]);
const TERMINAL_ORDER_STATUSES = [OrderStatus.CANCELLED, OrderStatus.RETURNED, OrderStatus.REFUNDED];

/** Past checkout: its method and state are its own, whatever becomes of an online payment. */
const isPlaced = (order: { status: string }) => order.status !== OrderStatus.INCOMPLETE;
/** What a placed order that still owes money reads. */
const OWING_PAYMENT_STATUSES = [PaymentStatus.UNPAID, PaymentStatus.FAILED, PaymentStatus.PARTIAL];

type HostedReturnOrder = {
  id: string;
  status: string;
  paymentMethod: string;
  paymentStatus: string;
  paidAmountMinor: number;
  balanceDueMinor: number;
  version: number;
  deletedAt: Date | null;
  shipmentClaimId: string | null;
  shipmentClaimExpiresAt: Date | null;
};

type HostedReturnAttempt = {
  id: string;
  status: string;
  providerCorrelationId: string | null;
};

/**
 * Converge an unsuccessful hosted-browser return into a same-order retry.
 *
 * The callback URL is context, not payment authority. A transition is allowed
 * only when a matching server-created attempt still belongs to an order that
 * can be paid: an unfinished checkout, which becomes `failed` with its
 * session, or a placed order that owes money (cash, an invoice, a balance),
 * where only the session ends and the order stays as it was. A payment row
 * that holds money blocks it, so an in-flight or late provider success wins.
 */
export async function reconcileHostedPaymentReturn(
  db: Database,
  input: ReconcileHostedPaymentReturnInput,
): Promise<HostedPaymentReturnOutcome> {
  const snapshot = await loadHostedReturnSnapshot(db, input);
  const classified = classifyHostedReturnSnapshot(snapshot, input);
  if (classified !== "transition") return classified;
  if (!snapshot.order || !snapshot.attempt) return "ignored";

  const { order, attempt } = snapshot;
  // Provider fail and buyer cancel converge on one state, `failed`
  // (`buyer_returned_failed` in the session table); lastError keeps which.
  const placed = isPlaced(order);
  const nowSeconds = Math.floor(Date.now() / 1000);
  const orderIsAsRead = and(
    eq(orders.id, order.id),
    eq(orders.version, order.version),
    sql`${orders.deletedAt} IS NULL`,
    ...(placed
      ? [
          notInArray(orders.status, [OrderStatus.INCOMPLETE, ...TERMINAL_ORDER_STATUSES]),
          inArray(orders.paymentStatus, OWING_PAYMENT_STATUSES),
          sql`${orders.balanceDueMinor} > 0`,
        ]
      : [
          eq(orders.paymentMethod, input.gateway),
          eq(orders.status, OrderStatus.INCOMPLETE),
          inArray(orders.paymentStatus, [PaymentStatus.UNPAID, PaymentStatus.FAILED]),
          sql`${orders.paidAmountMinor} <= 0`,
        ]),
  );
  const eligibility = sql`EXISTS (
    SELECT 1 FROM ${orders}
    WHERE ${orderIsAsRead}
      AND ${noActiveShipmentClaimCondition()}
      AND NOT EXISTS (
        SELECT 1 FROM ${orderPayments}
        WHERE ${orderPayments.orderId} = ${order.id}
          AND ${orderPayments.paymentType} = ${input.paymentType}
          AND ${inArray(orderPayments.status, blockingPaymentStatuses(order))}
          AND NOT ${setAsideRowSql()}
      )
      AND EXISTS (
        SELECT 1 FROM ${paymentSessionAttempts}
        WHERE ${paymentSessionAttempts.id} = ${attempt.id}
          AND ${paymentSessionAttempts.orderId} = ${order.id}
          AND ${paymentSessionAttempts.gateway} = ${input.gateway}
          AND ${paymentSessionAttempts.paymentType} = ${input.paymentType}
          AND ${paymentSessionAttempts.status} = ${attempt.status}
      )
  )`;
  const orderUpdate = placed ? [] : [db
    .update(orders)
    .set({ paymentStatus: PaymentStatus.FAILED, version: order.version + 1, updatedAt: sql`unixepoch()` })
    .where(orderIsAsRead)];

  try {
    if (attempt.status === "created") {
      await writeOrderRows(db, order.id, [
        buildBatchGuard(db, eligibility, HOSTED_PAYMENT_RETURN_GUARD),
        sessionTransition(db, "buyer_returned_failed", eq(paymentSessionAttempts.id, attempt.id), {
          lastError: sessionReason(input.result === "cancelled" ? "left" : "refused"),
          updatedAt: sql`${nowSeconds}`,
        }),
        ...orderUpdate,
      ]);
    } else {
      // Repair a legacy/partial transition where the attempt was already
      // terminal but the incomplete order remained unpaid.
      await writeOrderRows(db, order.id, [
        buildBatchGuard(db, eligibility, HOSTED_PAYMENT_RETURN_GUARD),
        ...orderUpdate,
      ]);
    }
  } catch (error: unknown) {
    if (!isBatchGuardError(error, HOSTED_PAYMENT_RETURN_GUARD)) throw error;
    const latest = await loadHostedReturnSnapshot(db, input);
    const latestClassification = classifyHostedReturnSnapshot(latest, input);
    return latestClassification === "transition" ? "ignored" : latestClassification;
  }

  return "retry_ready";
}

async function loadHostedReturnSnapshot(
  db: Database,
  input: ReconcileHostedPaymentReturnInput,
): Promise<{
  order: HostedReturnOrder | null;
  attempt: HostedReturnAttempt | null;
  hasUnsafePayment: boolean;
}> {
  const order = await db
    .select({
      id: orders.id,
      status: orders.status,
      paymentMethod: orders.paymentMethod,
      paymentStatus: orders.paymentStatus,
      paidAmountMinor: orders.paidAmountMinor,
      balanceDueMinor: orders.balanceDueMinor,
      version: orders.version,
      deletedAt: orders.deletedAt,
      shipmentClaimId: orders.shipmentClaimId,
      shipmentClaimExpiresAt: orders.shipmentClaimExpiresAt,
    })
    .from(orders)
    .where(eq(orders.id, input.orderId))
    .get();

  if (!order) return { order: null, attempt: null, hasUnsafePayment: false };

  // Only a hosted session: the transition below moves no other row, so the
  // order must never change on the strength of an off-session command's row.
  const attemptConditions = [
    hostedSession,
    eq(paymentSessionAttempts.orderId, input.orderId),
    eq(paymentSessionAttempts.gateway, input.gateway),
    eq(paymentSessionAttempts.paymentType, input.paymentType),
  ];
  const attempt = await db
    .select({
      id: paymentSessionAttempts.id,
      status: paymentSessionAttempts.status,
      providerCorrelationId: paymentSessionAttempts.providerCorrelationId,
    })
    .from(paymentSessionAttempts)
    .where(and(...attemptConditions))
    .orderBy(desc(paymentSessionAttempts.createdAt), desc(paymentSessionAttempts.id))
    .get();

  const unsafePayment = await db
    .select({ id: orderPayments.id })
    .from(orderPayments)
    .where(and(
      eq(orderPayments.orderId, input.orderId),
      eq(orderPayments.paymentType, input.paymentType),
      inArray(orderPayments.status, blockingPaymentStatuses(order)),
      sql`NOT ${setAsideRowSql()}`,
    ))
    .get();

  return {
    order,
    attempt: attempt ?? null,
    hasUnsafePayment: Boolean(unsafePayment),
  };
}

function classifyHostedReturnSnapshot(
  snapshot: {
    order: HostedReturnOrder | null;
    attempt: HostedReturnAttempt | null;
    hasUnsafePayment: boolean;
  },
  input: ReconcileHostedPaymentReturnInput,
): HostedPaymentReturnOutcome | "transition" {
  const { order, attempt, hasUnsafePayment } = snapshot;
  if (!order) return "ignored";

  if (
    order.deletedAt != null ||
    (!isPlaced(order) && order.paymentMethod !== input.gateway) ||
    order.paymentStatus === PaymentStatus.PAID ||
    order.paymentStatus === PaymentStatus.REFUNDED ||
    hasUnsafePayment
  ) {
    return "retry_suppressed";
  }

  if (!input.providerCorrelationId || attempt?.providerCorrelationId !== input.providerCorrelationId) {
    return "ignored";
  }

  const placed = isPlaced(order);
  const eligibleOrderState = placed
    ? !(TERMINAL_ORDER_STATUSES as string[]).includes(order.status)
      && (OWING_PAYMENT_STATUSES as string[]).includes(order.paymentStatus)
      && order.balanceDueMinor > 0
    : (order.paymentStatus === PaymentStatus.UNPAID || order.paymentStatus === PaymentStatus.FAILED)
      && order.paidAmountMinor <= 0;

  if (
    !eligibleOrderState ||
    !attempt ||
    (attempt.status !== "created" && !RETRYABLE_ATTEMPT_STATUSES.has(attempt.status))
  ) {
    return "ignored";
  }

  // The session already ended: a placed order needs nothing more, an unfinished checkout its `failed`.
  if (RETRYABLE_ATTEMPT_STATUSES.has(attempt.status) && (placed || order.paymentStatus === PaymentStatus.FAILED)) {
    return "retry_ready";
  }

  return "transition";
}
