// The lifetime of a provider payment session, bound to its order's hold: no
// session stays payable after the order it pays for is let go, and no session
// holds an order without a bound.
//
// Every state a hosted session can be in, every event that moves it, and how
// long each state may hold its order are written down once, in
// `SESSION_TRANSITIONS` and `SESSION_HOLD`; the writers below move a session
// only through `sessionTransition`, and session-lifecycle.test.ts checks the
// table exhaustively (every state against every event).
//
// - The hold counts from the buyer's last real payment attempt (a claim, not
//   a replay of a session already handed out), never past
//   `PAYMENT_HOLD_MAX_SECONDS` after the order was placed. A provider's
//   `processing` holds it for at most `PROVIDER_PROCESSING_HOLD_SECONDS` after
//   the session was opened.
// - When the hold ends, the stale-checkout sweep does not cancel an order
//   that still has a session the buyer could pay: in one batch, under the
//   same claim that would cancel it, those sessions become `cancelling`, a
//   durable command. The drain (`cancelDueSessions`) closes each through the
//   payment port's optional `cancelSession`. The order is archived only once
//   no session of it can take money.
// - No session is given up before its provider was asked what it took
//   (`queryPayment`): a provider may send no notice, and a buyer who paid may
//   never come back. "Paid" is applied as its notice would be; "not paid" on a
//   page that cannot be closed, and no answer, keep the command for
//   `SESSION_CANCEL_MAX_TRIES` tries. One given up on after that is asked
//   about once more, `SESSION_LAST_ASK_SECONDS` later.
// - A provider that answers the session was already paid, or that cannot
//   stop a payment in flight, moves it to `provider_processing`: the order
//   waits for its confirmation (bounded as above).
// - A new session for an order retires every other payable one first
//   (`retireOpenSessions`), so two tabs cannot both pay.
// - A provider's confirmed or failed event moves the session it names to
//   `paid` or `failed` in the batch that applies it. A payment that lands, by
//   a page or a saved card, closes every other page of its order there.
// - Money a session still takes for a closed order is recorded and refunded
//   automatically (late-payment.ts).
import { SESSION_STATUSES, sessionReason, type SessionStatus } from "@scalius/shared/payment-session-state";
import { and, asc, eq, inArray, isNotNull, ne, or, sql, type SQL } from "drizzle-orm";
import { safeBatch, type Database } from "@scalius/database/client";
import { orderPayments, orders, paymentSessionAttempts } from "@scalius/database/schema";
import { defineMachine } from "@scalius/shared/machine";
import { providerErrorOf } from "@scalius/shared/plugins/providers/kinds";
import { canOperateExistingPayments, type GatewaySettings, type PaymentEvent, type PaymentGateway } from "./gateways/port";
import { paymentProvidersFor, type PaymentProviders } from "./gateways/registry";
import { writeOrderRow } from "../order-kernel";

/**
 * The longest an unpaid checkout holds its stock, however often the buyer
 * starts a new payment: three hours after the order was placed, three times
 * the one-hour hold. A buyer who retries a declined card or switches method
 * needs minutes; three hours leaves room for a slow bank app or a second
 * device, and an abandoned or abusive checkout still gives its stock back the
 * same day. A payment the provider is completing has its own bound below.
 */
export const PAYMENT_HOLD_MAX_SECONDS = 3 * 60 * 60;
/**
 * The longest an order waits for a payment its provider reported in progress
 * (a bank debit), counted from when the session was opened: the slowest
 * delayed methods settle within two weeks.
 */
export const PROVIDER_PROCESSING_HOLD_SECONDS = 14 * 24 * 60 * 60;
/** A session its provider neither closes nor says was paid is given up on after this many tries, a minute more between each. */
export const SESSION_CANCEL_MAX_TRIES = 10;
/**
 * When a session given up on is asked about once more: its page may have
 * been paid since, and a provider without notices would never say so. A
 * provider's pages end within a day, or it closes or announces them (the
 * plugin SDK says so).
 */
export const SESSION_LAST_ASK_SECONDS = 24 * 60 * 60;
/** How long one call to the provider may take. */
const SESSION_CALL_DEADLINE_MS = 15_000;
const MAX_ERROR_LENGTH = 500;

/**
 * How long each state may hold its order, and whether the provider may still
 * take money on it (a declined card at Stripe can be paid again on the same
 * session, so `failed` is payable).
 */
export const SESSION_HOLD: Record<SessionStatus, { holds: "lease" | "buyer_activity" | "provider_processing" | "until_closed" | "none"; payable: boolean }> = {
    /** A claim creating the session: its five-minute lease. */
    processing: { holds: "lease", payable: false },
    /** Handed to the buyer: the hold, from the buyer's last attempt, capped from the order's placing. */
    created: { holds: "buyer_activity", payable: true },
    failed: { holds: "buyer_activity", payable: true },
    /** The provider is completing a payment: capped from the session's opening. */
    provider_processing: { holds: "provider_processing", payable: true },
    /** Being closed at its provider: the drain closes it within `SESSION_CANCEL_MAX_TRIES` ticks. */
    cancelling: { holds: "until_closed", payable: true },
    paid: { holds: "none", payable: false },
    cancelled: { holds: "none", payable: false },
};

/**
 * What moves a session: the claim (`claim_*`, `handed_out`, `create_failed`:
 * payment-session-attempts.ts), the buyer's hosted return (`buyer_*`), the
 * provider's facts (`provider_*`), the hold ending (`hold_ended`), a newer
 * session (`replaced`, `superseded_unopened`) and the drain's close answers
 * (`close_*`). A new session is a new row (`openSessionValues`), never a
 * closed one reused: a slot (one link's attempt identity) whose last session
 * closed opens its next generation (payment-session-attempts.ts
 * `nextPaymentSessionSlot`), so a provider reference is never overwritten.
 */
export const SESSION_TRANSITIONS = {
    /** The same attempt asked again: one that never reached a provider session, or whose claim lapsed. */
    claim_retried: { from: ["failed", "processing"], to: "processing" },
    /** A lapsed claim another payment of the order takes the place of. */
    claim_superseded: { from: ["processing"], to: "failed" },
    handed_out: { from: ["processing"], to: "created" },
    create_failed: { from: ["processing"], to: "failed" },
    buyer_returned_failed: { from: ["created"], to: "failed" },
    /** A session with no provider reference a gateway switch leaves behind. */
    superseded_unopened: { from: ["created"], to: "cancelled" },
    provider_processing: { from: ["created", "failed", "cancelling"], to: "provider_processing" },
    /** The provider took the money, or holds it: the page is done. */
    provider_confirmed: { from: ["processing", "created", "failed", "provider_processing", "cancelling"], to: "paid" },
    /** One declined try: the page itself may still take the next card, so one being closed goes on being closed. */
    provider_failed: { from: ["processing", "created", "provider_processing"], to: "failed" },
    hold_ended: { from: ["created", "failed", "provider_processing"], to: "cancelling" },
    replaced: { from: ["created", "failed", "provider_processing"], to: "cancelling" },
    close_cancelled: { from: ["cancelling"], to: "cancelled" },
    /** The buyer paid it, or the provider cannot stop a payment in flight: wait for its confirmation (bounded). */
    close_in_flight: { from: ["cancelling"], to: "provider_processing" },
    /** Its provider did not close it in all the tries and never said it was paid: the order waits no longer; late money is refunded. */
    close_given_up: { from: ["cancelling"], to: "cancelled" },
    /** An idle try that never reached its provider: there is no page to close or to ask about. */
    idle_ended: { from: ["created", "failed"], to: "cancelled" },
} as const satisfies Record<string, { from: readonly SessionStatus[]; to: SessionStatus }>;
export type SessionEvent = keyof typeof SESSION_TRANSITIONS;

/** The table above as the shared machine shape (`@scalius/shared/machine`). */
export const SESSION_MACHINE = defineMachine({
    name: "payment session",
    states: SESSION_STATUSES,
    initial: ["processing"],
    final: ["paid", "cancelled"],
    moves: SESSION_TRANSITIONS,
});

const statusList = (statuses: readonly string[]) => sql.join(statuses.map((status) => sql`${status}`), sql`, `);

/**
 * The most sessions one order is handed in 24 hours: each new one is a
 * provider session created and its predecessor cancelled at the provider, so
 * this bounds the provider calls a buyer can cause per order. Ten covers a
 * buyer who retries a declined card, switches between the receipt link and
 * the account page, and changes method a few times; past it they try again
 * the next day. An invoice's or a deposit's rest may be tried for months.
 */
export const MAX_PAYMENT_SESSIONS_PER_ORDER = 10;

/** The order's hosted sessions that count towards `MAX_PAYMENT_SESSIONS_PER_ORDER` now. */
export function recentPaymentSessionsCondition(orderId: string): SQL {
    return and(
        eq(paymentSessionAttempts.orderId, orderId),
        hostedSession,
        sql`${paymentSessionAttempts.createdAt} > unixepoch() - ${24 * 60 * 60}`,
    )!;
}

/**
 * Whether handing out `attemptKey` would open one session too many for its
 * order: a key that already has a session (a replay or a retry) never does.
 */
export async function paymentSessionsExhausted(db: Database, orderId: string, attemptKey: string): Promise<boolean> {
    const row = await db.select({
        total: sql<number>`count(*)`.mapWith(Number),
        existing: sql<number>`coalesce(sum(CASE WHEN ${paymentSessionAttempts.attemptKey} = ${attemptKey} THEN 1 ELSE 0 END), 0)`.mapWith(Number),
    }).from(paymentSessionAttempts).where(recentPaymentSessionsCondition(orderId)).get();
    return (row?.existing ?? 0) === 0 && (row?.total ?? 0) >= MAX_PAYMENT_SESSIONS_PER_ORDER;
}

/**
 * 1 when the order read is an unpaid checkout placed longer ago than
 * `PAYMENT_HOLD_MAX_SECONDS`, on the database's clock: a column for the
 * read that decides whether a session may still be handed out.
 */
export function checkoutHoldExpiredSql(): SQL<number> {
    return sql<number>`CASE WHEN ${orders.status} = 'incomplete'
        AND ${orders.createdAt} <= unixepoch() - ${PAYMENT_HOLD_MAX_SECONDS} THEN 1 ELSE 0 END`.mapWith(Number);
}

/**
 * A session handed to a buyer (off-session commands share the table: `pcharge_`,
 * `capture:`, `void:`). `sessionTransition` moves only these rows, so a reader
 * that picks a session to move selects with this too.
 */
export const hostedSession = sql`substr(${paymentSessionAttempts.attemptKey}, 1, 16) = 'payment_session:'`;

/** The sessions of one order the provider may still take money on (and that it can be asked about). */
const PAYABLE_STATUSES = SESSION_STATUSES.filter((status) => SESSION_HOLD[status].payable);

/**
 * The one way a session moves: the update of `event` (its source states to
 * its target) over the hosted sessions `where` selects.
 */
export function sessionTransition(
    db: Database,
    event: SessionEvent,
    where: SQL | undefined,
    extra: { [K in Exclude<keyof typeof paymentSessionAttempts.$inferInsert, "status" | "id">]?: (typeof paymentSessionAttempts.$inferInsert)[K] | SQL } = {},
) {
    const transition = SESSION_TRANSITIONS[event];
    return db.update(paymentSessionAttempts).set({
        claimId: null,
        claimExpiresAt: null,
        ...(transition.to === "cancelling" ? { attempts: 0 } : {}),
        updatedAt: sql`unixepoch()`,
        ...extra,
        status: transition.to,
    }).where(and(
        hostedSession,
        inArray(paymentSessionAttempts.status, [...transition.from]),
        where,
    ));
}

/** A new session's row: the only insert of a hosted session, claimed `processing`. */
export function openSessionValues<T extends Record<string, unknown>>(values: T & { status?: never }): T & { status: "processing" } {
    return { ...values, status: "processing" };
}

/** The session a provider's fact names: its order, its gateway, and its reference or the merchant reference. */
export function sessionNamedBy(event: { orderId: string; provider: string; providerRef?: string | null; correlationId?: string | null }): SQL {
    const byRef = event.providerRef ? eq(paymentSessionAttempts.providerSessionId, event.providerRef) : undefined;
    const byCorrelation = event.correlationId ? eq(paymentSessionAttempts.providerCorrelationId, event.correlationId) : undefined;
    return and(
        eq(paymentSessionAttempts.orderId, event.orderId),
        eq(paymentSessionAttempts.gateway, event.provider),
        byRef && byCorrelation ? or(byRef, byCorrelation) : byRef ?? byCorrelation ?? sql`1 = 0`,
    )!;
}

/**
 * The order's payment hold is still live (`SESSION_HOLD`): a session holds
 * it by its lease, by the buyer's last real attempt after `cutoffSeconds`
 * (the hold's length before now) while the order is younger than
 * `PAYMENT_HOLD_MAX_SECONDS`, by a payment in flight within its bound, or by
 * being closed. Order id and creation time are the swept order's columns;
 * `now` is the database's clock (`unixepoch()`), the one the timestamps
 * compared were written with (a test may pin it).
 */
export function paymentHoldLiveCondition(orderId: SQL, orderCreatedAt: SQL, cutoffSeconds: number, now: SQL = sql`unixepoch()`): SQL {
    const statuses = (holds: string) => statusList(SESSION_STATUSES.filter((status) => SESSION_HOLD[status].holds === holds));
    return sql`EXISTS (
        SELECT 1 FROM ${paymentSessionAttempts}
        WHERE ${paymentSessionAttempts.orderId} = ${orderId}
          AND ${hostedSession}
          AND (
            (${paymentSessionAttempts.status} IN (${statuses("lease")})
              AND ${paymentSessionAttempts.claimExpiresAt} > ${now})
            OR (${paymentSessionAttempts.status} IN (${statuses("buyer_activity")})
              AND ${paymentSessionAttempts.updatedAt} > ${cutoffSeconds}
              AND ${orderCreatedAt} > ${now} - ${sql.raw(String(PAYMENT_HOLD_MAX_SECONDS))})
            OR (${paymentSessionAttempts.status} IN (${statuses("provider_processing")})
              AND ${paymentSessionAttempts.createdAt} > ${now} - ${sql.raw(String(PROVIDER_PROCESSING_HOLD_SECONDS))})
            OR ${paymentSessionAttempts.status} IN (${statuses("until_closed")})
          )
    )`;
}

/** The order has a session its provider may still take money on (it is closed before the order is let go). */
export function openProviderSessionCondition(orderId: SQL): SQL {
    return sql`EXISTS (
        SELECT 1 FROM ${paymentSessionAttempts}
        WHERE ${paymentSessionAttempts.orderId} = ${orderId}
          AND ${hostedSession}
          AND ${paymentSessionAttempts.status} IN (${statusList(PAYABLE_STATUSES)})
          AND ${paymentSessionAttempts.providerSessionId} IS NOT NULL
    )`;
}

/**
 * How long a hosted session on a placed order (an invoice's payment page, a
 * receipt's pay-now link) stays open after the buyer last acted on it: past
 * it, the drain cancels the session at its provider (`cancelDueSessions`)
 * and it no longer counts as open. An unpaid checkout's own hold is shorter
 * (`PAYMENT_HOLD_MAX_SECONDS`, the stale-checkout sweep).
 */
export const PLACED_ORDER_SESSION_IDLE_SECONDS = 24 * 60 * 60;

/**
 * A hosted session the buyer could still pay, within its bound: `created`
 * or `failed` (a declined card can be paid again on the same session) last
 * touched within `PLACED_ORDER_SESSION_IDLE_SECONDS`, `provider_processing`
 * within `PROVIDER_PROCESSING_HOLD_SECONDS` of its opening, or `cancelling`
 * (being closed: the drain ends it within `SESSION_CANCEL_MAX_TRIES` ticks).
 */
const payableWithinBound = sql`(${hostedSession}
    AND ${paymentSessionAttempts.providerSessionId} IS NOT NULL
    AND (
      (${paymentSessionAttempts.status} IN ('created', 'failed')
        AND ${paymentSessionAttempts.updatedAt} > unixepoch() - ${PLACED_ORDER_SESSION_IDLE_SECONDS})
      OR (${paymentSessionAttempts.status} = 'provider_processing'
        AND ${paymentSessionAttempts.createdAt} > unixepoch() - ${PROVIDER_PROCESSING_HOLD_SECONDS})
      OR ${paymentSessionAttempts.status} = 'cancelling'
    ))`;
const runningClaim = sql`(${paymentSessionAttempts.status} = 'processing'
    AND ${paymentSessionAttempts.claimExpiresAt} IS NOT NULL
    AND ${paymentSessionAttempts.claimExpiresAt} > unixepoch())`;

/**
 * A payment attempt of the order that may still take money or is being set
 * up right now: a claim under a live lease (a hosted session being opened, an
 * off-session charge running), or a hosted session the buyer could still pay
 * within its bound (`payableWithinBound`). A payment recorded by hand beside
 * one could be counted twice. "Open" always ends: an idle page is closed by
 * the drain, a provider's processing is bounded, a close is bounded.
 */
export function openPaymentAttemptCondition(orderId: SQL): SQL {
    return sql`EXISTS (
        SELECT 1 FROM ${paymentSessionAttempts}
        WHERE ${paymentSessionAttempts.orderId} = ${orderId}
          AND (${runningClaim} OR ${payableWithinBound})
    )`;
}

/**
 * A payment of the order is being set up, or its provider is completing it:
 * the amount is settled, so staff do not change what the order costs until
 * it ends. A page the buyer merely left open is no such payment: the change
 * closes it (`requestSessionCancelStatement`).
 */
export function paymentUnderwayCondition(orderId: SQL): SQL {
    return sql`EXISTS (
        SELECT 1 FROM ${paymentSessionAttempts}
        WHERE ${paymentSessionAttempts.orderId} = ${orderId}
          AND (${runningClaim} OR (${paymentSessionAttempts.status} = 'provider_processing'
            AND ${paymentSessionAttempts.createdAt} > unixepoch() - ${PROVIDER_PROCESSING_HOLD_SECONDS}))
    )`;
}

/** Money of the order was taken or is held: a charge that was declined or cancelled is no payment. */
export function paymentTakenCondition(orderId: SQL): SQL {
    return sql`EXISTS (
        SELECT 1 FROM ${orderPayments}
        WHERE ${orderPayments.orderId} = ${orderId} AND ${orderPayments.status} NOT IN ('failed', 'cancelled')
    )`;
}

/** The order's open payment attempt (`openPaymentAttemptCondition`), a running claim first; null when none. */
export async function readOpenPaymentAttempt(db: Database, orderId: string): Promise<{ id: string; status: string; running: boolean } | null> {
    const running = sql<number>`CASE WHEN ${paymentSessionAttempts.status} = 'processing' THEN 1 ELSE 0 END`.mapWith(Number);
    const row = await db.select({ id: paymentSessionAttempts.id, status: paymentSessionAttempts.status, running })
        .from(paymentSessionAttempts)
        .where(and(eq(paymentSessionAttempts.orderId, orderId), sql`(${runningClaim} OR ${payableWithinBound})`))
        .orderBy(sql`${running} DESC`, sql`${paymentSessionAttempts.createdAt} DESC`)
        .limit(1)
        .get();
    return row ? { id: row.id, status: row.status, running: row.running === 1 } : null;
}

/**
 * Pages that ended, the session drain's first statements
 * (`cancelDueSessions`): one the buyer left untouched past
 * `PLACED_ORDER_SESSION_IDLE_SECONDS`, and a payment its provider has been
 * completing past `PROVIDER_PROCESSING_HOLD_SECONDS`. Each becomes a cancel
 * command (`hold_ended`), which the drain's read in the same batch takes:
 * closed at its provider, or asked about, whatever became of the order, since
 * its page may still have been paid (an unpaid checkout's hold is long over
 * by then, and the stale-checkout sweep has asked first). A try that never
 * reached its provider has no page to ask about: it just ends (`idle_ended`).
 * At most `rows` of each per tick, oldest first (no D1 call of their own). A
 * provider declares no expiry of its own pages to the platform: a page that must live longer (a voucher, a bank
 * reference) reports `processing`, which keeps its own 14-day bound.
 */
const IDLE_SESSIONS = sql`SELECT s.id, s.updated_at, s.provider_session_id FROM payment_session_attempts s
    WHERE s.status IN ('created', 'failed') AND s.updated_at <= unixepoch() - ${PLACED_ORDER_SESSION_IDLE_SECONDS}
      AND substr(s.attempt_key, 1, 16) = 'payment_session:'`;
const ENDED_SESSIONS = sql`${IDLE_SESSIONS}
    UNION ALL SELECT s.id, s.updated_at, s.provider_session_id FROM payment_session_attempts s
    WHERE s.status = 'provider_processing' AND s.created_at <= unixepoch() - ${PROVIDER_PROCESSING_HOLD_SECONDS}
      AND substr(s.attempt_key, 1, 16) = 'payment_session:'`;
const oldestSql = (sessions: SQL, page: SQL, rows: number) =>
    sql`SELECT ended.id FROM (${sessions}) AS ended WHERE ${page} ORDER BY ended.updated_at, ended.id LIMIT ${rows}`;

/** Whether the drain has pages to end (`cancelDueSessions`): one row at most. */
export function dueIdleSessionProbes(db: Database) {
    return [db.select({ id: paymentSessionAttempts.id }).from(paymentSessionAttempts)
        .where(sql`${paymentSessionAttempts.id} IN (${oldestSql(ENDED_SESSIONS, sql`1 = 1`, 1)})`).limit(1)];
}

/**
 * The statement that turns the order's payable sessions into durable cancel
 * commands (`hold_ended`, or `replaced` with `except` the new session), for
 * the caller's own batch, only while `authority` holds in that batch.
 */
export function requestSessionCancelStatement(db: Database, orderId: string, authority: SQL, except?: string) {
    return sessionTransition(db, except ? "replaced" : "hold_ended", and(
        eq(paymentSessionAttempts.orderId, orderId),
        isNotNull(paymentSessionAttempts.providerSessionId),
        except ? ne(paymentSessionAttempts.id, except) : undefined,
        authority,
    ));
}

/**
 * The provider reported a payment on this session in progress: the session
 * holds its order (bounded) and takes no new attempt meanwhile. False when
 * the event names no session the platform handed out.
 */
export async function markSessionProcessing(
    db: Database,
    event: { orderId: string; provider: string; providerRef: string; correlationId?: string | null },
): Promise<boolean> {
    const rows = await writeOrderRow(db, event.orderId, sessionTransition(db, "provider_processing", sessionNamedBy(event)).returning({ id: paymentSessionAttempts.id }));
    return rows.length > 0;
}

/** Whether a provider is still completing a payment for the order (within its bound). */
export async function hasProviderProcessingSession(db: Database, orderId: string): Promise<boolean> {
    const row = await db.select({ id: paymentSessionAttempts.id }).from(paymentSessionAttempts).where(and(
        eq(paymentSessionAttempts.orderId, orderId),
        eq(paymentSessionAttempts.status, "provider_processing"),
        sql`${paymentSessionAttempts.createdAt} > unixepoch() - ${PROVIDER_PROCESSING_HOLD_SECONDS}`,
    )).limit(1).get();
    return Boolean(row);
}

export interface SessionCloseDeps {
    /**
     * The loader of every gateway, never a request's own set: the page to close is another method's than the one
     * asked for, and a set without its app would read "nothing was paid" of a payment it cannot see.
     */
    providers: () => Promise<PaymentProviders>;
    encryptionKey: string | undefined;
    /** Applies a provider fact through the kernel (a session the buyer paid before it could be closed). */
    applyEvent: (input: { provider: string; event: PaymentEvent; source: string }) => Promise<unknown>;
}

/**
 * A session the drain asks about now: a cancel command never tried or past
 * its backoff (a minute per try), or one given up on whose last question is
 * due (`claim_expires_at`, as every row of this table waits).
 */
function dueCloseCondition(): SQL {
    return sql`((${paymentSessionAttempts.status} = 'cancelling'
        AND ${paymentSessionAttempts.updatedAt} <= unixepoch() - 60 * ${paymentSessionAttempts.attempts})
      OR (${paymentSessionAttempts.status} = 'cancelled' AND ${paymentSessionAttempts.claimExpiresAt} <= unixepoch() AND ${hostedSession}))`;
}

/** The drain's probe: one indexed row lookup with its list's own condition. */
export function dueSessionCancelProbes(db: Database) {
    return [db.select({ id: paymentSessionAttempts.id }).from(paymentSessionAttempts).where(dueCloseCondition()).limit(1)];
}

type CancelCommand = Pick<typeof paymentSessionAttempts.$inferSelect, "id" | "orderId" | "gateway" | "providerSessionId" | "status" | "attempts" | "createdAt">;

/** The columns a cancel command is read with. */
const CANCEL_COMMAND_COLUMNS = {
    id: paymentSessionAttempts.id,
    orderId: paymentSessionAttempts.orderId,
    gateway: paymentSessionAttempts.gateway,
    providerSessionId: paymentSessionAttempts.providerSessionId,
    status: paymentSessionAttempts.status,
    attempts: paymentSessionAttempts.attempts,
    createdAt: paymentSessionAttempts.createdAt,
};

/**
 * `closed`: it can take no money now (or the platform gave up on it: late
 * money is refunded). `in_flight`: the buyer paid it, or the provider is
 * completing a payment on it: the order waits for that payment.
 * `unpaid`: nothing was paid on it so far, and its provider cannot close it
 * or cannot be asked any more: it stays a command, and another session may be
 * handed out meanwhile (paid twice, the second payment is refunded).
 * `open`: the provider did not answer; asked again next tick.
 */
export type SessionCloseOutcome = "closed" | "in_flight" | "unpaid" | "open";

/** Ends a cancel command through the table, while it still is one. */
async function finishCancel(
    db: Database,
    command: CancelCommand,
    event: "close_cancelled" | "close_in_flight" | "close_given_up",
    extra: { lastError?: string; claimExpiresAt?: SQL; attempts?: number } = {},
): Promise<boolean> {
    const rows = await sessionTransition(db, event, eq(paymentSessionAttempts.id, command.id), {
        ...extra,
        lastError: extra.lastError?.slice(0, MAX_ERROR_LENGTH) ?? null,
    }).returning({ id: paymentSessionAttempts.id });
    return rows.length > 0;
}

/** A payment in flight on this session may still be waited for (`PROVIDER_PROCESSING_HOLD_SECONDS` from its opening). */
function withinProcessingBound(command: CancelCommand): boolean {
    return Number(command.createdAt) > Math.floor(Date.now() / 1000) - PROVIDER_PROCESSING_HOLD_SECONDS;
}

/** The session's gateway, able to answer for it, or null (its app is gone or paused, its keys unreadable). A read that fails is thrown: it says nothing about the page. */
async function gatewayOf(db: Database, deps: SessionCloseDeps, command: CancelCommand): Promise<{ gateway: PaymentGateway; settings: GatewaySettings } | null> {
    const gateway = (await paymentProvidersFor(deps.providers, command.gateway)).get(command.gateway);
    const settings = gateway ? await gateway.loadSettings(db, deps.encryptionKey) : null;
    return gateway && canOperateExistingPayments(gateway, settings) ? { gateway, settings } : null;
}

/** Whether the provider says the session was paid: its payment is then applied, once, as its own notice would be. */
async function applyPaidSession(deps: SessionCloseDeps, { gateway, settings }: { gateway: PaymentGateway; settings: GatewaySettings }, command: CancelCommand): Promise<boolean> {
    if (!gateway.queryPayment || !command.providerSessionId) return false;
    const { event } = await gateway.queryPayment({
        providerRef: command.providerSessionId,
        orderId: command.orderId,
        requestTimeoutMs: SESSION_CALL_DEADLINE_MS,
    }, { settings, signal: AbortSignal.timeout(SESSION_CALL_DEADLINE_MS) });
    if (event?.kind !== "confirmed" || event.orderId !== command.orderId) return false;
    await deps.applyEvent({ provider: gateway.id, event, source: "session_close" });
    return true;
}

const providerMessage = (error: unknown) => providerErrorOf(error)?.message ?? (error instanceof Error ? error.message : String(error));

/**
 * Close one session at its provider, or learn that it was paid
 * (`SessionCloseOutcome`). What it took is applied before the command ends,
 * so a run that dies between asks again. Nothing else ends it but its
 * provider's word that it is closed, or `SESSION_CANCEL_MAX_TRIES` tries.
 */
export async function closeSession(db: Database, deps: SessionCloseDeps, command: CancelCommand): Promise<SessionCloseOutcome> {
    const lastTry = command.attempts + 1 >= SESSION_CANCEL_MAX_TRIES;
    let outcome: SessionCloseOutcome = "unpaid";
    let note = "The provider of this session cannot be asked: its app is gone or its settings cannot be read.";
    try {
        const provider = command.providerSessionId ? await gatewayOf(db, deps, command) : null;
        if (provider) {
            let refused: unknown = null;
            const answer = await provider.gateway.cancelSession?.({
                providerRef: command.providerSessionId!,
                orderId: command.orderId,
                idempotencyKey: `cancel:${command.id}`,
                requestTimeoutMs: SESSION_CALL_DEADLINE_MS,
            }, { settings: provider.settings, signal: AbortSignal.timeout(SESSION_CALL_DEADLINE_MS) }).catch((error: unknown) => { refused = error; });
            if (answer?.status === "cancelled") return await finishCancel(db, command, "close_cancelled") ? "closed" : "open";
            if (await applyPaidSession(deps, provider, command)) {
                // Applied, or its event is kept and tried again: the order waits for it, within its bound.
                await finishCancel(db, command, withinProcessingBound(command) ? "close_in_flight" : "close_given_up");
                return "in_flight";
            }
            if (refused) throw refused;
            note = "The provider cannot close this session, and says nothing was paid on it so far.";
            if (answer) {
                outcome = "in_flight";
                note = answer.status === "paid"
                    ? "The provider says this session was paid; its payment could not be read yet."
                    : `The provider is completing a payment on this session (${answer.reason}).`;
                if ((answer.status === "not_cancellable" || lastTry) && withinProcessingBound(command)) {
                    await finishCancel(db, command, "close_in_flight", { lastError: sessionReason("closing", note) });
                    return outcome;
                }
            }
        }
    } catch (error: unknown) {
        outcome = "open";
        note = `The provider did not answer (${providerMessage(error)}).`;
    }
    if (lastTry) {
        return await finishCancel(db, command, "close_given_up", {
            // What it still takes is late money: refunded, on a closed order and on a paid one alike.
            lastError: sessionReason("given_up", note),
            attempts: 0,
            claimExpiresAt: sql`unixepoch() + ${SESSION_LAST_ASK_SECONDS}`,
        }) ? "closed" : "open";
    }
    await db.update(paymentSessionAttempts).set({
        attempts: sql`${paymentSessionAttempts.attempts} + 1`,
        lastError: sessionReason("closing", note).slice(0, MAX_ERROR_LENGTH),
        updatedAt: sql`unixepoch()`,
    }).where(and(eq(paymentSessionAttempts.id, command.id), eq(paymentSessionAttempts.status, "cancelling")));
    return outcome;
}

/** The last question about a session given up on: money its page took since is late, and given back. No answer: asked again an hour later, `SESSION_CANCEL_MAX_TRIES` times. */
async function askGivenUpSession(db: Database, deps: SessionCloseDeps, command: CancelCommand): Promise<void> {
    let askAgain = false;
    try {
        const provider = await gatewayOf(db, deps, command);
        if (provider) await applyPaidSession(deps, provider, command);
        else askAgain = true;
    } catch (error: unknown) {
        askAgain = true;
        console.warn("[payments] The last question about a payment session had no answer:", providerMessage(error));
    }
    await db.update(paymentSessionAttempts).set({
        attempts: sql`${paymentSessionAttempts.attempts} + 1`,
        claimExpiresAt: askAgain && command.attempts + 1 < SESSION_CANCEL_MAX_TRIES ? sql`unixepoch() + 3600` : null,
    }).where(and(eq(paymentSessionAttempts.id, command.id), eq(paymentSessionAttempts.status, "cancelled")));
}

/**
 * The session drain, one read batch: idle pages end first (`ENDED_SESSIONS`), then the due
 * cancel commands (those just made included) are read, oldest first, and each is closed at its provider
 * or asked about. `expired` counts the idle pages ended.
 */
export async function cancelDueSessions(db: Database, deps: SessionCloseDeps, limit: number): Promise<{ scanned: number; closed: number; expired: number }> {
    const rows = Math.max(1, Math.min(limit, 100));
    const oldest = (sessions: SQL, page: SQL) => sql`${paymentSessionAttempts.id} IN (${oldestSql(sessions, page, rows)})`;
    const [ended, unopened, due] = await safeBatch(db, [
        sessionTransition(db, "hold_ended", oldest(ENDED_SESSIONS, sql`ended.provider_session_id IS NOT NULL`)).returning({ id: paymentSessionAttempts.id }),
        sessionTransition(db, "idle_ended", oldest(IDLE_SESSIONS, sql`ended.provider_session_id IS NULL`)).returning({ id: paymentSessionAttempts.id }),
        db.select(CANCEL_COMMAND_COLUMNS).from(paymentSessionAttempts)
            .where(dueCloseCondition())
            .orderBy(asc(paymentSessionAttempts.updatedAt))
            .limit(rows),
    ] as const) as unknown as [Array<{ id: string }>, Array<{ id: string }>, CancelCommand[]];
    let closed = 0;
    for (const command of due) {
        try {
            if (command.status === "cancelled") await askGivenUpSession(db, deps, command);
            else if (!["open", "unpaid"].includes(await closeSession(db, deps, command))) closed += 1;
        } catch (error: unknown) {
            console.warn("[payments] A payment session could not be closed; the next tick retries:", error instanceof Error ? error.name : "error");
        }
    }
    return { scanned: due.length, closed, expired: ended.length + unopened.length };
}

/**
 * Before a new session is handed out for an order: every other session of
 * the order the buyer could still pay becomes a cancel command (durably,
 * first), and each is closed now, one left from earlier too. `in_flight`: the
 * provider answered one was already paid or is completing a payment on it.
 * `open`: a provider did not confirm its page is closed, so it can still take
 * the money (the drain asks again, and gives up after its tries). In both
 * cases the caller hands out no new session. One its provider has no way to
 * close, and says is unpaid (`unpaid`), does not keep the buyer from a new one.
 */
export async function retireOpenSessions(
    db: Database,
    deps: SessionCloseDeps,
    input: { orderId: string; keepAttemptId: string },
): Promise<SessionCloseOutcome> {
    const [, commands] = await safeBatch(db, [
        requestSessionCancelStatement(db, input.orderId, sql`1 = 1`, input.keepAttemptId),
        db.select(CANCEL_COMMAND_COLUMNS).from(paymentSessionAttempts).where(and(
            eq(paymentSessionAttempts.orderId, input.orderId),
            hostedSession,
            eq(paymentSessionAttempts.status, "cancelling"),
        )),
    ] as const) as unknown as [unknown, CancelCommand[]];
    let outcome: SessionCloseOutcome = "closed";
    for (const command of commands) {
        const closed = await closeSession(db, deps, command).catch((error: unknown): SessionCloseOutcome => {
            // Left a command: the drain closes it.
            console.warn("[payments] A replaced payment session could not be closed now; the drain retries:", error instanceof Error ? error.name : "error");
            return "open";
        });
        if (closed === "in_flight" || (closed === "open" && outcome === "closed")) outcome = closed;
    }
    return outcome;
}
