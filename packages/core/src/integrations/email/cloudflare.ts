// src/integrations/email/cloudflare.ts
// Cloudflare Email Service through its REST API, with the merchant's own
// account and token (developers.cloudflare.com/email-service/api/send-emails/rest-api).

import { providerFetch, PROVIDER_TIMEOUT_MS } from "../provider-fetch";
import { EmailFailure, type CheckEmailSender, type EmailProblem, type SendEmailWith } from "./message";

export interface CloudflareEmailSettings { accountId: string; apiToken: string }

/** The numeric codes of its refusals. An unknown one is read by its HTTP status. */
const CODES: Record<number, EmailProblem> = {
  10101: "key", 10103: "key", 10102: "rights",
  10204: "sender", 10206: "sender",
  10105: "account", 10203: "account", 10207: "account",
  10208: "trial", 10205: "recipient",
  10001: "message", 10200: "message", 10201: "message", 10202: "message",
  10004: "busy", 10100: "busy",
};

async function call({ accountId, apiToken }: CloudflareEmailSettings, body: unknown) {
  let response: Response;
  try {
    response = await providerFetch(`https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(accountId)}/email/sending/send`, {
      method: "POST",
      headers: { Authorization: `Bearer ${apiToken}`, "Content-Type": "application/json" },
      body: JSON.stringify(body),
    }, { timeoutMs: PROVIDER_TIMEOUT_MS });
  } catch {
    return { failure: new EmailFailure("unconfirmed"), code: 0 };
  }
  const answer = await response.json().catch(() => null) as { success?: unknown; errors?: Array<{ code?: unknown; message?: unknown }>; result?: Result } | null;
  if (response.ok && answer?.success === true) return { result: answer.result ?? {} };
  const code = Number(answer?.errors?.[0]?.code) || 0;
  const words = String(answer?.errors?.[0]?.message ?? "");
  const detail = `HTTP ${response.status}${code ? `, ${code}` : ""}`;
  // The day's quota has the code of a moment's rate, and is told only by its words.
  if (response.status === 429 && /daily|quota/i.test(words)) return { failure: new EmailFailure("limit", detail), code };
  // An account id that is not one answers before the email service is asked.
  const problem = CODES[code] ?? (response.status === 401 || response.status === 403 || response.status === 404 ? "key" : response.status === 429 ? "busy" : response.status >= 500 ? "unconfirmed" : "message");
  return { failure: new EmailFailure(problem, detail), code };
}

interface Result { message_id?: unknown; delivered?: unknown[]; queued?: unknown[]; permanent_bounces?: unknown[]; suppressed_recipients?: unknown[] }

export const send: SendEmailWith<CloudflareEmailSettings> = async (settings, { to, from, replyTo, subject, html, text, headers }) => {
  const { result, failure } = await call(settings, {
    to,
    from: from.name ? { address: from.email, name: from.name } : from.email,
    ...(replyTo ? { reply_to: replyTo } : {}),
    subject,
    html,
    ...(text !== undefined ? { text } : {}),
    ...(headers ? { headers } : {}),
  });
  if (!result) throw failure;
  // Taken for nobody: the one address bounced, or is on the account's list of addresses it no longer writes to.
  if (!result.delivered?.length && !result.queued?.length && (result.permanent_bounces?.length || result.suppressed_recipients?.length)) throw new EmailFailure("recipient");
  return { ...(typeof result.message_id === "string" ? { providerRef: result.message_id.slice(0, 256) } : {}), rawStatus: "accepted" };
};

/** An empty call: the token and the account are judged before the message that is missing. Whether the domain is proved, only a real message tells. */
export const check: CheckEmailSender<CloudflareEmailSettings> = async (settings) => {
  const { failure } = await call(settings, {});
  if (failure && failure.problem !== "message") throw failure.problem === "unconfirmed" ? new EmailFailure("unreachable") : failure;
  return {};
};
