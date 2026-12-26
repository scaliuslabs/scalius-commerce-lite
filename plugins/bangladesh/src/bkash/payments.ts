// Payments: one bKash payment per Scalius attempt (createSession), finished on
// the buyer's return (verifyReturn) and asked about later (queryPayment).
//
// bKash takes no money until this app calls Execute, and a payment can be
// executed once. An Execute before the buyer entered the PIN is refused and
// ends the payment (the buyer's page stops working), though bKash goes on
// reporting it Initiated. So bKash is always asked first, and Execute is sent
// only for a payment the buyer finished (`verificationStatus` Complete) that
// nobody executed (no `paymentExecuteTime`). A forged return can therefore
// neither end a payment nor take one the buyer did not agree to: its
// parameters only name the payment to ask about.
//
// A payment that was cancelled or failed also stays Initiated at bKash: only
// Completed is final. The return's words then release the platform's attempt,
// and the buyer's next try is a new attempt and a new bKash payment.

import {
  ProviderError,
  type PaymentEvent,
  type PaymentQuery,
  type PaymentQueryInput,
  type PaymentSession,
  type PaymentSessionInput,
  type PaymentVerification,
  type PluginContext,
  type PluginObjectCollection,
  type ProviderHttpRequest,
} from "@scalius/plugin-sdk";
import { takaToMinor } from "../sslcommerz";
import {
  BKASH_ID, BUYER_RUN_MS, bkashTime, createBkashClient, field, paymentStatus,
  type BkashAnswer, type BkashClient, type BkashRejection,
} from "./client";
import { sha256Hex } from "./hash";
import { EXECUTING, TAKA_ONLY, UNREADABLE } from "./words";

type UnpaidKind = "cancelled" | "failed";

/** One bKash payment this app created (record id: bKash's paymentId): what returns and queries are checked against. */
export interface PaymentRecord extends Record<string, unknown> {
  /** SHA-256 of the platform's attempt key: a retried createSession finds its payment by it. */
  attemptHash: string;
  orderId: string;
  /** Sent to bKash as merchantInvoiceNumber, which bKash echoes on every answer. */
  correlationId: string;
  paymentType: PaymentSessionInput["paymentType"];
  amountMinor: number;
  currency: string;
  redirectUrl: string;
  /** When this app last sent an Execute, and whether bKash refused it for certain. */
  executeSentAt?: number;
  executeRefused?: boolean;
}

/** A payment this app created, with what an operation needs to settle it. */
interface KnownPayment {
  ctx: PluginContext;
  client: BkashClient;
  paymentId: string;
  record: PaymentRecord;
}

/** The `eventType` of every bKash fact. `eventId` is the capture's trxId, or `<paymentId>:<kind>`. */
const EVENT_TYPE = "bkash.payment";
/** bKash's time limit for an Execute, and some: one still Initiated after it did not take the money. */
const EXECUTE_OVER_MS = 35_000;
/** Kept of a return's time for asking bKash after an Execute without an answer. */
const ASK_AGAIN_MS = 2_500;

const isCompleted = (answer: BkashAnswer) => field(answer, "transactionStatus") === "Completed";

function payments(ctx: PluginContext) {
  const objects = ctx.objects.bkash_payments as PluginObjectCollection<{ attempt_hash: string; data: PaymentRecord }>;
  return {
    get: async (id: string) => (await objects.get(id))?.data ?? null,
    put: (id: string, data: PaymentRecord) => objects.put(id, { attempt_hash: data.attemptHash, data }),
    ofAttempt: async (attemptHash: string) => (await objects.query({ where: { attempt_hash: attemptHash }, limit: 1 })).records[0],
  };
}

/** bKash pre-fills the wallet number from a payerReference that is one: the buyer's mobile number as 01XXXXXXXXX, else null. */
function walletOf(phone: string | undefined): string | null {
  const digits = (phone ?? "").replace(/\D/g, "");
  const local = digits.startsWith("880") ? digits.slice(2) : digits;
  return /^01[3-9]\d{8}$/.test(local) ? local : null;
}

// ── createSession ───────────────────────────────────────────────────────────

export async function createSession(input: PaymentSessionInput, ctx: PluginContext): Promise<PaymentSession> {
  if (input.currency !== "BDT") throw new ProviderError("declined", TAKA_ONLY, { code: "bkash_currency" });
  const attemptHash = await sha256Hex(input.attemptKey);
  const existing = await payments(ctx).ofAttempt(attemptHash);
  // A retry of the same attempt gets the same bKash payment, never a second one.
  if (existing) return { providerRef: existing.id, redirectUrl: existing.data.data.redirectUrl };

  const client = createBkashClient(ctx, Math.min(input.requestTimeoutMs, BUYER_RUN_MS));
  const reply = await client.post("payment/create", {
    payerReference: walletOf(input.buyer.phone) ?? input.correlationId,
    // bKash sends the buyer back here with paymentID, status and signature appended, whatever the outcome.
    callbackURL: input.urls.success,
    amount: input.wireAmount.decimal,
    currency: input.currency,
    intent: "sale",
    merchantInvoiceNumber: input.correlationId,
  });
  if (!reply.ok) throw reply.rejection.error;

  const paymentId = field(reply.answer, "paymentId");
  const redirectUrl = field(reply.answer, "bkashURL");
  if (!BKASH_ID.test(paymentId) || !redirectUrl.startsWith("https://") || redirectUrl.length > 2048 || !URL.canParse(redirectUrl)) {
    throw new ProviderError("retryable", UNREADABLE, { uncertain: true, code: "bkash_unreadable" });
  }
  await payments(ctx).put(paymentId, {
    attemptHash,
    orderId: input.orderId,
    correlationId: input.correlationId,
    paymentType: input.paymentType,
    amountMinor: input.amountMinor,
    currency: input.currency,
    redirectUrl,
  });
  ctx.log.info("bKash payment created", { paymentId, orderId: input.orderId });
  return { providerRef: paymentId, redirectUrl };
}

// ── verifyReturn ────────────────────────────────────────────────────────────

export async function verifyReturn(request: ProviderHttpRequest, ctx: PluginContext): Promise<PaymentVerification> {
  const { paymentID: paymentId = "", status = "" } = request.query;
  if (!BKASH_ID.test(paymentId) || !["success", "failure", "cancel"].includes(status)) {
    return { status: "invalid", reason: "The return does not name a bKash payment and its outcome." };
  }
  const record = await payments(ctx).get(paymentId);
  if (!record) return { status: "invalid", reason: "The return names a bKash payment this store did not create." };

  const payment: KnownPayment = { ctx, client: createBkashClient(ctx, BUYER_RUN_MS), paymentId, record };
  try {
    const answer = await askedAbout(payment);
    if (!answer) return { status: "invalid", reason: "bKash has no such payment." };
    if (isCompleted(answer)) return { status: "event", event: confirmedEvent(payment, answer) };
    const finishedByBuyer = field(answer, "verificationStatus") === "Complete";
    if (status === "success" && finishedByBuyer) return await execute(payment, answer);
    return released(payment, status === "cancel" ? "cancelled" : "failed", answer);
  } catch (error) {
    if (!(error instanceof ProviderError) || error.category === "misconfigured") throw error;
    // bKash could not be asked (retry), or its answer is not this payment's (invalid): never a guess.
    return { status: error.category === "retryable" ? "retry" : "invalid", reason: error.message };
  }
}

/**
 * An Execute of this payment, this app's or one bKash shows, may still be
 * taking the money: "Initiated" says nothing yet, and a second page opened now
 * could be paid beside it.
 */
function executing({ record }: KnownPayment, answer: BkashAnswer): boolean {
  if (record.executeRefused) return false;
  const executedAt = field(answer, "paymentExecuteTime");
  const shownAt = executedAt ? bkashTime(executedAt) ?? Date.now() : 0;
  return Date.now() - Math.max(shownAt, record.executeSentAt ?? 0) < EXECUTE_OVER_MS;
}

/** The buyer finished the payment on bKash's page: takes the money, once. */
async function execute(payment: KnownPayment, asked: BkashAnswer): Promise<PaymentVerification> {
  if (executing(payment, asked)) return { status: "retry", reason: "bKash is still completing this payment." };
  // bKash executes a payment once: refused, or over without taking the money, it is no use any more.
  if (payment.record.executeRefused || field(asked, "paymentExecuteTime")) return released(payment, "failed", asked);

  const { ctx, client, paymentId } = payment;
  const note = async (change: Partial<PaymentRecord>) => {
    payment.record = { ...payment.record, ...change };
    await payments(ctx).put(paymentId, payment.record);
  };
  // Noted before it is sent: whoever asks meanwhile must not call the payment unpaid.
  await note({ executeSentAt: Date.now() });
  let refusal: BkashRejection | null = null;
  try {
    const reply = await client.post("payment/execute", { paymentId }, ASK_AGAIN_MS);
    if (reply.ok && isCompleted(reply.answer)) return { status: "event", event: confirmedEvent(payment, reply.answer) };
    if (!reply.ok && !reply.rejection.error.uncertain) refusal = reply.rejection;
  } catch (error) {
    // Without an answer the money may be taken: bKash is asked. Anything else certainly did nothing.
    if (!(error instanceof ProviderError)) throw error;
    if (!error.uncertain) {
      if (error.code !== "bkash_mismatch") await note({ executeSentAt: 0 });
      throw error;
    }
  }

  const after = await askedAbout(payment);
  if (after && isCompleted(after)) return { status: "event", event: confirmedEvent(payment, after) };
  if (after && refusal) {
    await note({ executeRefused: true });
    ctx.log.warn(refusal.error.message, { paymentId, orderId: payment.record.orderId, code: refusal.code });
    return released(payment, "failed", after);
  }
  return { status: "retry", reason: "bKash has not completed this payment yet." };
}

/** Nothing was paid: the platform releases the attempt. bKash's payment stays as it is, and a success that follows still lands. */
function released({ client, paymentId, record }: KnownPayment, kind: UnpaidKind, answer: BkashAnswer): PaymentVerification {
  return {
    status: "event",
    event: {
      kind,
      eventType: EVENT_TYPE,
      eventId: `${paymentId}:${kind}`,
      orderId: record.orderId,
      providerRef: paymentId,
      correlationId: record.correlationId,
      details: { environment: client.environment, transactionStatus: field(answer, "transactionStatus").slice(0, 100) || null },
    },
  };
}

// ── queryPayment ────────────────────────────────────────────────────────────

export async function queryPayment(input: PaymentQueryInput, ctx: PluginContext): Promise<PaymentQuery> {
  const record = await payments(ctx).get(input.providerRef);
  if (!record || record.orderId !== input.orderId) {
    throw new ProviderError("declined", "This bKash payment was not created for this order.", { code: "bkash_unknown_payment" });
  }
  const payment: KnownPayment = {
    ctx, client: createBkashClient(ctx, Math.min(input.requestTimeoutMs, BUYER_RUN_MS)), paymentId: input.providerRef, record,
  };
  const answer = await askedAbout(payment);
  // bKash's own word that it holds no such payment (one from before V2, too): nothing was paid on it.
  if (!answer) return { providerStatus: "Unknown to bKash" };
  const providerStatus = (field(answer, "transactionStatus") || "Unknown").slice(0, 100);
  if (isCompleted(answer)) return { providerStatus, event: confirmedEvent(payment, answer) };
  if (executing(payment, answer)) throw new ProviderError("retryable", EXECUTING, { code: "bkash_executing" });
  return { providerStatus };
}

// ── Checking bKash's answers ────────────────────────────────────────────────

/** Query Payment, checked to be about this payment; null when bKash has no such payment. */
async function askedAbout(payment: KnownPayment): Promise<BkashAnswer | null> {
  const answer = await paymentStatus(payment.client, payment.paymentId);
  if (answer) assertThisPayment(payment, answer);
  return answer;
}

/** bKash's answer must name this payment and its invoice (Execute and Query name the invoice differently). */
function assertThisPayment(payment: KnownPayment, answer: BkashAnswer): void {
  const invoice = field(answer, "merchantInvoiceNumber") || field(answer, "merchantInvoice");
  if (field(answer, "paymentId") !== payment.paymentId || invoice !== payment.record.correlationId) {
    mismatch(payment, "bKash answered for another payment than the one it was asked about.");
  }
}

/** Logged, as it should never happen, and nothing is applied. */
function mismatch({ ctx, paymentId }: KnownPayment, reason: string): never {
  ctx.log.error(reason, { paymentId });
  throw new ProviderError("declined", reason, { code: "bkash_mismatch" });
}

/** A completed answer as the confirmed event, once it is what this app asked bKash to charge. The same capture gives the same event however it was reached. */
function confirmedEvent(payment: KnownPayment, answer: BkashAnswer): PaymentEvent {
  const { client, paymentId, record } = payment;
  assertThisPayment(payment, answer);
  const trxId = field(answer, "trxId");
  if (!BKASH_ID.test(trxId)) mismatch(payment, "bKash reported the payment completed without a transaction id.");
  if (field(answer, "currency") !== record.currency) mismatch(payment, "bKash reports another currency than this payment's.");
  // A bKash coupon does not lower `amount`: bKash adds what the coupon paid.
  if (takaToMinor(field(answer, "amount")) !== record.amountMinor) mismatch(payment, "bKash reports another amount than this payment's.");
  return {
    kind: "confirmed",
    eventType: EVENT_TYPE,
    eventId: trxId,
    orderId: record.orderId,
    providerRef: paymentId,
    secondaryRef: trxId,
    amountMinor: record.amountMinor,
    currency: record.currency,
    paymentType: record.paymentType,
    details: { environment: client.environment },
  };
}
