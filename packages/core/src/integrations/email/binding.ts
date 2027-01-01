// src/integrations/email/binding.ts
// The sender the deployment itself brings: the optional `EMAIL` in the
// Worker's environment, Cloudflare's `send_email` binding
// (developers.cloudflare.com/email-service/api/send-emails/workers-api).

import { PROVIDER_TIMEOUT_MS, withDeadline } from "../provider-fetch";
import { safeProviderText } from "../provider-text";
import { EmailFailure, type EmailProblem, type SendEmailWith } from "./message";

export interface EmailBinding {
  send(message: {
    to: string;
    from: string | { email: string; name: string };
    replyTo?: string;
    subject: string;
    html: string;
    text?: string;
    headers?: Record<string, string>;
  }): Promise<{ messageId: string }>;
}

/** What each code says. One not named here still proves that nothing was sent. */
const CODES: Record<string, EmailProblem> = {
  E_SENDER_NOT_VERIFIED: "sender", E_SENDER_DOMAIN_NOT_AVAILABLE: "sender", E_SENDER_DOMAIN_NOT_CONFIGURED: "sender", E_EMAIL_SENDING_NOT_READY: "sender",
  E_ACCOUNT_SUSPENDED: "account",
  E_RECIPIENT_NOT_ALLOWED: "trial", E_RECIPIENT_PLAN_RESTRICTED: "trial", E_RECIPIENT_SUPPRESSED: "recipient",
  E_DAILY_LIMIT_EXCEEDED: "limit",
  E_VALIDATION_ERROR: "message", E_FIELD_MISSING: "message", E_TOO_MANY_RECIPIENTS: "message", E_TOO_MANY_ATTACHMENTS: "message", E_CONTENT_TOO_LARGE: "message",
  E_HEADER_NOT_ALLOWED: "message", E_HEADER_USE_API_FIELD: "message", E_HEADER_VALUE_INVALID: "message", E_HEADER_VALUE_TOO_LONG: "message",
  E_HEADER_NAME_INVALID: "message", E_HEADERS_TOO_LARGE: "message", E_HEADERS_TOO_MANY: "message",
  // After these the message may already be on its way, as after an error without a code.
  E_INTERNAL_SERVER_ERROR: "unconfirmed", E_DELIVERY_FAILED: "unconfirmed",
};

function failure(error: unknown): EmailFailure {
  const { code, message } = (error ?? {}) as { code?: unknown; message?: unknown };
  if (typeof code !== "string" || !code.startsWith("E_")) return new EmailFailure("unconfirmed");
  const words = safeProviderText(typeof message === "string" ? message : undefined);
  return new EmailFailure(CODES[code] ?? "busy", words && words !== code ? `${code}: ${words}` : code);
}

export const send: SendEmailWith<EmailBinding> = async (binding, { to, from, replyTo, subject, html, text, headers }) => {
  try {
    const { messageId } = await withDeadline(binding.send({
      to,
      // The address object needs both fields.
      from: from.name ? { email: from.email, name: from.name } : from.email,
      ...(replyTo ? { replyTo } : {}),
      subject,
      html,
      ...(text !== undefined ? { text } : {}),
      ...(headers ? { headers } : {}),
    }), PROVIDER_TIMEOUT_MS);
    return { providerRef: messageId, rawStatus: "accepted" };
  } catch (error: unknown) {
    throw failure(error);
  }
};
