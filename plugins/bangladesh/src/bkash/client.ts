// bKash Tokenized Checkout V2 (developer.bka.sh) over `ctx.http`: the saved
// keys, one JSON POST per call with the shared token (token.ts), and every way
// a call can fail as the port's `ProviderError`. Nothing here knows about
// orders or refunds; payments.ts and refunds.ts decide what an answer means.
//
// Where the documents contradict each other, this follows what the sandbox
// does (seen on 26 December 2026): the page is `bkashURL`, the buyer's return
// says `paymentID`, refund status takes the payment's own trxId. The token
// goes without "Bearer", as in every sample request of the documents. The live
// host is the sandbox's with `pay` for `sandbox`; it serves the V2 paths.
//
// A refusal is a JSON answer with `externalCode` (a sign-in's: `statusCode`).
// Code 9999 is no refusal: bKash says it for a fault of its own, for a payment
// it does not know and for a refund above what is left. So only the codes named
// below end a call that moves money; after any other, what happened is asked. A lost answer throws, `uncertain` when the call may have done something.

import { ProviderError, type PluginContext, type PluginHttpResponse } from "@scalius/plugin-sdk";
import { optionalText, parseJsonObject, platformErrorCode } from "../common";
import { keysRefused, usableToken, type GrantedToken, type RefreshRefused } from "./token";
import {
  KEYS_MISSING, NO_ANSWER, PAYMENT_WORDS, REFUND_WORDS, UNAVAILABLE, UNREACHABLE, UNREADABLE, refusalWords,
} from "./words";

export const BKASH_HOSTS = { sandbox: "tokenized.sandbox.bka.sh", live: "tokenized.pay.bka.sh" } as const;
export type BkashEnvironment = keyof typeof BKASH_HOSTS;

type BkashCall = "payment/create" | "payment/execute" | "query/payment" | "refund/payment/transaction" | "refund/payment/status";

const codes = (list: string): ReadonlySet<string> => new Set(list.split(" "));
/**
 * The codes that say for certain that no money moved: a wrong request, a
 * wallet or an account that may not. Any other code of a call that moves money
 * (a "Process failed", an "Exception occurred", "already completed", one the
 * documents do not name) leaves the outcome open, and bKash is asked.
 */
const NOT_EXECUTED = codes("2001 2002 2006 2007 2009 2010 2011 2014 2015 2016 2017 2018 2019 2023 2025 2037 2038 2039 2040 2041 2043 2044 2045 2046 2057 2058 2060 2061 2064 2065 2067 2069 2079");
const NOT_REFUNDED = codes("2001 2002 2006 2007 2023 2025 2026 2028 2029 2033 2035 2037 2038 2039 2040 2041 2042 2044 2046 2061 2064 2065 2067 2070 2071 2072 2073 2074 2075 2076 2077 2078 2079 2080 2081 2082 2127 2138 3045");

/** The calls: whether a lost answer may have done something, and for those that move money, the refusals that are certain. */
const CALLS: Record<BkashCall, { changes: boolean; words: typeof PAYMENT_WORDS; certain?: ReadonlySet<string> }> = {
  "payment/create": { changes: true, words: PAYMENT_WORDS },
  "payment/execute": { changes: true, words: PAYMENT_WORDS, certain: NOT_EXECUTED },
  "query/payment": { changes: false, words: PAYMENT_WORDS },
  "refund/payment/transaction": { changes: true, words: REFUND_WORDS, certain: NOT_REFUNDED },
  "refund/payment/status": { changes: false, words: REFUND_WORDS },
};

/** bKash's payment and transaction ids: short alphanumerics. Anything else is not one. */
export const BKASH_ID = /^[A-Za-z0-9_-]{1,128}$/;

const SUCCESS_CODE = "0000";
/** bKash is under maintenance, or names no reason: the call may or may not have done something. */
const TRANSIENT_CODES = codes("503 9999 2003 2020 2024");
/** The keys are wrong: an invalid app key, an invalid app token. */
const KEY_CODES = new Set(["2001", "2079"]);
/** A payment bKash has no record of; the documents say 2002, the sandbox 9999 with this `internalCode`. */
const UNKNOWN_PAYMENT = { external: "2002", internal: "INVALID_PAYMENT_ID_FOUND" };
/** bKash's own descriptions are shown only without digits, so never with a wallet number or a token. */
const SAFE_MESSAGE = /^[A-Za-z][A-Za-z ,.'()/-]{0,119}$/;
/** A call is not started with less time than this left. */
const MIN_CALL_MS = 500;
/** The platform's ceiling for one outside request, and bKash's own time limit. */
const MAX_CALL_MS = 30_000;

/**
 * The time of a run a buyer waits for: under the 10 s a run may take at small
 * capacity, where a bKash that hangs would otherwise have the whole pack
 * stopped, and under the 12 s the platform waits for a buyer's return.
 */
export const BUYER_RUN_MS = 9_500;

export type BkashAnswer = Readonly<Record<string, unknown>>;

/** bKash answered, and did not do it. */
export interface BkashRejection {
  code: string;
  error: ProviderError;
  unknownPayment: boolean;
}
export type BkashReply = { ok: true; answer: BkashAnswer } | { ok: false; rejection: BkashRejection };

export interface BkashClient {
  readonly environment: BkashEnvironment;
  /** One call. `leaveMs` of the run's time is kept for the calls after it. Throws `ProviderError` when bKash's answer could not be had. */
  post(call: BkashCall, body: Record<string, string>, leaveMs?: number): Promise<BkashReply>;
}

/** A field of an answer as trimmed text ("" when absent): bKash sends amounts and ids as text, sometimes as numbers. */
export function field(answer: BkashAnswer, name: string): string {
  const value = answer[name];
  if (typeof value === "string") return value.trim();
  return typeof value === "number" && Number.isFinite(value) ? String(value) : "";
}

/** bKash's times ("2026-12-26T06:27:12:237 GMT+0600"; in a refund list without the zone, in Bangladesh's), in milliseconds. */
export function bkashTime(text: string): number | null {
  const match = /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)(?::(\d{3}))?(?: ?GMT([+-]\d\d):?(\d\d))?$/.exec(text);
  if (!match) return null;
  const at = Date.parse(`${match[1]}.${match[2] ?? "000"}${match[3] ? `${match[3]}:${match[4]}` : "+06:00"}`);
  return Number.isNaN(at) ? null : at;
}

/** Query Payment: bKash's current record of a payment, or null when it has none. */
export async function paymentStatus(client: BkashClient, paymentId: string): Promise<BkashAnswer | null> {
  const reply = await client.post("query/payment", { paymentId });
  if (reply.ok) return reply.answer;
  if (reply.rejection.unknownPayment) return null;
  throw reply.rejection.error;
}

/** A request that got no answer. Only one that may have left is uncertain. */
function unanswered(error: unknown, uncertain: boolean): ProviderError {
  const code = platformErrorCode(error);
  if (code === "rate_limited") return new ProviderError("retryable", UNAVAILABLE, { code: "bkash_rate_limited" });
  if (code === "http_not_allowed" || code === "http_invalid_request") {
    return new ProviderError("misconfigured", "The bKash app could not send its request.", { code: "bkash_request" });
  }
  return code === "http_timeout"
    ? new ProviderError("retryable", NO_ANSWER, { uncertain, code: "bkash_timeout" })
    : new ProviderError("retryable", UNREACHABLE, { uncertain, code: "bkash_unreachable" });
}

/**
 * A client for one operation. `runMs` is the whole operation's time: every
 * call (a sign-in included) gets what is left of it.
 */
export function createBkashClient(ctx: PluginContext, runMs: number): BkashClient {
  const environment: BkashEnvironment = ctx.settings.bkash_environment === "live" ? "live" : "sandbox";
  const [appKey, appSecret, username, password] = ["bkash_app_key", "bkash_app_secret", "bkash_username", "bkash_password"].map((key) => optionalText(ctx, key));
  if (!appKey || !appSecret || !username || !password) throw new ProviderError("misconfigured", KEYS_MISSING, { code: "bkash_settings" });
  const endsAt = Date.now() + runMs;

  function timeLeft(leaveMs = 0): number {
    const left = Math.floor(endsAt - Date.now()) - leaveMs;
    if (left < MIN_CALL_MS) throw new ProviderError("retryable", NO_ANSWER, { code: "bkash_timeout" });
    return Math.min(left, MAX_CALL_MS);
  }

  /** One POST: bKash's JSON answer, or "unauthorized" (HTTP 401), which did nothing. */
  async function send(path: string, body: Record<string, string>, headers: Record<string, string>, timeoutMs: number, uncertain: boolean): Promise<BkashAnswer | "unauthorized"> {
    let response: PluginHttpResponse;
    try {
      response = await ctx.http.fetch(`https://${BKASH_HOSTS[environment]}/v2/tokenized-checkout/${path}`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json", ...headers },
        body: JSON.stringify(body),
        timeoutMs,
      });
    } catch (error) {
      throw unanswered(error, uncertain);
    }
    if (response.status === 401) return "unauthorized";
    // bKash's answer to wrong keys holds a bare line break inside its text, which no JSON parser takes.
    const answer = parseJsonObject((await response.text()).replace(/[\r\n\t]/g, " "));
    // Nothing was done: the keys may not do this, or the firewall before bKash (it answers with a web page) turned the call away.
    if (response.status === 403 && answer) throw keysRefused();
    if (response.status === 403) throw new ProviderError("retryable", UNAVAILABLE, { code: "bkash_turned_away" });
    if (response.status === 429) throw new ProviderError("retryable", UNAVAILABLE, { code: "bkash_busy" });
    if (!answer || (!response.ok && !field(answer, "externalCode"))) {
      const down = response.status >= 500;
      throw new ProviderError("retryable", down ? UNAVAILABLE : UNREADABLE, { uncertain, code: down ? "bkash_unavailable" : "bkash_unreadable" });
    }
    return answer;
  }

  async function signIn(refreshToken: string | null, timeoutMs: number): Promise<GrantedToken | RefreshRefused> {
    try {
      return await askForToken(refreshToken, timeoutMs);
    } catch (error) {
      // An answer that refuses the refresh is followed by a grant; no answer is not.
      if (!refreshToken || !(error instanceof ProviderError)) throw error;
      const blamesKeys = error.category === "misconfigured";
      if (!blamesKeys && error.code !== "bkash_9999") throw error;
      return { blamesKeys };
    }
  }

  async function askForToken(refreshToken: string | null, timeoutMs: number): Promise<GrantedToken> {
    const answer = await send(
      refreshToken ? "auth/refresh-token" : "auth/grant-token",
      { app_key: appKey!, app_secret: appSecret!, ...(refreshToken ? { refresh_token: refreshToken } : {}) },
      { username: username!, password: password! },
      timeoutMs,
      false,
    );
    if (answer === "unauthorized") throw keysRefused();
    const idToken = field(answer, "id_token");
    if (idToken) {
      const life = Number(field(answer, "expires_in"));
      return { idToken, refreshToken: field(answer, "refresh_token") || null, lifeSeconds: life > 0 ? life : 3600 };
    }
    const code = field(answer, "statusCode") || field(answer, "externalCode");
    const message = field(answer, "statusMessage") || field(answer, "errorMessageEn");
    if (!code || code === SUCCESS_CODE) throw new ProviderError("retryable", UNREADABLE, { code: "bkash_unreadable" });
    // bKash says 9999 for wrong keys too, and tells them apart only in words.
    if (TRANSIENT_CODES.has(code) && !/credential|username|password|app.?key|secret/i.test(message)) {
      throw new ProviderError("retryable", UNAVAILABLE, { code: `bkash_${code}` });
    }
    throw keysRefused();
  }

  function rejectionOf(call: BkashCall, answer: BkashAnswer): BkashRejection | null {
    const code = (field(answer, "externalCode") || field(answer, "statusCode")).replace(/[^A-Za-z0-9]/g, "").slice(0, 32);
    if (!code || code === SUCCESS_CODE) return null;
    const { changes, words, certain } = CALLS[call];
    const description = field(answer, "errorMessageEn") || field(answer, "statusMessage");
    const transient = certain ? !certain.has(code) : TRANSIENT_CODES.has(code);
    const unknownPayment = code === UNKNOWN_PAYMENT.external || field(answer, "internalCode") === UNKNOWN_PAYMENT.internal;
    const error = KEY_CODES.has(code) ? keysRefused() : new ProviderError(
      transient ? "retryable" : "declined",
      refusalWords(words, code, SAFE_MESSAGE.test(description) ? description : null),
      { uncertain: transient && changes, code: `bkash_${code.toLowerCase()}` },
    );
    return { code, error, unknownPayment };
  }

  const token = (rejected?: string) => usableToken(ctx, { app: [environment, appKey], secrets: [appSecret, username, password] }, signIn, timeLeft, rejected);

  return {
    environment,
    async post(call, body, leaveMs = 0) {
      const ask = (idToken: string) =>
        send(call, body, { Authorization: idToken, "X-App-Key": appKey }, timeLeft(leaveMs), CALLS[call].changes);
      const first = await token();
      let answer = await ask(first);
      // The token ended early: bKash did nothing, so the call is sent once more with a new one.
      if (answer === "unauthorized") answer = await ask(await token(first));
      if (answer === "unauthorized") throw keysRefused();
      const rejection = rejectionOf(call, answer);
      return rejection ? { ok: false, rejection } : { ok: true, answer };
    },
  };
}
