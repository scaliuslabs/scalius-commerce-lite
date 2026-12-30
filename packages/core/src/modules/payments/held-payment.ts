// A payment held at its provider (a card authorized, not charged). While an
// order has one, no other payment is asked for, and the order keeps its
// method. Money that lands any other way (another payment, cash, a recorded
// payment), an order changed to cash, and goods back until nothing is due,
// leave the hold nothing to pay: the same batch marks it late (`letHoldGoStatements`), and the drain has its
// provider release it (`releaseDueHolds`, late-payment.ts).
import { and, eq, sql, type SQL } from "drizzle-orm";
import type { BatchItem } from "drizzle-orm/batch";
import type { Database } from "@scalius/database/client";
import { orderEvents, orderPayments, paymentSessionAttempts, PaymentRecordStatus } from "@scalius/database/schema";
import { getDecimalPlaces } from "@scalius/shared/currency";
import { sha256Hex } from "@scalius/shared/hash";
import { fromMinor } from "@scalius/shared/money";
import { orderEventData } from "../../utils/agent-attribution";
import { qualifiedColumn } from "../../utils/qualified-column";
import { heldNowSql, heldUntilOf, lateRefundMarkedSql, setAsideRowSql, withLateMark } from "./late-mark";

type SQLiteBatchItem = BatchItem<"sqlite">;

/**
 * The order's `late_payment` timeline line for one payment: `automatic` when
 * it is recorded, `failed` when its refund could not be made, `kept` when the
 * order has use for it by then. One id per
 * payment and outcome, so a retry adds nothing.
 */
export async function latePaymentEventStatement(
  db: Database,
  input: { orderId: string; paymentId: string; refund: "automatic" | "failed" | "by_hand" | "kept"; data: Record<string, unknown>; when?: SQL },
): Promise<{ statement: SQLiteBatchItem }> {
  const id = `oev_k${(await sha256Hex(`order-event\0${input.orderId}\0late_payment\0${input.paymentId}:${input.refund}`)).slice(0, 32)}`;
  // Wrapped: a query builder handed through a promise would run on its own.
  return { statement: db.insert(orderEvents).select(sql`
    SELECT ${id}, ${input.orderId}, 'late_payment', NULL, ${orderEventData({ ...input.data, refund: input.refund })}, NULL, NULL, unixepoch()
    WHERE ${input.when ?? sql`1 = 1`}
  `).onConflictDoNothing() as unknown as SQLiteBatchItem };
}

/**
 * The payment an order has held for it, by id, or null: read with the order
 * row, so its version answers for it (a hold landing or ending moves it).
 */
export function heldPaymentIdSql(orderId: string | SQL): SQL<string | null> {
  return sql<string | null>`(SELECT ${orderPayments.id} FROM ${orderPayments}
    WHERE ${orderPayments.orderId} = ${orderId} AND ${orderPayments.status} = ${PaymentRecordStatus.AUTHORIZED} AND NOT ${setAsideRowSql()} LIMIT 1)`;
}

/** The order has a payment held that its provider still keeps: it asks for no other. */
export function paymentHeldSql(orderId: string): SQL<number> {
  return sql<number>`EXISTS (SELECT 1 FROM ${orderPayments}
    WHERE ${orderPayments.orderId} = ${orderId} AND ${heldNowSql(orderPayments)} AND NOT ${setAsideRowSql()})`.mapWith(Number);
}

/**
 * What lets an order's hold go, for the batch that leaves it nothing to pay:
 * the hold is set aside and to be released, and the timeline says so. Nothing
 * for an order without one, or when the hold is `landing`: the payment the
 * batch records. The batch proves the order's version it read `heldPaymentId`
 * with, or gives `when`: what must be true, as the batch runs, for the hold to go.
 */
export async function letHoldGoStatements(
  db: Database,
  input: { orderId: string; heldPaymentId: string | null; landing?: string; reason: string; when?: SQL },
): Promise<SQLiteBatchItem[]> {
  if (!input.heldPaymentId || input.heldPaymentId === input.landing) return [];
  const hold = await db.select({ amountMinor: orderPayments.amountMinor, currency: orderPayments.currency, provider: orderPayments.paymentMethod, metadata: orderPayments.metadata })
    .from(orderPayments).where(eq(orderPayments.id, input.heldPaymentId)).get();
  if (!hold) return [];
  const heldUntil = heldUntilOf(hold.metadata);
  const { statement: line } = await latePaymentEventStatement(db, {
    orderId: input.orderId,
    paymentId: input.heldPaymentId,
    refund: "automatic",
    data: { amount: fromMinor(hold.amountMinor, getDecimalPlaces(hold.currency)), provider: hold.provider, held: true, ...(heldUntil ? { heldUntil } : {}) },
    when: input.when,
  });
  return [
    db.update(orderPayments).set({
      metadata: withLateMark(hold.metadata, { reason: input.reason, counts: "no", refund: "retry", sending: true }),
      updatedAt: sql`unixepoch()`,
    }).where(and(eq(orderPayments.id, input.heldPaymentId), eq(orderPayments.status, PaymentRecordStatus.AUTHORIZED), input.when)) as unknown as SQLiteBatchItem,
    line,
  ];
}

/** How soon a release that failed is asked again. */
const RELEASE_RETRY_SECONDS = 5 * 60;

/**
 * The marked holds nobody has released yet, by the partial index on late
 * payments. One whose provider took the request (`pending`) ends by its
 * event; one asked moments ago waits.
 */
export function dueHoldReleases(db: Database, limit: number) {
  return db.select({
    id: orderPayments.id,
    orderId: orderPayments.orderId,
    markedAt: sql<number>`${orderPayments.updatedAt}`.mapWith(Number),
    /** Its provider was asked before, and still keeps it. */
    tried: sql<number>`EXISTS (SELECT 1 FROM ${paymentSessionAttempts}
      WHERE ${paymentSessionAttempts.attemptKey} = 'void:' || ${qualifiedColumn(orderPayments.id)})`.mapWith(Number),
  })
    .from(orderPayments)
    .where(sql`${lateRefundMarkedSql(orderPayments.metadata)}
      AND json_extract(${orderPayments.metadata}, '$.latePayment.sending') IS NOT NULL
      AND ${heldNowSql(orderPayments)}
      AND NOT EXISTS (SELECT 1 FROM ${paymentSessionAttempts}
        WHERE ${paymentSessionAttempts.attemptKey} = 'void:' || ${qualifiedColumn(orderPayments.id)}
          AND (${paymentSessionAttempts.status} = 'pending' OR ${paymentSessionAttempts.updatedAt} > unixepoch() - ${RELEASE_RETRY_SECONDS}))`)
    .limit(limit);
}
