// src/integrations/email/resend.ts
// Resend behind the email port.

import { ProviderError } from "@scalius/shared/plugins/providers";
import { maskEmailForLog, resolveSender, safeEmailHeaders, type EmailAdapter } from "./provider";
import { providerFetch, PROVIDER_TIMEOUT_MS } from "../provider-fetch";
import { safeProviderText } from "../provider-text";

/**
 * A refusal by Resend's status and error name (resend.com/docs/api-reference/errors).
 * Every 401 and 403 is about the key, its scopes or the sending domain, and
 * the `from` address is the store's own. Two answers are told only by their
 * fixed message: a key that no longer exists, from a bad field (400
 * `validation_error`), and an address a test sender does not write to, from
 * an unverified domain (403 `validation_error`): the account's own address still works.
 */
function resendFailure(status: number, error: { name?: unknown; message?: unknown }, keyed: boolean): ProviderError {
  const name = typeof error.name === "string" && /^[a-z_]{1,50}$/.test(error.name) ? error.name : `http_${status}`;
  const words = typeof error.message === "string" ? error.message : undefined;
  const message = safeProviderText(words);
  const fail = (category: "declined" | "misconfigured" | "retryable", uncertain = false) =>
    new ProviderError(category, `Resend answered HTTP ${status}${message ? `: ${message}` : ""}`, { code: `resend_${name}`, uncertain });
  if (words && /^You can only send testing emails to your own email address/i.test(words)) return fail("declined");
  if (status === 401 || status === 403 || name === "invalid_from_address" || words === "API key is invalid") return fail("misconfigured");
  if (status === 429 || status === 503 || name === "concurrent_idempotent_requests") return fail("retryable");
  // This key already carried another version of the message.
  if (name === "invalid_idempotent_request") return fail("retryable", true);
  return status >= 500 ? fail("retryable", !keyed) : fail("declined");
}

export const resendEmail: EmailAdapter = {
  id: "resend",
  label: "Resend",

  configured: ({ runtime }) => Boolean(runtime.resendApiKey),

  async send({ to, subject, html, from, fromName, text, idempotencyKey, headers }, { settings: { runtime } }) {
    const apiKey = runtime.resendApiKey;
    if (!apiKey) throw new ProviderError("misconfigured", "Resend has no API key.");

    const sender = resolveSender({ from, fromName }, runtime);
    const extraHeaders = safeEmailHeaders(headers);
    // Resend applies a repeat of one key once, so only a message without a key is final when its answer is lost.
    const keyed = Boolean(idempotencyKey);
    let response: Response;
    try {
      response = await providerFetch("https://api.resend.com/emails", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${apiKey}`,
          "Content-Type": "application/json",
          ...(idempotencyKey ? { "Idempotency-Key": idempotencyKey.slice(0, 256) } : {}),
        },
        body: JSON.stringify({
          from: sender.name ? `"${sender.name}" <${sender.email}>` : sender.email,
          to: [to],
          subject,
          html,
          text,
          ...(extraHeaders ? { headers: extraHeaders } : {}),
        }),
      }, { timeoutMs: PROVIDER_TIMEOUT_MS });
    } catch {
      throw new ProviderError("retryable", "Resend could not be reached.", { code: "resend_unreachable", uncertain: !keyed });
    }

    const answer = await response.json().catch(() => null) as { id?: string; name?: unknown; message?: unknown } | null;
    if (!response.ok) throw resendFailure(response.status, answer ?? {}, keyed);
    console.log(`[Email] Sent via Resend to ${maskEmailForLog(to)}${answer?.id ? ` (${answer.id})` : ""}`);
    return { ...(answer?.id ? { providerRef: answer.id } : {}), rawStatus: "accepted" };
  },
};
