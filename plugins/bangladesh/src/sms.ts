// The Bangladesh SMS gateways behind the SMS port: SMS.net.bd, BDBulkSMS
// (GreenWeb), MIM SMS and GenNet iSMS. Moved from core
// (packages/core/src/integrations/sms/providers/*) with the same requests,
// answers and retry rules; only the transport is the app's `ctx.http`.
//
// - The platform checks the provider's own settings before every send
//   (`providers.sms[].settings`: set, readable, not a placeholder) and calls
//   no gateway while one is missing. `requireText` repeats the check here.
// - `send` answers once the gateway took the message. A refusal throws a
//   `ProviderError`: `declined` for this message, `misconfigured` for the
//   store's account (sms-diagnostics.ts), `retryable` when it can pass later.
//   A request that could not complete (timeout, network) is `uncertain` too:
//   the gateway may already have sent it, and the platform repeats it only
//   for a gateway that declares `dedupesOnIdempotencyKey` (GenNet, which dedupes on
//   `csms_id`); a lost SMS.net.bd, BDBulkSMS or MIM answer is final.
// - Answers keep no phone number, e-mail address or credential
//   (sms-diagnostics.ts), and nothing here logs a request or a response.

import { ProviderError, defineSmsProvider, type MessageSent, type PluginContext, type PluginHttpResponse, type SmsSendInput } from "@scalius/plugin-sdk";
import { multipartForm, optionalText, platformErrorCode, requireText } from "./common";
import { sanitizeSmsProviderDiagnostic, smsRefusal } from "./sms-diagnostics";

/** The gateways' hosts (GenNet gives each account its own subdomain). */
export const SMS_HOSTS = ["api.sms.net.bd", "api.bdbulksms.net", "api.mimsms.com", "*.gennet.com.bd"] as const;

const SEND_TIMEOUT_MS = 15_000;

/** One POST; a request that could not complete is retryable and uncertain (the gateway may have sent it). */
async function post(ctx: PluginContext, gateway: string, url: string, init: { headers: Record<string, string>; body: string }): Promise<PluginHttpResponse> {
  try {
    return await ctx.http.fetch(url, { method: "POST", ...init, timeoutMs: SEND_TIMEOUT_MS });
  } catch (error) {
    const code = platformErrorCode(error);
    if (code === "http_not_allowed" || code === "http_invalid_request") {
      throw new ProviderError("misconfigured", `${gateway} cannot be reached at this address.`, { code: "bangladesh_sms_address" });
    }
    const timedOut = code === "http_timeout";
    throw new ProviderError("retryable", timedOut ? `${gateway} did not answer in time.` : `${gateway} could not be reached.`, {
      uncertain: true,
      code: timedOut ? "bangladesh_sms_timeout" : "bangladesh_sms_unreachable",
    });
  }
}

/** A gateway body that is not JSON: the HTTP status says what it means. A success we cannot read may have been sent. */
function unreadable(response: PluginHttpResponse): ProviderError {
  const message = `HTTP ${response.status}: unreadable provider response`;
  return response.ok
    ? new ProviderError("retryable", message, { uncertain: true, code: "bangladesh_sms_unreadable" })
    : new ProviderError(smsRefusal(undefined, response.status), message, { code: "bangladesh_sms_unreadable" });
}

async function readJson<T>(response: PluginHttpResponse): Promise<T | null> {
  try {
    return JSON.parse(await response.text()) as T;
  } catch {
    return null;
  }
}

/** The gateway's text without the request's own credential: a refusal can quote the key it refused. */
function withoutSecret(text: string | undefined, secret: string): string | undefined {
  return text === undefined ? undefined : text.split(secret).join("[redacted]");
}

function refused(rawStatus: string, response: PluginHttpResponse, secret: string): ProviderError {
  const status = withoutSecret(rawStatus, secret)!;
  return new ProviderError(smsRefusal(status, response.ok ? undefined : response.status), sanitizeSmsProviderDiagnostic(status) ?? "The gateway refused the message.", {
    code: "bangladesh_sms_refused",
  });
}

function sent(providerRef: string | undefined, rawStatus: string | undefined, secret: string): MessageSent {
  const status = sanitizeSmsProviderDiagnostic(withoutSecret(rawStatus, secret));
  return { ...(providerRef ? { providerRef } : {}), ...(status ? { rawStatus: status } : {}) };
}

/** +8801XXXXXXXXX → 8801XXXXXXXXX, as SMS.net.bd, MIM SMS and GenNet take it. */
const withoutPlus = (to: string) => to.replace(/^\+/, "");

// ── SMS.net.bd: one API key, multipart form POST ─────────────────────────

export async function sendSmsNetBd(input: SmsSendInput, ctx: PluginContext): Promise<MessageSent> {
  const apiKey = requireText(ctx, "smsnetbd_api_key", "SMS.net.bd API key");
  const senderId = optionalText(ctx, "smsnetbd_sender_id");
  const fields: Array<[string, string]> = [["api_key", apiKey], ["msg", input.text], ["to", withoutPlus(input.to)]];
  if (senderId) fields.push(["sender_id", senderId]);
  const form = multipartForm(fields);
  const response = await post(ctx, "SMS.net.bd", "https://api.sms.net.bd/sendsms", {
    headers: { "Content-Type": form.contentType },
    body: form.body,
  });
  const json = await readJson<{ error: number; msg: string; data?: { request_id?: number } }>(response);
  if (!json) throw unreadable(response);
  if (response.ok && json.error === 0) {
    const requestId = json.data?.request_id;
    return sent(requestId !== undefined && requestId !== null ? String(requestId) : undefined, json.msg, apiKey);
  }
  throw refused(`error=${json.error}: ${json.msg}`, response, apiKey);
}

// ── BDBulkSMS (GreenWeb): token, JSON POST ───────────────────────────────

export async function sendBdBulkSms(input: SmsSendInput, ctx: PluginContext): Promise<MessageSent> {
  const token = requireText(ctx, "bdbulksms_token", "BDBulkSMS token");
  // BDBulkSMS takes +8801XXXXXXXXX as it is.
  const response = await post(ctx, "BDBulkSMS", "https://api.bdbulksms.net/api.php?json", {
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ token, smsdata: [{ to: input.to, message: input.text }] }),
  });
  const json = await readJson<Array<{ to: string; status: string; statusmsg: string }>>(response);
  if (!json) throw unreadable(response);
  const first = Array.isArray(json) ? json[0] : undefined;
  // The gateway gives no message id: the platform's reference is the receipt's, never the phone.
  if (response.ok && first?.status === "SENT") return sent(input.idempotencyKey, first.statusmsg, token);
  throw refused(first?.statusmsg ?? "Unknown error", response, token);
}

// ── MIM SMS: username + API key + registered sender name, JSON POST ──────

export async function sendMimSms(input: SmsSendInput, ctx: PluginContext): Promise<MessageSent> {
  const userName = requireText(ctx, "mimsms_username", "MIM SMS username (email)");
  const apiKey = requireText(ctx, "mimsms_api_key", "MIM SMS API key");
  const senderName = requireText(ctx, "mimsms_sender_name", "MIM SMS sender name");
  const response = await post(ctx, "MIM SMS", "https://api.mimsms.com/api/SmsSending/SMS", {
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      UserName: userName,
      Apikey: apiKey,
      MobileNumber: withoutPlus(input.to),
      CampaignId: "null",
      SenderName: senderName,
      TransactionType: "T", // Transactional: required for OTP.
      Message: input.text,
    }),
  });
  const json = await readJson<{ statusCode: string; status: string; trxnId: string; responseResult: string }>(response);
  if (!json) throw unreadable(response);
  if (response.ok && json.statusCode === "200" && json.status === "Success") return sent(json.trxnId || undefined, json.responseResult, apiKey);
  throw refused(`${json.statusCode}: ${json.responseResult}`, response, apiKey);
}

// ── GenNet iSMS: account domain + API token + SID, JSON POST ─────────────

/** Why a GenNet base URL cannot be used, or null. Its host must be a gennet.com.bd subdomain (the app's allowed hosts). */
export function gennetBaseUrlIssue(baseUrl: string): string | null {
  try {
    const parsed = new URL(baseUrl);
    if (parsed.protocol !== "https:" || parsed.username || parsed.password || parsed.search || parsed.hash) {
      return "Gennet base URL must be an absolute HTTPS URL without credentials, query parameters, or a fragment";
    }
    if (!parsed.hostname.toLowerCase().endsWith(".gennet.com.bd")) {
      return "Gennet base URL must be your account's address on gennet.com.bd";
    }
    return null;
  } catch {
    return "Gennet base URL must be a valid absolute HTTPS URL";
  }
}

/** csms_id is unique per day: the caller's deterministic reference, so a retry dedupes at GenNet. */
export function normalizeCsmsId(idempotencyKey?: string): string {
  const cleaned = (idempotencyKey ?? "").replace(/[^a-zA-Z0-9]/g, "").slice(0, 20);
  return cleaned.length > 0 ? cleaned : crypto.randomUUID().replace(/-/g, "").slice(0, 20);
}

export async function sendGennet(input: SmsSendInput, ctx: PluginContext): Promise<MessageSent> {
  const apiToken = requireText(ctx, "gennet_api_token", "Gennet API token");
  const baseUrl = requireText(ctx, "gennet_base_url", "Gennet base URL");
  const sid = requireText(ctx, "gennet_sid", "Gennet SID (sender ID)");
  const issue = gennetBaseUrlIssue(baseUrl);
  if (issue) throw new ProviderError("misconfigured", `${issue}.`, { code: "bangladesh_gennet_base_url" });
  const csmsId = normalizeCsmsId(input.idempotencyKey);
  const response = await post(ctx, "GenNet", `${baseUrl.replace(/\/$/, "")}/api/v3/send-sms`, {
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ api_token: apiToken, sid, msisdn: withoutPlus(input.to), sms: input.text, csms_id: csmsId }),
  });
  const json = await readJson<{ status: string; status_code: number; error_message: string; smsinfo?: Array<{ reference_id?: string }> }>(response);
  if (!json) throw unreadable(response);
  if (response.ok && json.status === "SUCCESS" && json.status_code === 200) {
    return { providerRef: json.smsinfo?.[0]?.reference_id || csmsId, rawStatus: "SUCCESS" };
  }
  // A duplicate csms_id (4023): this message was already sent.
  if (response.ok && json.status_code === 4023) {
    return { providerRef: csmsId, rawStatus: "Duplicate csms_id - already sent" };
  }
  throw refused(`${json.status_code}: ${json.error_message}`, response, apiToken);
}

// ── Connection tests: each gateway's balance read, which sends nothing ────
// GenNet documents no read an account can make, so it has no test.

type Tested = { ok: boolean; message: string };

/** A balance read's answer; a refusal keeps the gateway's own words, never the key. */
async function balance(gateway: string, secret: string, ask: () => Promise<{ response: PluginHttpResponse; refusal: string | null }>): Promise<Tested> {
  const { response, refusal } = await ask();
  // Down or busy says nothing about the keys: retryable, as a lost connection is.
  if (!response.ok && smsRefusal(undefined, response.status) === "retryable") throw new ProviderError("retryable", `${gateway} answered HTTP ${response.status}.`, { code: "bangladesh_sms_busy" });
  if (refusal === null && response.ok) return { ok: true, message: `Connected to ${gateway}.` };
  return { ok: false, message: sanitizeSmsProviderDiagnostic(withoutSecret(refusal ?? `HTTP ${response.status}`, secret)) ?? `${gateway} refused the keys.` };
}

export const testSmsNetBd = (ctx: PluginContext): Promise<Tested> => {
  const apiKey = requireText(ctx, "smsnetbd_api_key", "SMS.net.bd API key");
  return balance("SMS.net.bd", apiKey, async () => {
    const form = multipartForm([["api_key", apiKey]]);
    const response = await post(ctx, "SMS.net.bd", "https://api.sms.net.bd/user/balance/", { headers: { "Content-Type": form.contentType }, body: form.body });
    const json = await readJson<{ error?: number; msg?: string }>(response);
    return { response, refusal: json?.error === 0 ? null : json?.msg ?? "The answer could not be read." };
  });
};

export const testBdBulkSms = (ctx: PluginContext): Promise<Tested> => {
  const token = requireText(ctx, "bdbulksms_token", "BDBulkSMS token");
  return balance("BDBulkSMS", token, async () => {
    const response = await post(ctx, "BDBulkSMS", "https://api.bdbulksms.net/g_api.php?balance&json", {
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ token }).toString(),
    });
    const json = await readJson<Array<{ status?: string; statusmsg?: string }>>(response);
    const first = Array.isArray(json) ? json[0] : undefined;
    return { response, refusal: !first ? "The answer could not be read." : first.status === "FAILED" ? first.statusmsg ?? "The token was refused." : null };
  });
};

export const testMimSms = (ctx: PluginContext): Promise<Tested> => {
  const apiKey = requireText(ctx, "mimsms_api_key", "MIM SMS API key");
  const userName = requireText(ctx, "mimsms_username", "MIM SMS username (email)");
  return balance("MIM SMS", apiKey, async () => {
    const response = await post(ctx, "MIM SMS", "https://api.mimsms.com/api/SmsSending/balanceCheck", {
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ UserName: userName, Apikey: apiKey }),
    });
    const json = await readJson<{ statusCode?: string; responseResult?: string }>(response);
    return { response, refusal: json?.statusCode === "200" ? null : json?.responseResult ?? "The answer could not be read." };
  });
};

export const smsProviders = {
  smsnetbd: defineSmsProvider({ send: sendSmsNetBd, testConnection: (_input, ctx) => testSmsNetBd(ctx) }),
  bdbulksms: defineSmsProvider({ send: sendBdBulkSms, testConnection: (_input, ctx) => testBdBulkSms(ctx) }),
  mimsms: defineSmsProvider({ send: sendMimSms, testConnection: (_input, ctx) => testMimSms(ctx) }),
  gennet: defineSmsProvider({ send: sendGennet }),
};
