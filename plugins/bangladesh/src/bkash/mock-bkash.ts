// Test support (not part of the plugin bundle): bKash's Tokenized Checkout V2
// as its sandbox behaved on 26 December 2026, not as its documents describe it:
//
// - an Execute before the buyer entered the PIN is refused (2056), leaves
//   `paymentExecuteTime` behind and ends the buyer's page, while the payment
//   stays Initiated;
// - a cancelled payment stays Initiated too, and never can be paid;
// - an unknown payment and a refund above what is left are a 9999 System Error;
// - the same refund is made twice within seconds; the eleventh is refused (2138);
// - Refund Status takes the payment's trxId and lists the newest refund first,
//   its times without a zone;
// - wrong keys are a 9999 too, told apart only by its words, in broken JSON.
//
// Not seen there, and so assumed from the documents: what a third sign-in in
// an hour answers, a refresh with working keys, and a refund after 60 days.

type Json = Record<string, unknown>;
export interface MockAnswer { status: number; body: string }
/**
 * A scripted answer instead of bKash's own: a JSON body, a whole answer, an
 * error thrown by the network, "lost" (bKash does it, its answer never
 * arrives) or "unsent" (it never reaches bKash).
 */
export type Scripted = Json | MockAnswer | Error | "lost" | "unsent";

export const LIVE_BASE = "https://tokenized.pay.bka.sh/v2/tokenized-checkout/";
export const SANDBOX_BASE = "https://tokenized.sandbox.bka.sh/v2/tokenized-checkout/";
/** The buyer's wallet, which bKash repeats in its answers. */
export const BUYER_WALLET = "01770618575";
export const KEYS = { app_key: "app-key-4f1c", app_secret: "app-secret-7Qk2xP9rLm3v", username: "sandboxUser02", password: "pw-Zx8c!vB4n" };

const HOUR = 60 * 60_000;

export interface MockPayment {
  amount: string;
  invoice: string;
  payerReference: string;
  /** The buyer entered the right PIN (`verificationStatus` Complete). */
  finished: boolean;
  /** The buyer's page works no more: cancelled, or executed too early. */
  ended: boolean;
  createdAt: number;
  executedAt: number | null;
  trxId: string | null;
  refunds: Array<{ id: string; amount: string; at: number; status: string }>;
}

export const networkError = (code: string) => Object.assign(new Error(`[${code}] The request failed.`), { code });
export const refusal = (externalCode: string, errorMessageEn: string, internalCode = "internal"): Json =>
  ({ internalCode, externalCode, errorMessageEn, errorMessageBn: null });
const systemError = (internalCode: string) => refusal("9999", "System Error.", internalCode);

/** "2026-12-26T06:27:12:237", in Bangladesh's time. */
const dhaka = (at: number) => new Date(at + 6 * HOUR).toISOString().slice(0, 23).replace(".", ":");
const zoned = (at: number) => `${dhaka(at)} GMT+0600`;
const paisa = (amount: string) => Math.round(Number(amount) * 100);
const taka = (amount: unknown) => Number(amount).toFixed(2);

export class MockBkash {
  readonly calls: Array<{ live: boolean; path: string; headers: Record<string, string>; body: Json; timeoutMs: number }> = [];
  readonly payments = new Map<string, MockPayment>();
  /** When the store signed in, answered or not. */
  signIns: number[] = [];
  private readonly tokens = new Map<string, number>();
  private readonly refreshTokens = new Set<string>();
  private readonly scripts = new Map<string, Scripted[]>();
  private sequence = 0;
  private blockedUntil = 0;

  /** The next calls to `path` answer this instead. */
  script(path: string, ...answers: Scripted[]): void {
    this.scripts.set(path, [...(this.scripts.get(path) ?? []), ...answers]);
  }
  /** The buyer enters the wallet, the code and the PIN on bKash's page. */
  finish(paymentId: string): void {
    const payment = this.payments.get(paymentId)!;
    if (payment.ended || payment.trxId) throw new Error("Invalid page access request");
    payment.finished = true;
  }
  cancel(paymentId: string): void {
    this.payments.get(paymentId)!.ended = true;
  }
  /** bKash takes none of its tokens any more. */
  endTokens(): void {
    this.tokens.clear();
  }
  refuseRefreshTokens(): void {
    this.refreshTokens.clear();
  }
  paths(): string[] {
    return this.calls.map((call) => call.path);
  }
  count(path: string): number {
    return this.paths().filter((each) => each === path).length;
  }

  readonly fetch = async (url: string, init: unknown): Promise<MockAnswer> => {
    const live = url.startsWith(LIVE_BASE);
    if (!live && !url.startsWith(SANDBOX_BASE)) throw new Error(`Not bKash: ${url}`);
    const request = init as { method: string; headers: Record<string, string>; body: string; timeoutMs?: number };
    if (request.method !== "POST") throw new Error("bKash takes only POST");
    const path = url.slice((live ? LIVE_BASE : SANDBOX_BASE).length);
    const headers = Object.fromEntries(Object.entries(request.headers).map(([name, value]) => [name.toLowerCase(), value]));
    const body = JSON.parse(request.body) as Json;
    this.calls.push({ live, path, headers, body, timeoutMs: request.timeoutMs ?? 0 });
    // Two runs that ask at once really overlap.
    await new Promise((resolve) => setTimeout(resolve, 1));
    const scripted = this.scripts.get(path)?.shift();
    if (scripted instanceof Error) throw scripted;
    if (scripted === "unsent") throw networkError("http_timeout");
    if (scripted === "lost") {
      this.answer(path, headers, body);
      throw networkError("http_timeout");
    }
    if (scripted) return "body" in scripted && "status" in scripted ? scripted as MockAnswer : { status: 200, body: JSON.stringify(scripted) };
    return this.answer(path, headers, body);
  };

  private answer(path: string, headers: Record<string, string>, body: Json): MockAnswer {
    const json = (value: Json, status = 200) => ({ status, body: JSON.stringify(value) });
    // A line break inside a sign-in's words comes bare, which is not JSON.
    if (path.startsWith("auth/")) return { status: 200, body: JSON.stringify(this.signIn(path, headers, body)).replaceAll("\\n", "\n") };
    if ((this.tokens.get(headers.authorization ?? "") ?? 0) <= Date.now() || headers["x-app-key"] !== KEYS.app_key) return json({ message: "Unauthorized" }, 401);
    return json(this.act(path, body));
  }

  private signIn(path: string, headers: Record<string, string>, body: Json): Json {
    const now = Date.now();
    this.signIns = [...this.signIns.filter((at) => at > now - HOUR), now];
    if (this.signIns.length > 2) this.blockedUntil = now + HOUR;
    if (this.blockedUntil > now) return { statusCode: "9999", statusMessage: "System error" };
    if (headers.username !== KEYS.username || headers.password !== KEYS.password || body.app_key !== KEYS.app_key || body.app_secret !== KEYS.app_secret) {
      return { statusCode: "9999", statusMessage: "Invalid or unrecognized access credentials. Please make sure that you are using the correct access credentials issued by the Admin.\n" };
    }
    if (path === "auth/refresh-token" && !this.refreshTokens.delete(String(body.refresh_token))) return { statusCode: "9999", statusMessage: "System error" };
    this.sequence += 1;
    const [idToken, refreshToken] = [`id-token-${this.sequence}`, `refresh-token-${this.sequence}`];
    this.tokens.set(idToken, now + HOUR);
    this.refreshTokens.add(refreshToken);
    return { statusCode: "0000", statusMessage: "Successful", token_type: "Bearer", id_token: idToken, refresh_token: refreshToken, expires_in: 3600 };
  }

  private act(path: string, body: Json): Json {
    const now = Date.now();
    if (path === "payment/create") {
      const id = `TR0011M${(this.sequence += 1)}`;
      const callback = String(body.callbackURL);
      const back = (status: string) => `${callback}${callback.includes("?") ? "&" : "?"}paymentID=${id}&status=${status}&signature=D2nRu7nlJU`;
      this.payments.set(id, {
        amount: String(body.amount), invoice: String(body.merchantInvoiceNumber), payerReference: String(body.payerReference),
        finished: false, ended: false, createdAt: now, executedAt: null, trxId: null, refunds: [],
      });
      return {
        paymentId: id, bkashURL: `https://sandbox.payment.bkash.com/?paymentId=${id}&hash=h&mode=0011&apiVersion=v2/`, callbackURL: callback,
        successCallbackURL: back("success"), failureCallbackURL: back("failure"), cancelledCallbackURL: back("cancel"),
        amount: body.amount, intent: "sale", currency: "BDT", paymentCreateTime: zoned(now), transactionStatus: "Initiated",
        merchantInvoiceNumber: body.merchantInvoiceNumber, signature: "D2nRu7nlJU",
      };
    }
    const id = String(body.paymentId);
    const payment = this.payments.get(id);
    if (!payment) return systemError("INVALID_PAYMENT_ID_FOUND");
    switch (path) {
      case "payment/execute": {
        if (payment.trxId) return refusal("2062", "The payment has already been completed", "payment_already_completed");
        const first = payment.executedAt === null;
        payment.executedAt = now;
        if (!payment.finished || !first) {
          payment.ended = true;
          return refusal("2056", "Invalid Payment State", "invalid_payment_state");
        }
        payment.trxId = `DLQ${(this.sequence += 1)}O`;
        return {
          paymentId: id, trxId: payment.trxId, transactionStatus: "Completed", amount: payment.amount, currency: "BDT", intent: "sale",
          paymentExecuteTime: zoned(now), merchantInvoiceNumber: payment.invoice, payerType: "Customer", payerReference: payment.payerReference,
          payerAccount: BUYER_WALLET, maxRefundableAmount: payment.amount,
        };
      }
      case "query/payment":
        return this.record(id, payment);
      case "refund/payment/transaction": {
        const amount = String(body.refundAmount);
        if (body.trxId !== payment.trxId) return refusal("2070", "Invalid TrxID", "trx_id_payment_id_mismatch");
        if (!/^\d+(\.\d{1,2})?$/.test(amount)) return refusal("2006", "Invalid amount.", "invalid_amount");
        if (now - payment.executedAt! > 60 * 24 * HOUR) return refusal("2071", "Refund after 60 days not allowed");
        if (paisa(amount) > paisa(payment.amount)) return refusal("2072", "Refund amount not valid", "refund_amount_exceed_payment_amount");
        const back = payment.refunds.reduce((sum, entry) => sum + paisa(entry.amount), 0);
        if (back >= paisa(payment.amount)) return refusal("2034", "The transaction cannot be reversed because the original transaction has been reversed.", "ETP40303");
        if (payment.refunds.length >= 10) return refusal("2138", "The maximum limit for refunds has been exceeded", "EBCS50809");
        if (back + paisa(amount) > paisa(payment.amount)) return systemError("GENERIC_EXCEPTION");
        const refund = { id: `DLQ${(this.sequence += 1)}Q`, amount: taka(amount), at: now, status: "Completed" };
        payment.refunds.unshift(refund);
        return {
          originalTrxId: payment.trxId, refundTrxId: refund.id, refundTransactionStatus: refund.status, originalTrxAmount: payment.amount,
          refundAmount: refund.amount, currency: "BDT", completedTime: zoned(now), sku: body.sku, reason: body.reason,
        };
      }
      case "refund/payment/status":
        if (!payment.trxId) return refusal("2127", "Transaction not yet completed.", "TRANSACTION_NOT_YET_COMPLETED");
        if (body.trxId !== payment.trxId) return refusal("3045", "Invalid TrxID", "ERROR_REFUND_TRANSACTION_ID_MISMATCH");
        return {
          originalTrxId: payment.trxId, originalTrxAmount: payment.amount, originalTrxCompletedTime: zoned(payment.executedAt!),
          refundTransactions: payment.refunds.map((refund) => ({
            refundTrxId: refund.id, refundTransactionStatus: refund.status, refundAmount: refund.amount, completedTime: `${dhaka(refund.at).slice(0, 19)}:000`,
          })),
        };
      default:
        throw new Error(`Not a path of bKash: ${path}`);
    }
  }

  private record(id: string, payment: MockPayment): Json {
    return {
      paymentId: id, verificationStatus: payment.finished ? "Complete" : "Incomplete", payerReference: payment.payerReference,
      ...(payment.finished ? { payerAccount: BUYER_WALLET, payerType: "Customer" } : {}),
      ...(payment.trxId ? { trxId: payment.trxId } : {}),
      paymentCreateTime: zoned(payment.createdAt),
      ...(payment.executedAt === null ? {} : { paymentExecuteTime: zoned(payment.executedAt) }),
      amount: payment.amount, currency: "BDT", intent: "sale", merchantInvoice: payment.invoice,
      transactionStatus: payment.trxId ? "Completed" : "Initiated",
      ...(payment.trxId ? { serviceFee: "0.00", creditedAmount: payment.amount } : {}),
      maxRefundableAmount: payment.amount,
    };
  }
}
