// src/integrations/email/resend.ts
// Resend (resend.com/docs/api-reference/emails/send-email).

import { providerFetch, PROVIDER_TIMEOUT_MS, type ProviderRequestInit } from "../provider-fetch";
import { safeProviderText } from "../provider-text";
import { domainOf, EmailFailure, type CheckEmailSender, type SendEmailWith } from "./message";

export interface ResendSettings { apiKey: string }

/** The shared address every account may try: it writes only to the account's own. */
const TRIAL_DOMAIN = "resend.dev";

async function call({ apiKey }: ResendSettings, path: string, init: ProviderRequestInit = {}) {
  const response = await providerFetch(`https://api.resend.com${path}`, { ...init, headers: { Authorization: `Bearer ${apiKey}`, ...init.headers } }, { timeoutMs: PROVIDER_TIMEOUT_MS });
  return { status: response.status, ok: response.ok, body: await response.json().catch(() => null) as Record<string, unknown> | null };
}

/**
 * A refusal by Resend's status and error name (resend.com/docs/api-reference/errors).
 * Three answers share the name `validation_error` and are told only by their
 * fixed message: a key that no longer exists, an address a trial account does
 * not write to, and a domain that is not proved.
 */
function refusal(status: number, body: Record<string, unknown> | null, key: string, keyed: boolean): EmailFailure {
  const name = typeof body?.name === "string" && /^[a-z_]{1,50}$/.test(body.name) ? body.name : `http_${status}`;
  const words = typeof body?.message === "string" ? body.message : "";
  const safe = safeProviderText(words, [key]);
  const detail = `Resend ${status} ${name}${safe ? `: ${safe}` : ""}`;
  if (/^You can only send testing emails to your own email address/i.test(words)) return new EmailFailure("trial", detail);
  if (status === 401 || words === "API key is invalid" || name === "restricted_api_key") return new EmailFailure("key", detail);
  if (name === "suspended_api_key") return new EmailFailure("account", detail);
  if (name === "invalid_permission") return new EmailFailure("rights", detail);
  if (status === 403 || name === "invalid_from_address") return new EmailFailure("sender", detail);
  // The day's quota opens at midnight UTC.
  if (name === "daily_quota_exceeded") return new EmailFailure("limit", detail, { until: new Date(new Date().setUTCHours(24, 0, 0, 0)) });
  if (name === "monthly_quota_exceeded") return new EmailFailure("limit", detail);
  // This key already carried another version of the message.
  if (name === "invalid_idempotent_request") return new EmailFailure("unconfirmed", detail);
  if (status === 429 || status === 503 || name === "concurrent_idempotent_requests") return new EmailFailure("busy", detail);
  if (status >= 500) return new EmailFailure(keyed ? "busy" : "unconfirmed", detail);
  return new EmailFailure(/`?to`? field/i.test(words) ? "recipient" : "message", detail);
}

export const send: SendEmailWith<ResendSettings> = async (settings, { to, from, replyTo, subject, html, text, headers, idempotencyKey }) => {
  // Resend applies a repeat of one key once, so only a message without a key is final when its answer is lost.
  const keyed = Boolean(idempotencyKey);
  const answer = await call(settings, "/emails", {
    method: "POST",
    headers: { "Content-Type": "application/json", ...(idempotencyKey ? { "Idempotency-Key": idempotencyKey.slice(0, 256) } : {}) },
    body: JSON.stringify({
      from: from.name ? `"${from.name}" <${from.email}>` : from.email,
      to: [to],
      ...(replyTo ? { reply_to: replyTo } : {}),
      subject,
      html,
      ...(text !== undefined ? { text } : {}),
      ...(headers ? { headers } : {}),
    }),
  }).catch(() => { throw new EmailFailure(keyed ? "unreachable" : "unconfirmed"); });
  if (!answer.ok) throw refusal(answer.status, answer.body, settings.apiKey, keyed);
  return { ...(typeof answer.body?.id === "string" ? { providerRef: answer.body.id } : {}), rawStatus: "accepted" };
};

/** A key Resend knows, and a domain it has proved. A key that may only send is asked no more: a real message tells the rest. */
export const check: CheckEmailSender<ResendSettings> = async (settings, from) => {
  const answer = await call(settings, "/domains?limit=100").catch(() => { throw new EmailFailure("unreachable"); });
  if (answer.body?.name === "restricted_api_key" && answer.status === 401) return {};
  if (!answer.ok) throw answer.status >= 500 ? new EmailFailure("unreachable") : refusal(answer.status, answer.body, settings.apiKey, true);
  const domain = domainOf(from);
  if (domain === TRIAL_DOMAIN) return { trial: true };
  const { data, has_more: more } = answer.body as { data?: Array<{ name?: unknown; status?: unknown }>; has_more?: unknown };
  const proved = data?.some((each) => each.name === domain && each.status === "verified");
  if (data && !proved && !more) throw new EmailFailure("sender", "Resend has not proved this domain");
  return proved ? { trial: false } : {};
};
