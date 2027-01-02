// src/integrations/email/mailpit.ts
// Local development only: every message is captured by a loopback Mailpit
// (LOCAL_MAILPIT_URL) instead of reaching a real sender.

import { providerFetch } from "../provider-fetch";
import { EmailFailure, type SendEmailWith } from "./message";

/** A loopback Mailpit answers at once; a dead one should fail the send quickly. */
const MAILPIT_TIMEOUT_MS = 5_000;

export const send: SendEmailWith<string> = async (baseUrl, { to, from, replyTo, subject, html, text, headers }) => {
  const response = await providerFetch(`${baseUrl}/api/v1/send`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      From: from.name ? { Email: from.email, Name: from.name } : { Email: from.email },
      To: [{ Email: to }],
      ...(replyTo ? { ReplyTo: [{ Email: replyTo }] } : {}),
      Subject: subject,
      HTML: html,
      Text: text || "",
      ...(headers ? { Headers: headers } : {}),
    }),
  }, { timeoutMs: MAILPIT_TIMEOUT_MS });
  if (!response.ok) throw new EmailFailure("busy", `Mailpit answered HTTP ${response.status}`);
  const { ID } = await response.json() as { ID?: unknown };
  return { ...(typeof ID === "string" ? { providerRef: ID } : {}), rawStatus: "captured" };
};
