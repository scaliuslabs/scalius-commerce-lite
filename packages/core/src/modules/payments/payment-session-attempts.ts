import { buildBatchGuard, isBatchGuardError, type Database } from "@scalius/database/client";
import { orders, paymentSessionAttempts } from "@scalius/database/schema";
import { and, desc, eq, gt, isNotNull, isNull, lte, ne, or, sql } from "drizzle-orm";
import { AppError, ConflictError, ServiceUnavailableError } from "@scalius/core/errors";
import { getDecimalPlaces } from "@scalius/shared/currency";
import { fromMinor } from "@scalius/shared/money";
import type { PaymentType } from "./types";
import { sessionReason } from "@scalius/shared/payment-session-state";
import { sha256Hex } from "@scalius/shared/hash";
import { writeOrderRows } from "../order-kernel";
import { openSessionValues, sessionTransition } from "./session-lifecycle";

export interface PaymentSessionAttemptIdentity {
  attemptKey: string;
  requestHash: string;
  transactionSuffix: string;
  orderId: string;
  gateway: string;
  paymentType: PaymentType;
  amountMinor: number;
  currency: string;
}

export interface BuildPaymentSessionAttemptIdentityInput {
  orderId: string;
  gateway: string;
  paymentType: PaymentType;
  amountMinor: number;
  currency: string;
  receiptToken?: string;
  proof?: {
    kind: "receipt" | "customer_account" | "agent_context";
    value: string;
  };
  requestContext?: Record<string, unknown>;
}

export interface ClaimPaymentSessionAttemptInput extends PaymentSessionAttemptIdentity {
  /** The version of the order the amount was read from: the claim holds only on it. */
  orderVersion: number;
  providerCorrelationId?: string | null;
}

/**
 * The order is no longer the one the payment was worked out from (staff
 * changed it), or another payment of it is being set up right now: nothing
 * was claimed. The caller reads the order again and decides anew.
 */
export class PaymentClaimLostError extends ConflictError {
  constructor() {
    super("The order changed while the payment was starting. Try again.");
  }
}

const PAYMENT_CLAIM_GUARD = "payment_claim_order_moved";

export interface ClaimedPaymentSessionAttempt {
  id: string;
  attemptKey: string;
  claimId: string;
  attempts: number;
  providerCorrelationId?: string | null;
}

export type PaymentSessionAttemptProcessingResult = {
  status: "processing";
  retryable: true;
  retryAfterSeconds: number;
  orderId: string;
  gateway: string;
  paymentType: PaymentType;
  message: string;
};

export type PaymentSessionAttemptClaimResult<TResponse> =
  | { status: "claimed"; attempt: ClaimedPaymentSessionAttempt }
  | { status: "replay"; response: TResponse }
  | PaymentSessionAttemptProcessingResult;

const PAYMENT_SESSION_ATTEMPT_LEASE_SECONDS = 5 * 60;
const PAYMENT_SESSION_PROCESSING_RETRY_AFTER_SECONDS = 2;
const MAX_ERROR_LENGTH = 500;
type AttemptRow = typeof paymentSessionAttempts.$inferSelect;

export interface AdminPaymentSessionAttemptView {
  id: string;
  orderId: string;
  gateway: string;
  paymentType: string;
  amount: number;
  currency: string;
  status: string;
  attempts: number;
  providerSessionId: string | null;
  providerCorrelationId: string | null;
  lastError: string | null;
  claimExpiresAt: number | null;
  createdAt: number;
  updatedAt: number;
  activeProcessing: boolean;
  staleProcessing: boolean;
}

export async function buildPaymentSessionAttemptIdentity(
  input: BuildPaymentSessionAttemptIdentityInput,
): Promise<PaymentSessionAttemptIdentity> {
  const proof = resolveAttemptProof(input);
  const proofHash = await sha256Hex(proof.value);
  const currency = input.currency.trim().toLowerCase();
  const amountMinor = input.amountMinor;
  if (!Number.isSafeInteger(amountMinor) || amountMinor <= 0) {
    throw new ServiceUnavailableError("Payment amount is unavailable. Please refresh and try again.");
  }
  const canonical = proof.kind === "receipt"
    ? {
        orderId: input.orderId,
        gateway: input.gateway,
        paymentType: input.paymentType,
        amountMinor,
        currency,
        receiptTokenHash: proofHash,
        requestContext: input.requestContext ?? null,
      }
    : {
        orderId: input.orderId,
        gateway: input.gateway,
        paymentType: input.paymentType,
        amountMinor,
        currency,
        proofKind: proof.kind,
        proofHash,
        requestContext: input.requestContext ?? null,
      };
  const requestHash = await sha256Hex(stableStringify(canonical));

  return {
    attemptKey: `payment_session:${input.gateway}:${requestHash}`,
    requestHash,
    transactionSuffix: requestHash.slice(0, 8).toUpperCase(),
    orderId: input.orderId,
    gateway: input.gateway,
    paymentType: input.paymentType,
    amountMinor,
    currency,
  };
}

/**
 * The attempt identity a link opens now. A link's identity is its slot: the
 * slot's latest session is replayed or retried while it can be, and once it
 * is closed (cancelled, being cancelled, paid, or failed with a provider
 * session the buyer could still pay; or handed out once, for a provider whose
 * page opens only once) the slot opens its next generation, a
 * new session under a new provider idempotency key and merchant reference. A
 * closed session is never reused, so a provider reference is never
 * overwritten, and a buyer can always pay from any link, any number of times.
 */
export async function currentPaymentSessionSlot(
  db: Database,
  identity: PaymentSessionAttemptIdentity,
  { pageOpensOnce = false }: { pageOpensOnce?: boolean } = {},
): Promise<PaymentSessionAttemptIdentity> {
  const generationPrefix = `${identity.attemptKey}:g`;
  const rows = await db.select({
    attemptKey: paymentSessionAttempts.attemptKey,
    status: paymentSessionAttempts.status,
    providerSessionId: paymentSessionAttempts.providerSessionId,
  }).from(paymentSessionAttempts).where(and(
    eq(paymentSessionAttempts.orderId, identity.orderId),
    or(
      eq(paymentSessionAttempts.attemptKey, identity.attemptKey),
      sql`substr(${paymentSessionAttempts.attemptKey}, 1, ${generationPrefix.length}) = ${generationPrefix}`,
    ),
  )).all();
  const generationOf = (key: string) => key === identity.attemptKey ? 0 : Number(key.slice(generationPrefix.length)) || 0;
  const latest = rows.reduce<(typeof rows)[number] | null>((best, row) =>
    !best || generationOf(row.attemptKey) > generationOf(best.attemptKey) ? row : best, null);
  if (!latest) return identity;
  const closed = latest.status === "cancelled" || latest.status === "cancelling" || latest.status === "paid"
    || (latest.status === "failed" && latest.providerSessionId !== null)
    || (latest.status === "created" && pageOpensOnce);
  return withGeneration(identity, generationOf(latest.attemptKey) + (closed ? 1 : 0));
}

async function withGeneration(identity: PaymentSessionAttemptIdentity, generation: number): Promise<PaymentSessionAttemptIdentity> {
  if (generation === 0) return identity;
  const requestHash = await sha256Hex(`${identity.requestHash}:g${generation}`);
  return {
    ...identity,
    attemptKey: `${identity.attemptKey}:g${generation}`,
    requestHash,
    transactionSuffix: requestHash.slice(0, 8).toUpperCase(),
  };
}

function resolveAttemptProof(input: BuildPaymentSessionAttemptIdentityInput): {
  kind: "receipt" | "customer_account" | "agent_context";
  value: string;
} {
  const proof = input.proof ?? (input.receiptToken ? { kind: "receipt" as const, value: input.receiptToken } : null);
  if (!proof?.value?.trim()) {
    throw new ServiceUnavailableError("Payment session proof is unavailable. Please try again.");
  }
  return {
    kind: proof.kind,
    value: proof.value.trim(),
  };
}

const LAPSED_CLAIM = or(isNull(paymentSessionAttempts.claimExpiresAt), lte(paymentSessionAttempts.claimExpiresAt, sql`unixepoch()`));
const CLAIMED_COLUMNS = {
  id: paymentSessionAttempts.id,
  attemptKey: paymentSessionAttempts.attemptKey,
  claimId: paymentSessionAttempts.claimId,
  attempts: paymentSessionAttempts.attempts,
  providerCorrelationId: paymentSessionAttempts.providerCorrelationId,
};

/**
 * One claim's batch, all or nothing: the order is still the one the amount
 * was read from and no other payment of it is being set up (whatever the
 * method: a second page would take the money twice); a claim whose lease ran
 * out makes way; then the claim itself. Staff changes to an order wait while
 * a claim runs (payment-session-guard.ts), so between the two an order's
 * payment is never started for a total it no longer has.
 */
async function claimInBatch(
  db: Database,
  input: ClaimPaymentSessionAttemptInput,
  claim: ReturnType<typeof insertClaim> | ReturnType<typeof retryClaim>,
): Promise<ClaimedPaymentSessionAttempt | null> {
  try {
    const [, , rows] = await writeOrderRows(db, input.orderId, [
      buildBatchGuard(db, sql`EXISTS (
        SELECT 1 FROM ${orders} WHERE ${orders.id} = ${input.orderId} AND ${orders.version} = ${input.orderVersion} AND ${orders.deletedAt} IS NULL
      ) AND NOT EXISTS (
        SELECT 1 FROM ${paymentSessionAttempts} WHERE ${paymentSessionAttempts.orderId} = ${input.orderId}
          AND ${paymentSessionAttempts.attemptKey} <> ${input.attemptKey}
          AND ${paymentSessionAttempts.status} = 'processing'
          AND ${paymentSessionAttempts.claimExpiresAt} > unixepoch()
      )`, PAYMENT_CLAIM_GUARD),
      sessionTransition(db, "claim_superseded", and(
        eq(paymentSessionAttempts.orderId, input.orderId),
        ne(paymentSessionAttempts.attemptKey, input.attemptKey),
        LAPSED_CLAIM,
      ), { lastError: sessionReason("superseded") }),
      claim,
    ]) as [unknown, unknown, ClaimedPaymentSessionAttempt[]];
    return rows[0] ?? null;
  } catch (error: unknown) {
    if (isBatchGuardError(error, PAYMENT_CLAIM_GUARD)) throw new PaymentClaimLostError();
    throw error;
  }
}

const claimLease = () => ({
  claimId: createPaymentSessionClaimId(),
  claimExpiresAt: sql`unixepoch() + ${PAYMENT_SESSION_ATTEMPT_LEASE_SECONDS}`,
  lastError: null,
});

function insertClaim(db: Database, input: ClaimPaymentSessionAttemptInput) {
  return db.insert(paymentSessionAttempts).values(openSessionValues({
    id: createPaymentSessionAttemptId(),
    attemptKey: input.attemptKey,
    providerStartedAt: null,
    orderId: input.orderId,
    gateway: input.gateway,
    paymentType: input.paymentType,
    amountMinor: input.amountMinor,
    currency: input.currency,
    requestHash: input.requestHash,
    providerCorrelationId: input.providerCorrelationId ?? null,
    attempts: 1,
    ...claimLease(),
    createdAt: sql`unixepoch()`,
    updatedAt: sql`unixepoch()`,
  })).onConflictDoNothing().returning(CLAIMED_COLUMNS);
}

/**
 * The same attempt asked again: only one that never got a provider session
 * (its provider reference is never overwritten) or whose claim lapsed.
 */
function retryClaim(db: Database, input: ClaimPaymentSessionAttemptInput, existing: AttemptRow) {
  return sessionTransition(db, "claim_retried", and(
    eq(paymentSessionAttempts.attemptKey, input.attemptKey),
    or(
      and(eq(paymentSessionAttempts.status, "failed"), isNull(paymentSessionAttempts.providerSessionId)),
      and(eq(paymentSessionAttempts.status, "processing"), LAPSED_CLAIM),
    ),
  ), {
    ...claimLease(),
    providerCorrelationId: input.providerCorrelationId ?? existing.providerCorrelationId,
    attempts: sql`${paymentSessionAttempts.attempts} + 1`,
  }).returning(CLAIMED_COLUMNS);
}

/** Claims the attempt, replays the page it already opened, or says it is being set up. */
export async function claimPaymentSessionAttempt<TResponse>(
  db: Database,
  input: ClaimPaymentSessionAttemptInput,
): Promise<PaymentSessionAttemptClaimResult<TResponse>> {
  const inserted = await claimInBatch(db, input, insertClaim(db, input));
  if (inserted) return { status: "claimed", attempt: inserted };

  const existing = await selectPaymentSessionAttemptByKey(db, input.attemptKey);
  // A replay is not a new payment attempt: it never extends the order's hold.
  const settled = existing && standingAttempt<TResponse>(existing);
  if (settled) return settled;
  const reclaimed = existing && await claimInBatch(db, input, retryClaim(db, input, existing));
  if (reclaimed) return { status: "claimed", attempt: reclaimed };

  // Another request of the same attempt was faster.
  const latest = await selectPaymentSessionAttemptByKey(db, input.attemptKey);
  const now = latest && standingAttempt<TResponse>(latest);
  if (now) return now;
  // Its page was closed after its slot was chosen (another tab opened a page by another method): the next try takes the next slot.
  if (latest) throw new PaymentClaimLostError();
  throw new ServiceUnavailableError("Payment session attempt state is unavailable. Please try again.");
}

/** What an attempt that stands answers: its page again, or that it is being set up or paid; null when it can be claimed. */
function standingAttempt<TResponse>(row: AttemptRow): PaymentSessionAttemptClaimResult<TResponse> | null {
  if (row.status === "provider_processing") return providerProcessingResult(row);
  return replayPaymentSessionAttempt<TResponse>(row) ?? (isFreshProcessingAttempt(row) ? processingResultFromAttempt(row) : null);
}

/**
 * Admit the provider side effect while this caller owns the claim. A durable
 * admission survives a lost response or process crash; its exact idempotency
 * key may recover later. A new key never inherits an earlier key's admission.
 */
export async function authorizePaymentSessionDispatch(
  db: Database,
  attempt: ClaimedPaymentSessionAttempt,
  startBefore: Date | null | undefined,
): Promise<void> {
  const deadline = startBefore?.getTime();
  const withinWindow = startBefore === undefined
    ? sql`1 = 1`
    : deadline !== undefined && Number.isFinite(deadline)
      ? sql`unixepoch() < ${Math.floor(deadline / 1_000)}`
      : sql`1 = 0`;
  const admitted = await db.update(paymentSessionAttempts).set({
    providerStartedAt: sql`coalesce(${paymentSessionAttempts.providerStartedAt}, unixepoch())`,
  }).where(and(
    eq(paymentSessionAttempts.id, attempt.id),
    eq(paymentSessionAttempts.attemptKey, attempt.attemptKey),
    eq(paymentSessionAttempts.claimId, attempt.claimId),
    eq(paymentSessionAttempts.status, "processing"),
    gt(paymentSessionAttempts.claimExpiresAt, sql`unixepoch()`),
    or(isNotNull(paymentSessionAttempts.providerStartedAt), withinWindow),
  )).returning({ id: paymentSessionAttempts.id });
  if (admitted.length > 0) return;
  if (startBefore !== undefined && (deadline === undefined || !Number.isFinite(deadline) || deadline <= Date.now())) {
    throw new AppError(409, "payment_rate_expired", "The payment window for this exchange rate has ended. Place a new order to pay.");
  }
  throw new ConflictError("Payment session attempt claim was lost before the provider request started.");
}

/** Whether this exact provider request was already admitted, including an uncertain outcome. */
export async function hasStartedPaymentSession(db: Database, attemptKey: string): Promise<boolean> {
  return Boolean(await db.select({ id: paymentSessionAttempts.id }).from(paymentSessionAttempts)
    .where(and(eq(paymentSessionAttempts.attemptKey, attemptKey), isNotNull(paymentSessionAttempts.providerStartedAt)))
    .get());
}

export async function markPaymentSessionAttemptCreated<TResponse>(
  db: Database,
  attempt: ClaimedPaymentSessionAttempt,
  options: {
    providerSessionId?: string | null;
    providerCorrelationId?: string | null;
    response: TResponse;
  },
): Promise<void> {
  const rows = await sessionTransition(db, "handed_out", and(
    eq(paymentSessionAttempts.id, attempt.id),
    eq(paymentSessionAttempts.claimId, attempt.claimId),
  ), {
    providerSessionId: options.providerSessionId ?? null,
    providerCorrelationId: options.providerCorrelationId ?? attempt.providerCorrelationId ?? null,
    responsePayload: JSON.stringify(options.response),
    lastError: null,
  }).returning({ id: paymentSessionAttempts.id });

  if (rows.length === 0) {
    throw new ConflictError("Payment session attempt claim was lost before the provider response was stored.");
  }
}

export async function markPaymentSessionAttemptFailed(
  db: Database,
  attempt: ClaimedPaymentSessionAttempt,
  error: unknown,
): Promise<void> {
  await sessionTransition(db, "create_failed", and(
    eq(paymentSessionAttempts.id, attempt.id),
    eq(paymentSessionAttempts.claimId, attempt.claimId),
  ), { lastError: serializeAttemptError(error) });
}

export async function listOrderPaymentSessionAttempts(
  db: Database,
  orderId: string,
): Promise<AdminPaymentSessionAttemptView[]> {
  const rows = await db
    .select({
      id: paymentSessionAttempts.id,
      orderId: paymentSessionAttempts.orderId,
      gateway: paymentSessionAttempts.gateway,
      paymentType: paymentSessionAttempts.paymentType,
      amountMinor: paymentSessionAttempts.amountMinor,
      currency: paymentSessionAttempts.currency,
      status: paymentSessionAttempts.status,
      attempts: paymentSessionAttempts.attempts,
      providerSessionId: paymentSessionAttempts.providerSessionId,
      providerCorrelationId: paymentSessionAttempts.providerCorrelationId,
      lastError: paymentSessionAttempts.lastError,
      claimExpiresAt: paymentSessionAttempts.claimExpiresAt,
      createdAt: paymentSessionAttempts.createdAt,
      updatedAt: paymentSessionAttempts.updatedAt,
    })
    .from(paymentSessionAttempts)
    .where(eq(paymentSessionAttempts.orderId, orderId))
    .orderBy(desc(paymentSessionAttempts.createdAt), desc(paymentSessionAttempts.id))
    .all();

  const now = Math.floor(Date.now() / 1000);
  return rows.map(({ amountMinor, ...row }) => {
    const activeProcessing =
      row.status === "processing" &&
      row.claimExpiresAt !== null &&
      row.claimExpiresAt > now;
    const staleProcessing =
      row.status === "processing" &&
      (row.claimExpiresAt === null || row.claimExpiresAt <= now);

    return {
      ...row,
      amount: fromMinor(amountMinor, getDecimalPlaces(row.currency)),
      activeProcessing,
      staleProcessing,
    };
  });
}

async function selectPaymentSessionAttemptByKey(
  db: Database,
  attemptKey: string,
): Promise<AttemptRow | undefined> {
  return await db
    .select()
    .from(paymentSessionAttempts)
    .where(eq(paymentSessionAttempts.attemptKey, attemptKey))
    .get();
}

function replayPaymentSessionAttempt<TResponse>(
  row: AttemptRow,
): PaymentSessionAttemptClaimResult<TResponse> | null {
  if (row.status !== "created") return null;
  if (!row.responsePayload) {
    throw new ServiceUnavailableError("Payment session replay payload is unavailable. Please try again.");
  }

  try {
    return {
      status: "replay",
      response: JSON.parse(row.responsePayload) as TResponse,
    };
  } catch {
    throw new ServiceUnavailableError("Payment session replay payload is unreadable. Please try again.");
  }
}

function isFreshProcessingAttempt(row: AttemptRow): boolean {
  return row.status === "processing" &&
    row.claimExpiresAt !== null &&
    Number(row.claimExpiresAt) > Math.floor(Date.now() / 1000);
}

/** The provider is completing the buyer's payment on this session: no new attempt meanwhile. */
function providerProcessingResult(row: AttemptRow): PaymentSessionAttemptProcessingResult {
  return {
    ...processingResultFromAttempt(row),
    retryAfterSeconds: 60,
    message: "This payment is still being completed by the payment provider. Check back later.",
  };
}

function processingResultFromAttempt(row: AttemptRow): PaymentSessionAttemptProcessingResult {
  return {
    status: "processing",
    retryable: true,
    retryAfterSeconds: PAYMENT_SESSION_PROCESSING_RETRY_AFTER_SECONDS,
    orderId: row.orderId,
    gateway: row.gateway,
    paymentType: row.paymentType as PaymentType,
    message: "Payment session creation is already processing. Please try again shortly.",
  };
}

function createPaymentSessionAttemptId(): string {
  return `psa_${crypto.randomUUID()}`;
}

function createPaymentSessionClaimId(): string {
  return `psac_${crypto.randomUUID()}`;
}

function serializeAttemptError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.slice(0, MAX_ERROR_LENGTH);
}

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableStringify(item)).join(",")}]`;
  }

  const record = value as Record<string, unknown>;
  const entries = Object.keys(record)
    .filter((key) => record[key] !== undefined)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${stableStringify(record[key])}`);
  return `{${entries.join(",")}}`;
}
