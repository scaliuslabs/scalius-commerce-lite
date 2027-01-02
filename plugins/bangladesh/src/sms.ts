// The Bangladesh SMS gateways behind the SMS port: SMS.net.bd, BDBulkSMS
// (GreenWeb) and MIM SMS, over the app's `ctx.http`.
//
// - The platform checks the provider's own settings before every send
//   (`providers.sms[].settings`: set, readable, not a placeholder) and calls
//   no gateway while one is missing. `requireText` repeats the check here.
// - `send` answers once the gateway took the message. A refusal throws a
//   `ProviderError`: `declined` for this message, `misconfigured` for the
//   store's account (sms-diagnostics.ts), `retryable` when it can pass later.
//   A request that could not complete (timeout, network) is `uncertain` too:
//   the gateway may already have sent it, and the platform repeats it only
//   for a gateway that declares `dedupesOnIdempotencyKey`, which none of these
//   does: a lost answer is final.
// - Answers keep no phone number, e-mail address or credential
//   (sms-diagnostics.ts), and nothing here logs a request or a response.

import { ProviderError, defineSmsProvider, type MessageSent, type PluginContext, type PluginHttpResponse, type ProviderErrorCategory, type SmsSendInput } from "@scalius/plugin-sdk";
import { multipartForm, optionalText, platformErrorCode, requireText } from "./common";
import { sanitizeSmsProviderDiagnostic, smsRefusal } from "./sms-diagnostics";

/** The gateways' hosts. */
export const SMS_HOSTS = ["api.sms.net.bd", "api.bdbulksms.net", "api.mimsms.com"] as const;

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

/** `category` where the gateway documents its codes; else its words say it. */
function refused(rawStatus: string, response: PluginHttpResponse, secret: string, category?: ProviderErrorCategory): ProviderError {
  const status = withoutSecret(rawStatus, secret)!;
  return new ProviderError(category ?? smsRefusal(status, response.ok ? undefined : response.status), sanitizeSmsProviderDiagnostic(status) ?? "The gateway refused the message.", {
    code: "bangladesh_sms_refused",
  });
}

function sent(providerRef: string | undefined, rawStatus: string | undefined, secret: string): MessageSent {
  const status = sanitizeSmsProviderDiagnostic(withoutSecret(rawStatus, secret));
  return { ...(providerRef ? { providerRef } : {}), ...(status ? { rawStatus: status } : {}) };
}

/** +8801XXXXXXXXX → 8801XXXXXXXXX, as SMS.net.bd and MIM SMS take it. */
const withoutPlus = (to: string) => to.replace(/^\+/, "");

// ── SMS.net.bd (now sms.bd): one API key, multipart form POST ────────────

/** Its error codes (sms.bd/api, "Error Codes"). 409 is a fault on its side, which can pass. */
const SMSNETBD_REFUSALS: Readonly<Record<number, ProviderErrorCategory>> = {
  // This message: a parameter, its schedule, its text (empty, too long, blocked), its number, no balance left for it.
  400: "declined", 412: "declined", 414: "declined", 415: "declined", 416: "declined", 417: "declined", 420: "declined",
  // The account: its rights, its key, its end, its sender ID.
  403: "misconfigured", 405: "misconfigured", 410: "misconfigured", 411: "misconfigured", 413: "misconfigured",
  409: "retryable",
};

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
  throw refused(`error=${json.error}: ${json.msg}`, response, apiKey, SMSNETBD_REFUSALS[json.error]);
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

// ── MIM SMS API v2 (mimsms.com/files/openapi.yaml): username + API key + registered sender name, JSON POST ──────

export async function sendMimSms(input: SmsSendInput, ctx: PluginContext): Promise<MessageSent> {
  const userName = requireText(ctx, "mimsms_username", "MIM SMS username (email)");
  const apiKey = requireText(ctx, "mimsms_api_key", "MIM SMS API key");
  const senderName = requireText(ctx, "mimsms_sender_name", "MIM SMS sender name");
  // V2/SMS takes transactional texts alone; an offer goes where MIM SMS sends broadcasts.
  const offer = input.purpose === "marketing";
  const response = await post(ctx, "MIM SMS", `https://api.mimsms.com/api/V2/${offer ? "OneToMany" : "SMS"}`, {
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      apiKey,
      userName,
      senderName,
      ...(offer ? { smsData: [{ mobNumber: withoutPlus(input.to) }] } : { transactionType: "T", mobileNumber: withoutPlus(input.to) }),
      message: input.text,
    }),
  });
  const json = await readJson<{ statusCode: string; status: string; trxnId: string; responseResult: string }>(response);
  if (!json) throw unreadable(response);
  if (response.ok && json.statusCode === "200" && json.status === "Success") return sent(json.trxnId || undefined, json.responseResult, apiKey);
  throw refused(`${json.statusCode}: ${json.responseResult}`, response, apiKey);
}

// ── Connection tests: each gateway's balance read, which sends nothing ────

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
    const response = await post(ctx, "MIM SMS", "https://api.mimsms.com/api/V2/BalanceCheck", {
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ apiKey, userName }),
    });
    const json = await readJson<{ statusCode?: string; responseResult?: string }>(response);
    return { response, refusal: json?.statusCode === "200" ? null : json?.responseResult ?? "The answer could not be read." };
  });
};

export const smsProviders = {
  smsnetbd: defineSmsProvider({ send: sendSmsNetBd, testConnection: (_input, ctx) => testSmsNetBd(ctx) }),
  bdbulksms: defineSmsProvider({ send: sendBdBulkSms, testConnection: (_input, ctx) => testBdBulkSms(ctx) }),
  mimsms: defineSmsProvider({ send: sendMimSms, testConnection: (_input, ctx) => testMimSms(ctx) }),
};
