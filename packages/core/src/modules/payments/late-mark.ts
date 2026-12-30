// The mark on a payment that came late: money (or a hold) a provider took
// for an order that could not take it. It lives in the payment row's
// metadata, so the row, the list Money to return and the refund that sends
// it back all read one fact, in TypeScript and in SQL.
import { and, eq, inArray, notInArray, sql, type SQL, type SQLWrapper } from "drizzle-orm";
import type { Database } from "@scalius/database/client";
import { orderPayments, orders, paymentDisputes, paymentSessionAttempts, PaymentRecordStatus, refundAttempts, webhookEvents } from "@scalius/database/schema";
import { ACTIVE_REFUND_ATTEMPT_STATUSES, beyondTotalMinorSql, setAsideMarkSql, setAsideRowSql } from "../order-kernel";
import { qualifiedColumn } from "../../utils/qualified-column";
import { PAYMENT_BLOCKED_ORDER_STATUSES } from "./payable-order";

export { setAsideRowSql };

const LATE_PAYMENT_METADATA_KEY = "latePayment";

export interface LatePaymentMark {
  /** Why the order could not take it. */
  reason: string;
  /**
   * `"no"`: the order still owed something else when it came (a deposit paid
   * twice, the total before an edit). It is set aside: never part of what the
   * order was paid, owes or gave back, from the moment it lands until long
   * after it went back.
   */
  counts?: "no";
  /**
   * The money has not gone back yet, so staff see the order in Money to
   * return unless a refund is on its way: `retry` when its provider can still
   * send it, `manual` when the provider cannot refund (staff return it by
   * hand). Written as the money lands, taken off in the batch that records
   * all of it gone back or leaves the order nothing beyond its total
   * (`lateMoneyUsedStatement`), and written again when a provider turns that refund
   * back: no crash, spent retry or later refund can lose it.
   */
  refund?: "manual" | "retry";
  /**
   * The store itself sends it back, once: written as it lands, taken off when
   * that refund (or release) is sent or given up on. Money whose mark does not
   * say so is staff's to return, as every mark `refund` written before this
   * word existed was.
   */
  sending?: true;
}

/** The most a card network lets a hold stand, for one whose provider did not say (`heldUntil`). */
const HOLD_MAX_DAYS = 31;

/** The late mark a payment row carries, if any. */
export function latePaymentOf(metadata: string | null): LatePaymentMark | null {
  if (!metadata) return null;
  try {
    const value = (JSON.parse(metadata) as Record<string, unknown>)[LATE_PAYMENT_METADATA_KEY] as Partial<LatePaymentMark> | undefined;
    if (!value || typeof value !== "object" || typeof value.reason !== "string") return null;
    return {
      reason: value.reason,
      ...(value.counts === "no" ? { counts: "no" as const } : {}),
      ...(value.refund === "manual" || value.refund === "retry" ? { refund: value.refund } : {}),
      ...(value.sending === true ? { sending: true as const } : {}),
    };
  } catch {
    return null;
  }
}

/** The metadata with its late mark replaced. */
export function withLateMark(metadata: string | null, mark: LatePaymentMark): string {
  return JSON.stringify({ ...(metadata ? JSON.parse(metadata) as Record<string, unknown> : {}), [LATE_PAYMENT_METADATA_KEY]: mark });
}

/**
 * Of an order's payments, the late ones still going back by themselves: the
 * event that brought one is not over and the store sends it, or its refund or
 * release is with the provider. Read from that work, never from the mark
 * alone: a run that died, or a release given up on after days, takes nothing
 * off a mark, and what nobody works on is staff's to return.
 */
export async function lateMoneyOnItsWay(
  db: Database,
  orderId: string,
  payments: ReadonlyArray<{ id: string; metadata: string | null }>,
): Promise<ReadonlySet<string>> {
  const marked = new Map(payments.flatMap((payment) => {
    const mark = latePaymentOf(payment.metadata);
    return mark?.refund ? [[payment.id, mark] as const] : [];
  }));
  if (marked.size === 0) return new Set();
  const id = qualifiedColumn(orderPayments.id);
  const rows = await db.select({
    id: orderPayments.id,
    status: orderPayments.status,
    event: sql<number>`EXISTS (SELECT 1 FROM ${webhookEvents} WHERE ${qualifiedColumn(webhookEvents.orderId)} = ${orderId}
      AND ${qualifiedColumn(webhookEvents.status)} IN ('processing', 'retrying')
      AND json_extract(${qualifiedColumn(webhookEvents.payload)}, '$.event.providerRef') = ${qualifiedColumn(orderPayments.providerRef)})`,
    sent: sql<number>`(EXISTS (SELECT 1 FROM ${refundAttempts} WHERE ${qualifiedColumn(refundAttempts.sourcePaymentId)} = ${id}
        AND ${inArray(qualifiedColumn(refundAttempts.status), [...ACTIVE_REFUND_ATTEMPT_STATUSES])})
      OR (${qualifiedColumn(orderPayments.status)} = ${PaymentRecordStatus.AUTHORIZED} AND EXISTS (SELECT 1 FROM ${paymentSessionAttempts}
        WHERE ${qualifiedColumn(paymentSessionAttempts.attemptKey)} = 'void:' || ${id} AND ${qualifiedColumn(paymentSessionAttempts.status)} = 'pending')))`,
  }).from(orderPayments).where(eq(orderPayments.orderId, orderId)).all();
  // A hold the store releases itself is the payment drain's until it is gone or staff's (`releaseDueHolds`), event or none.
  const sending = (row: (typeof rows)[number]) => marked.get(row.id)!.sending === true && (Number(row.event) === 1 || row.status === PaymentRecordStatus.AUTHORIZED);
  return new Set(rows.filter((row) => marked.has(row.id) && (Number(row.sent) === 1 || sending(row))).map((row) => row.id));
}

/** Nothing sends the late payment back any more, and its provider may still do it: staff refund it, or return it by hand and say so. */
export function mayReturnByHand(payment: { id: string; metadata: string | null }, onItsWay: ReadonlySet<string>): boolean {
  return latePaymentOf(payment.metadata)?.refund === "retry" && !onItsWay.has(payment.id);
}

/**
 * Of an order's payment rows, the late ones whose money has all gone back
 * though their mark still asks for it, each with its metadata without that.
 */
export function returnedLatePayments(payments: ReadonlyArray<{ id: string; paymentType: string; status: string; amountMinor: number; metadata: string | null }>): Array<{ id: string; metadata: string }> {
  return payments.flatMap((payment) => {
    const mark = payment.paymentType === "refund" ? null : latePaymentOf(payment.metadata);
    if (!mark?.refund) return [];
    const refundedMinor = payments
      .filter((row) => row.paymentType === "refund" && row.status === PaymentRecordStatus.REFUNDED && refundSourcePaymentId(row.metadata) === payment.id)
      .reduce((sum, row) => sum + row.amountMinor, 0);
    const { refund: _refund, sending: _sending, ...kept } = mark;
    return refundedMinor >= payment.amountMinor ? [{ id: payment.id, metadata: withLateMark(payment.metadata, kept) }] : [];
  });
}

/** A late payment's metadata once a refund that completed is turned back: staff return the money again. Null for any other payment. */
export function lateReturnDueAgain(metadata: string | null): string | null {
  const mark = latePaymentOf(metadata);
  return mark ? withLateMark(metadata, leftToStaff(mark, mark.refund ?? "retry")) : null;
}

/** The mark once the store no longer sends the money itself: what is still here is staff's to return. */
export function leftToStaff({ sending: _sending, ...mark }: LatePaymentMark, refund: "manual" | "retry"): LatePaymentMark {
  return { ...mark, refund };
}

/** The payment is money set aside for its order (`counts: "no"`). */
export function isSetAside(metadata: string | null | undefined): boolean {
  return latePaymentOf(metadata ?? null)?.counts === "no";
}

/** The payment a refund row gives back (its metadata names it), when it says. */
export function refundSourcePaymentId(metadata: string | null): string | undefined {
  if (!metadata) return undefined;
  try {
    const value = (JSON.parse(metadata) as { sourcePaymentId?: unknown } | null)?.sourcePaymentId;
    return typeof value === "string" && value ? value : undefined;
  } catch {
    return undefined;
  }
}

/** Of an order's payment rows, those set aside and the refunds of them. */
export function setAsideRowIds(payments: ReadonlyArray<{ id: string; paymentType: string; metadata: string | null }>): Set<string> {
  const aside = new Set(payments.filter((payment) => payment.paymentType !== "refund" && isSetAside(payment.metadata)).map((payment) => payment.id));
  for (const payment of aside.size > 0 ? payments : []) {
    if (payment.paymentType === "refund" && aside.has(refundSourcePaymentId(payment.metadata) ?? "")) aside.add(payment.id);
  }
  return aside;
}

/** The payment a dispute row names is set aside: what a bank took of it is not the order's loss. */
export function disputeOfSetAsideSql(): SQL {
  return sql`EXISTS (SELECT 1 FROM ${orderPayments} AS aside_paid
    WHERE aside_paid.id = ${qualifiedColumn(paymentDisputes.paymentId)} AND ${setAsideMarkSql(sql`aside_paid.metadata`)})`;
}

/**
 * What the store still holds of an order's money set aside: received, less
 * what went back, less what banks withdrew of it. The order id is a value or
 * the outer order row's id.
 */
export function setAsideHeldSql(orderId: string | SQL): SQL<number> {
  return sql<number>`((SELECT coalesce(sum(CASE
        WHEN ${qualifiedColumn(orderPayments.paymentType)} = 'refund' AND ${qualifiedColumn(orderPayments.status)} = ${PaymentRecordStatus.REFUNDED} THEN -${qualifiedColumn(orderPayments.amountMinor)}
        WHEN ${qualifiedColumn(orderPayments.paymentType)} <> 'refund' AND ${qualifiedColumn(orderPayments.status)} = ${PaymentRecordStatus.SUCCEEDED} THEN ${qualifiedColumn(orderPayments.amountMinor)}
        ELSE 0 END), 0)
      FROM ${orderPayments} WHERE ${qualifiedColumn(orderPayments.orderId)} = ${orderId} AND ${setAsideRowSql()})
    - (SELECT coalesce(sum(CASE WHEN ${qualifiedColumn(paymentDisputes.funds)} = 'withdrawn' THEN ${qualifiedColumn(paymentDisputes.countedMinor)} ELSE 0 END), 0)
      FROM ${paymentDisputes} WHERE ${qualifiedColumn(paymentDisputes.orderId)} = ${orderId} AND ${disputeOfSetAsideSql()}))`.mapWith(Number);
}

/** A payment marked late and not given back, as `order_payments_late_refund_idx` (0220) holds them on every provider. */
export function lateRefundMarkedSql(metadata: SQLWrapper): SQL {
  return sql`json_extract(${metadata} /* scalius:as-indexed */, '$.latePayment.refund') IN ('manual', 'retry')`;
}

/** The payment (by its id column) came late and its mark still asks for its money. */
export function lateReturnDueSql(paymentId: SQL): SQL {
  return sql`EXISTS (SELECT 1 FROM ${orderPayments} AS late_due
    WHERE late_due.id = ${paymentId} AND ${lateRefundMarkedSql(sql`late_due.metadata`)})`;
}

/** The payment row (its columns) is a hold its provider still keeps: until it said, or as long as card networks allow. */
export function heldNowSql(row: { status: unknown; metadata: unknown; createdAt: unknown }): SQL {
  return sql`(${row.status} = ${PaymentRecordStatus.AUTHORIZED}
    AND coalesce(CAST(json_extract(${row.metadata}, '$.heldUntil') AS INTEGER), ${row.createdAt} + ${HOLD_MAX_DAYS * 86_400}) > unixepoch())`;
}

/**
 * What of a payment marked late (`order_payments` read as `late`) is still to
 * go back, minor units: of money taken, what came in less what was refunded
 * or withdrawn by a bank; of a hold, all of it while its provider still keeps
 * it, unless it is being released (one left to staff is not). The reader asks
 * for the mark (`lateRefundMarkedSql`).
 */
export function lateMoneyLeftSql(): SQL<number> {
  return sql<number>`(CASE
    WHEN late.status = ${PaymentRecordStatus.SUCCEEDED} THEN late.amount_minor
      - coalesce((SELECT sum(${refundAttempts.amountMinor}) FROM ${refundAttempts}
          WHERE ${refundAttempts.sourcePaymentId} = late.id AND ${refundAttempts.status} = 'refunded'), 0)
      - coalesce((SELECT sum(${paymentDisputes.countedMinor}) FROM ${paymentDisputes}
          WHERE ${paymentDisputes.paymentId} = late.id AND ${paymentDisputes.funds} = 'withdrawn'), 0)
    WHEN ${heldNowSql({ status: sql`late.status`, metadata: sql`late.metadata`, createdAt: sql`late.created_at` })}
      AND NOT EXISTS (SELECT 1 FROM ${paymentSessionAttempts}
        WHERE ${paymentSessionAttempts.attemptKey} = 'void:' || late.id AND (${paymentSessionAttempts.status} = 'pending'
          OR (${paymentSessionAttempts.status} = 'uncertain' AND json_extract(late.metadata, '$.latePayment.sending') IS NOT NULL))) THEN late.amount_minor
    ELSE 0 END)`.mapWith(Number);
}

/** The late payment (`late`) is on top of what the order counts as paid: set aside, or only held at the provider. */
export const lateBesideSql = () => sql`(${setAsideMarkSql(sql`late.metadata`)} OR late.status = ${PaymentRecordStatus.AUTHORIZED})`;

/**
 * An order (its id column) holds money that came late and has not gone back
 * (`lateMoneyLeftSql`). Reads the order's own rows only; the marked ones have
 * a partial index (`order_payments_late_refund_idx`, 0220). `beside`: only
 * money the order does not count as paid. What it counts is owed back as far
 * as it is beyond the total, and the order's own sums know that.
 */
export function lateMoneyToReturnSql(orderId: SQL, beside = false): SQL {
  return sql`EXISTS (SELECT 1 FROM ${orderPayments} AS late
    WHERE late.order_id = ${orderId} AND ${lateRefundMarkedSql(sql`late.metadata`)}${beside ? sql` AND ${lateBesideSql()}` : sql``} AND ${lateMoneyLeftSql()} > 0)`;
}

/**
 * For the batch that brought the order to what it holds: a late payment the
 * order counts has nothing left to give back once nothing is beyond its total
 * (an edit put it to use, its twin went back, its own refund sent the rest).
 * Its mark comes off, and it is the order's like any other payment.
 */
export function lateMoneyUsedStatement(db: Database, orderId: string) {
  return db.update(orderPayments).set({
    metadata: sql`json_remove(${orderPayments.metadata}, '$.latePayment.refund', '$.latePayment.sending')`,
    updatedAt: sql`unixepoch()`,
  }).where(and(
    eq(orderPayments.orderId, orderId),
    eq(orderPayments.status, PaymentRecordStatus.SUCCEEDED),
    lateRefundMarkedSql(orderPayments.metadata),
    sql`NOT ${setAsideMarkSql(sql`${orderPayments.metadata}`)}`,
    sql`EXISTS (SELECT 1 FROM ${orders} WHERE ${qualifiedColumn(orders.id)} = ${orderId} AND ${notInArray(qualifiedColumn(orders.status), [...PAYMENT_BLOCKED_ORDER_STATUSES])} AND ${beyondTotalMinorSql()} <= 0)`,
  ));
}

/** When the provider lets the payment's hold go (unix seconds), as it said, or null. */
export function heldUntilOf(metadata: string | null): number | null {
  try {
    const value = (JSON.parse(metadata ?? "{}") as { heldUntil?: unknown }).heldUntil;
    return typeof value === "number" && Number.isSafeInteger(value) ? value : null;
  } catch {
    return null;
  }
}

/** One payment or hold that came late and has not gone back. */
export interface LateMoney {
  paymentId: string;
  paymentMethod: string;
  amountMinor: number;
  /** Money held at the provider, not taken: it is let go, not refunded. */
  held: boolean;
  /** Nothing sends it back by itself (`lateMoneyOnItsWay`): staff do. */
  asked: boolean;
  heldUntil: number | null;
}

/** What a late payment the order counts may ask back: what is beyond the total, or, of an order that is over, all of it (null). */
export const beyondForLateMoney = (order: { status: string; beyondMinor: number }): number | null =>
  (PAYMENT_BLOCKED_ORDER_STATUSES as readonly string[]).includes(order.status) ? null : order.beyondMinor;

/**
 * An order's late payments and holds staff may have to give back, each with
 * what of it is (a refund on its way counts as gone): all that is left of one
 * set aside, and of those the order counts together what is beyond its total
 * (`beyondForLateMoney`), for an edit may have put some of it to use.
 */
export function listLateMoney(
  payments: ReadonlyArray<{ id: string; paymentType: string; paymentMethod: string; status: string; amountMinor: number; metadata: string | null }>,
  disputes: ReadonlyArray<{ paymentId: string; funds: string; countedMinor: number }>,
  onItsWay: ReadonlySet<string>,
  beyondMinor: number | null,
  nowSeconds = Math.floor(Date.now() / 1000),
): LateMoney[] {
  let beyondLeft = beyondMinor ?? Infinity;
  return payments.flatMap((payment) => {
    const mark = payment.paymentType === "refund" ? null : latePaymentOf(payment.metadata);
    if (!mark?.refund) return [];
    const heldUntil = heldUntilOf(payment.metadata);
    const held = payment.status === PaymentRecordStatus.AUTHORIZED;
    if (held ? heldUntil !== null && heldUntil <= nowSeconds : payment.status !== PaymentRecordStatus.SUCCEEDED) return [];
    const wentBack = payments
      .filter((row) => row.paymentType === "refund" && row.status !== PaymentRecordStatus.FAILED && refundSourcePaymentId(row.metadata) === payment.id)
      .reduce((sum, row) => sum + row.amountMinor, 0)
      + disputes.filter((dispute) => dispute.paymentId === payment.id && dispute.funds === "withdrawn").reduce((sum, dispute) => sum + dispute.countedMinor, 0);
    const left = payment.amountMinor - wentBack;
    const counted = !held && mark.counts !== "no";
    const amountMinor = counted ? Math.min(left, beyondLeft) : left;
    if (counted && amountMinor > 0) beyondLeft -= amountMinor;
    return amountMinor > 0
      ? [{ paymentId: payment.id, paymentMethod: payment.paymentMethod, amountMinor, held, asked: !onItsWay.has(payment.id), heldUntil: held ? heldUntil : null }]
      : [];
  });
}
