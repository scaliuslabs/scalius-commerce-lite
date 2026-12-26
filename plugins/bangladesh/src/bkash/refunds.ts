// Refunds: at most one bKash refund per Scalius refund allocation. bKash's
// refund call has no idempotency key, and its sandbox makes the same refund
// twice within seconds, whatever the documents say. So each refund is recorded
// under the platform's key before it is sent and is never sent again; one
// without a clear answer is looked up in bKash's list of the payment's refunds.
//
// bKash answers a refund above what is left with a plain "System Error", as it
// does a fault of its own. Its list is therefore read first: a refund it could
// not make (too much, too late, too many) is refused here, in words.

import {
  ProviderError,
  type PaymentRefund,
  type PaymentRefundInput,
  type PaymentRefundProbe,
  type PaymentRefundProbeInput,
  type PluginContext,
  type PluginObjectCollection,
} from "@scalius/plugin-sdk";
import { isObject, platformErrorCode } from "../common";
import { takaToMinor } from "../sslcommerz";
import { BKASH_ID, bkashTime, createBkashClient, field, paymentStatus, type BkashAnswer, type BkashClient, type BkashReply } from "./client";
import { sha256Hex } from "./hash";
import { REFUND_DAYS, REFUND_WORDS, REFUNDS_PER_PAYMENT, TAKA_ONLY, UNREADABLE } from "./words";

/** One refund sent to bKash (record id: SHA-256 of the platform's idempotency key). */
export interface RefundRecord extends Record<string, unknown> {
  paymentId: string;
  /** The captured transaction refunded (bKash's trxId). */
  trxId: string;
  amountMinor: number;
  sentAt: number;
  /** The refunds bKash listed for the payment before this one was sent: none of them is this one. */
  before: string[];
  /** "sent": the request left and its outcome may be unknown. "completed": bKash reported it completed. */
  state: "sent" | "completed";
  /** bKash's refundTrxId, once known. Unique, so one bKash refund settles one Scalius refund. */
  refundTrxId: string | null;
}

/** A refund as bKash reports it. */
interface ReportedRefund {
  id: string;
  amountMinor: number | null;
  status: string;
  completedAt: number | null;
}
interface RefundedPayment { amountMinor: number | null; paidAt: number | null; refunds: ReportedRefund[] }

/** Nobody but staff waits, and what bKash answers is kept even when they do not: close to the 30 s of a run. */
const REFUND_RUN_MS = 25_000;
const DAY_MS = 24 * 60 * 60_000;
/** bKash's clock and this one may differ by this much. */
const CLOCK_SLACK_MS = 2 * 60_000;
/** A refund bKash's list does not show after this was not made: far past bKash's 30 s for one. */
const NOT_MADE_AFTER_MS = 10 * 60_000;
const COMPLETED = "Completed";
/** bKash's statuses for a refund that did not happen. */
const REFUND_FAILED = new Set(["Failed", "Declined", "Cancelled"]);

function refunds(ctx: PluginContext) {
  const objects = ctx.objects.bkash_refunds as PluginObjectCollection<{ refund_trx_id: string | null; data: RefundRecord }>;
  return {
    get: async (id: string) => (await objects.get(id))?.data ?? null,
    put: (id: string, data: RefundRecord) => objects.put(id, { refund_trx_id: data.refundTrxId, data }),
    delete: (id: string) => objects.delete(id),
    /** Whether a refund of this store is this bKash refund. */
    claimed: async (refundTrxId: string) => (await objects.query({ where: { refund_trx_id: refundTrxId }, limit: 1 })).records.length > 0,
  };
}

function reportedRefund(answer: BkashAnswer): ReportedRefund {
  const id = field(answer, "refundTrxId");
  return {
    id: BKASH_ID.test(id) ? id : "",
    amountMinor: takaToMinor(field(answer, "refundAmount")),
    status: field(answer, "refundTransactionStatus").slice(0, 100),
    completedAt: bkashTime(field(answer, "completedTime")),
  };
}

/** Refund Status: the payment as bKash took it and every refund of it. */
async function refundedPayment(client: BkashClient, paymentId: string, trxId: string): Promise<RefundedPayment> {
  const reply = await client.post("refund/payment/status", { paymentId, trxId });
  if (!reply.ok) throw reply.rejection.error;
  const { refundTransactions } = reply.answer;
  // Read wrongly, a refund made would look like one that was not.
  if (field(reply.answer, "originalTrxId") !== trxId || !Array.isArray(refundTransactions) || !refundTransactions.every(isObject)) {
    throw new ProviderError("retryable", UNREADABLE, { code: "bkash_unreadable" });
  }
  return {
    amountMinor: takaToMinor(field(reply.answer, "originalTrxAmount")),
    paidAt: bkashTime(field(reply.answer, "originalTrxCompletedTime")),
    refunds: refundTransactions.map(reportedRefund),
  };
}

// ── refund ──────────────────────────────────────────────────────────────────

/** bKash reported the refund completed: the platform records it refunded. */
const completed = (refundId: string): PaymentRefund => ({ refundId, outcome: "accepted", providerStatus: COMPLETED });

export async function refund(input: PaymentRefundInput, ctx: PluginContext): Promise<PaymentRefund> {
  if (input.currency !== "BDT") throw new ProviderError("declined", TAKA_ONLY, { code: "bkash_currency" });
  const id = await sha256Hex(input.idempotencyKey);
  const stored = await refunds(ctx).get(id);
  if (stored?.state === "completed" && stored.refundTrxId) return completed(stored.refundTrxId);

  const client = createBkashClient(ctx, REFUND_RUN_MS);
  if (stored) return settleReplay(ctx, client, id, stored);

  const trxId = input.secondaryRef ?? await capturedTrxId(client, input.providerRef);
  const payment = await refundedPayment(client, input.providerRef, trxId);
  assertRefundable(payment, input.amountMinor);

  const record: RefundRecord = { paymentId: input.providerRef, trxId, amountMinor: input.amountMinor, sentAt: Date.now(), before: payment.refunds.flatMap((entry) => entry.id || []), state: "sent", refundTrxId: null };
  // Recorded before it is sent: whatever happens next, this key never sends a second refund.
  await refunds(ctx).put(id, record);
  const reported = reportedRefund(await sendRefund(ctx, client, id, {
    paymentId: input.providerRef,
    trxId,
    refundAmount: input.wireAmount.decimal,
    sku: input.reference,
    reason: input.reason.trim().slice(0, 255) || "Refund",
  }));

  if (!reported.id || reported.amountMinor !== input.amountMinor) {
    if (reported.id) await refunds(ctx).put(id, { ...record, refundTrxId: reported.id });
    throw new ProviderError("retryable", UNREADABLE, { uncertain: true, code: "bkash_refund_unclear" });
  }
  const done = reported.status === COMPLETED;
  await refunds(ctx).put(id, { ...record, state: done ? "completed" : "sent", refundTrxId: reported.id });
  ctx.log.info("bKash refund sent", { paymentId: input.providerRef, refundTrxId: reported.id, status: reported.status });
  return done ? completed(reported.id) : { refundId: reported.id, outcome: "processing", providerStatus: reported.status || "Processing" };
}

/** Refuses what bKash would: too late, too many, or more than is left of the payment. */
function assertRefundable(payment: RefundedPayment, amountMinor: number): void {
  const refuse = (code: string) => {
    throw new ProviderError("declined", REFUND_WORDS[code]!, { code: `bkash_${code}` });
  };
  if (payment.paidAt !== null && Date.now() - payment.paidAt > REFUND_DAYS * DAY_MS) refuse("2071");
  const made = payment.refunds.filter((entry) => !REFUND_FAILED.has(entry.status));
  if (made.length >= REFUNDS_PER_PAYMENT) refuse("2138");
  const back = made.reduce((sum, entry) => sum + (entry.amountMinor ?? 0), 0);
  if (payment.amountMinor !== null && back + amountMinor > payment.amountMinor) refuse(back >= payment.amountMinor ? "2034" : "2072");
}

/**
 * Sends the refund. When it certainly did not happen (bKash refused it, or
 * the request never left) the record is removed and the error raised; only
 * an uncertain failure keeps it, for refundStatus to settle.
 */
async function sendRefund(ctx: PluginContext, client: BkashClient, id: string, body: Record<string, string>): Promise<BkashAnswer> {
  let reply: BkashReply;
  try {
    reply = await client.post("refund/payment/transaction", body);
    if (reply.ok) return reply.answer;
    throw reply.rejection.error;
  } catch (error) {
    if (error instanceof ProviderError && !error.uncertain) await refunds(ctx).delete(id);
    throw error;
  }
}

/** The same refund asked for again while its outcome is open: bKash is asked, the refund is never sent twice. */
async function settleReplay(ctx: PluginContext, client: BkashClient, id: string, stored: RefundRecord): Promise<PaymentRefund> {
  const probe = await probeRefund(ctx, client, id, stored);
  if (probe.outcome === "accepted" && probe.providerRefundId) return completed(probe.providerRefundId);
  if (probe.outcome === "rejected") throw new ProviderError("declined", NOT_MADE, { code: "bkash_refund_failed" });
  throw new ProviderError("retryable", OPEN, { uncertain: true, code: "bkash_refund_pending" });
}

/** The captured transaction of a payment when the platform has none on record: bKash's status names it. */
async function capturedTrxId(client: BkashClient, paymentId: string): Promise<string> {
  const answer = await paymentStatus(client, paymentId);
  const trxId = answer && field(answer, "transactionStatus") === COMPLETED ? field(answer, "trxId") : "";
  if (!BKASH_ID.test(trxId)) throw new ProviderError("declined", REFUND_WORDS["2127"]!, { code: "bkash_2127" });
  return trxId;
}

// ── refundStatus ────────────────────────────────────────────────────────────

const NOT_MADE = {
  en: "bKash did not make this refund. Nothing was sent back, so it can be tried again.",
  bn: "বিকাশ এই রিফান্ডটি করেনি। কোনো টাকা ফেরত যায়নি, তাই আবার চেষ্টা করা যাবে।",
};
const OPEN = {
  en: "This refund was sent to bKash, and bKash has not said yet whether it was made. It is checked again by itself.",
  bn: "এই রিফান্ড বিকাশে পাঠানো হয়েছে, কিন্তু হয়েছে কি না বিকাশ এখনো জানায়নি। এটি নিজে থেকেই আবার যাচাই করা হবে।",
};
const OTHER_AMOUNT = {
  en: "bKash reports this refund for another amount. Check it in the bKash merchant portal.",
  bn: "বিকাশ এই রিফান্ড অন্য পরিমাণে দেখাচ্ছে। বিকাশ মার্চেন্ট পোর্টালে দেখুন।",
};
const NOT_LISTED = {
  en: "bKash took this refund but does not list it. Check it in the bKash merchant portal.",
  bn: "বিকাশ এই রিফান্ডটি নিয়েছিল, কিন্তু তালিকায় দেখাচ্ছে না। বিকাশ মার্চেন্ট পোর্টালে দেখুন।",
};
const DOUBT = {
  en: "bKash lists a refund of this payment that may be this one. Compare it with the order in the bKash merchant portal before you refund again.",
  bn: "বিকাশ এই পেমেন্টের একটি রিফান্ড দেখাচ্ছে, যা এটিই হতে পারে। আবার রিফান্ড করার আগে বিকাশ মার্চেন্ট পোর্টালে অর্ডারের সাথে মিলিয়ে দেখুন।",
};
const NO_RECORD = {
  en: "This app has no record of sending this refund to bKash.",
  bn: "এই রিফান্ড বিকাশে পাঠানোর কোনো তথ্য এই অ্যাপে নেই।",
};

export async function refundStatus(input: PaymentRefundProbeInput, ctx: PluginContext): Promise<PaymentRefundProbe> {
  const id = await sha256Hex(input.idempotencyKey);
  const record = await refunds(ctx).get(id);
  if (!record) return { outcome: "unknown", manualReview: true, error: NO_RECORD };
  if (record.state === "completed" && record.refundTrxId) {
    return { outcome: "accepted", providerRefundId: record.refundTrxId, providerStatus: COMPLETED };
  }
  try {
    return await probeRefund(ctx, createBkashClient(ctx, REFUND_RUN_MS), id, record);
  } catch (error) {
    // bKash could not be asked, or the keys need fixing: ask again later.
    if (error instanceof ProviderError) return { outcome: "unknown", error: error.text };
    throw error;
  }
}

/**
 * Looks a sent refund up in bKash's list: by the refundTrxId bKash gave, when
 * one was received, else a refund of this amount made since. Every other row
 * must be ruled out (it failed, was there before, is another refund's of this
 * store, or has another amount): beside one that cannot be, a person looks,
 * and "not made" is never said.
 */
async function probeRefund(ctx: PluginContext, client: BkashClient, id: string, record: RefundRecord): Promise<PaymentRefundProbe> {
  const { refunds: listed } = await refundedPayment(client, record.paymentId, record.trxId);
  let doubt = false;
  for (const entry of listed.sort((one, other) => (one.completedAt ?? 0) - (other.completedAt ?? 0))) {
    if (record.refundTrxId ? entry.id !== record.refundTrxId : REFUND_FAILED.has(entry.status) || record.before.includes(entry.id)) continue;
    const facts = { providerRefundId: entry.id, providerStatus: entry.status || "Processing" };
    if (record.refundTrxId) {
      if (entry.amountMinor !== record.amountMinor) return { outcome: "unknown", ...facts, manualReview: true, error: OTHER_AMOUNT };
      if (REFUND_FAILED.has(entry.status)) return { outcome: "rejected", ...facts, error: NOT_MADE };
    } else if (entry.amountMinor !== null && entry.amountMinor !== record.amountMinor) {
      continue;
    } else if (!entry.id || entry.amountMinor === null || (entry.completedAt ?? record.sentAt) < record.sentAt - CLOCK_SLACK_MS) {
      doubt ||= !(entry.id && await refunds(ctx).claimed(entry.id));
      continue;
    }
    const done = entry.status === COMPLETED;
    try {
      // The unique refundTrxId refuses a refund another one here already claimed.
      await refunds(ctx).put(id, { ...record, state: done ? "completed" : "sent", refundTrxId: entry.id });
    } catch (error) {
      if (platformErrorCode(error) !== "object_unique_violation") throw error;
      continue;
    }
    return { outcome: done ? "accepted" : "processing", ...facts };
  }
  if (doubt) return { outcome: "unknown", manualReview: true, error: DOUBT };
  if (Date.now() - record.sentAt <= NOT_MADE_AFTER_MS) return { outcome: "unknown", error: OPEN };
  // bKash named this refund itself, and does not list it: a person must look.
  if (record.refundTrxId) return { outcome: "unknown", providerRefundId: record.refundTrxId, manualReview: true, error: NOT_LISTED };
  return { outcome: "rejected", providerStatus: "Not made", error: NOT_MADE };
}
