// src/integrations/email/cloudflare.ts
// Cloudflare Email Service behind the email port, through the Workers
// send_email binding.

import { ProviderError } from "@scalius/shared/plugins/providers";
import { safeProviderText } from "../provider-text";
import { maskEmailForLog, resolveSender, safeEmailHeaders, type EmailAdapter } from "./provider";

/**
 * What each code of the binding says of the message
 * (developers.cloudflare.com/email-service/api/send-emails/workers-api). A
 * code not named here still proves nothing was sent. An address the plan does
 * not send to ends its message only: other addresses, the owner's among them, still work.
 */
const SETUP_CODES = new Set([
  "E_SENDER_NOT_VERIFIED", "E_SENDER_DOMAIN_NOT_AVAILABLE", "E_SENDER_DOMAIN_NOT_CONFIGURED", "E_EMAIL_SENDING_NOT_READY",
  "E_ACCOUNT_SUSPENDED",
]);
const MESSAGE_CODES = new Set([
  "E_VALIDATION_ERROR", "E_FIELD_MISSING", "E_TOO_MANY_RECIPIENTS", "E_TOO_MANY_ATTACHMENTS", "E_RECIPIENT_NOT_ALLOWED", "E_RECIPIENT_PLAN_RESTRICTED", "E_RECIPIENT_SUPPRESSED",
  "E_CONTENT_TOO_LARGE", "E_HEADER_NOT_ALLOWED", "E_HEADER_USE_API_FIELD", "E_HEADER_VALUE_INVALID", "E_HEADER_VALUE_TOO_LONG",
  "E_HEADER_NAME_INVALID", "E_HEADERS_TOO_LARGE", "E_HEADERS_TOO_MANY",
]);
/** After these the message may already be on its way, as after an error without a code. */
const UNCONFIRMED_CODES = new Set(["E_INTERNAL_SERVER_ERROR", "E_DELIVERY_FAILED"]);

/** The binding takes no idempotency key, so a send that may have gone is final. */
function cloudflareFailure(error: unknown): ProviderError {
  const code = (error as { code?: unknown } | null)?.code;
  if (typeof code !== "string" || !code.startsWith("E_") || UNCONFIRMED_CODES.has(code)) {
    return new ProviderError("retryable", "Cloudflare did not confirm the email.", { uncertain: true, code: "cloudflare_send_unconfirmed" });
  }
  const message = safeProviderText(error instanceof Error ? error.message : undefined);
  return new ProviderError(
    SETUP_CODES.has(code) ? "misconfigured" : MESSAGE_CODES.has(code) ? "declined" : "retryable",
    `Cloudflare Email ${code}${message && message !== code ? `: ${message}` : ""}`,
    { code: `cloudflare_${code.toLowerCase()}` },
  );
}

export const cloudflareEmail: EmailAdapter = {
  id: "cloudflare",
  label: "Cloudflare Email",

  configured: ({ binding }) => Boolean(binding),

  async send({ to, subject, html, from, fromName, text, headers }, { settings: { runtime, binding } }) {
    if (!binding) throw new ProviderError("misconfigured", "Cloudflare Email has no sending binding.");

    const sender = resolveSender({ from, fromName }, runtime);
    const extraHeaders = safeEmailHeaders(headers);
    let result: { messageId: string };
    try {
      result = await binding.send({
        to,
        from: sender.name ? sender : sender.email,
        subject,
        html,
        text,
        ...(extraHeaders ? { headers: extraHeaders } : {}),
      });
    } catch (error: unknown) {
      throw cloudflareFailure(error);
    }

    console.log(`[Email] Sent via Cloudflare to ${maskEmailForLog(to)} (${result.messageId})`);
    return { providerRef: result.messageId, rawStatus: "accepted" };
  },
};
