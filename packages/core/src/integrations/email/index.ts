// src/integrations/email/index.ts
// `sendEmail`: one message through the email port. The sender is the
// merchant's choice (the `email` document), read per send: a built-in one
// with the store's settings, or an app provider through the context's
// AppProviders, asked only when the choice names an app. While the chosen
// sender cannot send (not configured, the app not ready), the other built-in
// one takes the message when it can; with none, or with no sender address set,
// nothing is delivered and `sendEmail` throws. Local development captures
// everything in Mailpit.
//
// Here the message is finished, so every sender gets the same: the store's
// name as the sender's, and the store's contact address as the one answers go
// to.

import type { MessageSent, ProviderError } from "@scalius/shared/plugins/providers";
import { isAppProviderId, noSender, resolveAppProvider } from "../provider-port";
import { headerName, safeEmailHeaders, type EmailMessage } from "./message";
import {
  maskEmailForLog,
  type BuiltInEmailProviderId,
  type EmailRuntimeContext,
  type EmailRuntimeSettings,
  type SendEmailOptions,
  type SentEmail,
} from "./provider";
import { sendThrough } from "./senders";
import { getEmailRuntimeSettings, senderMissing } from "./settings";

export type {
  BuiltInEmailProviderId,
  EmailRuntimeContext,
  EmailRuntimeSettings,
  SendEmailOptions,
  SentEmail,
} from "./provider";
export { BUILT_IN_EMAIL_PROVIDER_IDS } from "./provider";
export type { EmailBinding } from "./binding";
export { getEmailProviderReadiness, getEmailRuntimeSettings } from "./settings";
export type { EmailProviderReadiness } from "./settings";

/** Email is not set up (no sender address, or no service that can send). */
export const EMAIL_NOT_SET_UP = "No email sender is set up.";

/** No sender can take the message: logged (never its words), and thrown. */
function noEmailSender({ to, subject, html, text }: SendEmailOptions, settings: EmailRuntimeSettings): ProviderError {
  console.warn("[Email] No configured provider available; email was not delivered", {
    providerPreference: settings.provider,
    from: maskEmailForLog(settings.sender),
    to: maskEmailForLog(to),
    subjectLength: subject.length,
    htmlLength: html.length,
    textLength: text?.length ?? 0,
    contentLogged: false,
  });
  return noSender(EMAIL_NOT_SET_UP);
}

/** The senders a message may go through, in order: the merchant's choice, then the other built-in one. */
function providerOrder(settings: EmailRuntimeSettings): string[] {
  if (isAppProviderId(settings.provider)) return [settings.provider, "cloudflare", "resend"];
  return settings.provider === "resend"
    ? ["resend", "cloudflare"]
    : ["cloudflare", "resend"];
}

interface ReadySender { id: string; send(message: EmailMessage): Promise<MessageSent> }

/** A built-in sender with the store's settings, or null while it is not set up. */
function builtInSender(id: BuiltInEmailProviderId, { resendApiKey }: EmailRuntimeSettings, context: EmailRuntimeContext | undefined): ReadySender | null {
  if (id === "resend") return resendApiKey ? { id, send: (message) => sendThrough(id, { apiKey: resendApiKey }, message) } : null;
  const binding = context?.env?.EMAIL;
  return binding ? { id, send: async (message) => (await import("./binding")).send(binding, message) } : null;
}

/** The first sender in order that can send now, or null and whether a saved key that cannot be opened is why. */
async function resolveSender(settings: EmailRuntimeSettings, context: EmailRuntimeContext | undefined): Promise<{ sender: ReadySender | null; unreadableKey: boolean }> {
  const { localMailpitUrl } = settings;
  let unreadableKey = Boolean(settings.resendCredentialError);
  if (localMailpitUrl) return { sender: { id: "mailpit", send: async (message) => (await import("./mailpit")).send(localMailpitUrl, message) }, unreadableKey };
  for (const id of providerOrder(settings)) {
    if (isAppProviderId(id)) {
      const choice = await resolveAppProvider(context?.appProviders, "email", id);
      if (choice.provider) {
        const app = choice.provider;
        const send: ReadySender["send"] = ({ purpose: _purpose, from: { email, name }, ...message }) =>
          app.send({ ...message, from: email, ...(name ? { fromName: name } : {}) }, {});
        return { sender: { id: app.id, send }, unreadableKey };
      }
      unreadableKey ||= choice.unreadableKey === true;
      continue;
    }
    const sender = builtInSender(id as BuiltInEmailProviderId, settings, context);
    if (sender) return { sender, unreadableKey };
  }
  return { sender: null, unreadableKey };
}

/** Sends an email through the merchant's sender (see the file comment). It answers once a sender took it; otherwise it throws a `ProviderError`. */
export async function sendEmail(
  options: SendEmailOptions,
  context?: EmailRuntimeContext,
): Promise<SentEmail> {
  const settings = await getEmailRuntimeSettings(context);
  const { sender, unreadableKey } = await resolveSender(settings, context);
  if (!sender && unreadableKey) throw noSender("", true);
  if (!sender || senderMissing(settings)) throw noEmailSender(options, settings);

  const name = headerName(options.fromName ?? settings.senderName);
  const headers = safeEmailHeaders(options.headers);
  const result = await sender.send({
    purpose: options.purpose,
    to: options.to,
    from: { email: settings.sender, ...(name ? { name } : {}) },
    // An answer to an address nobody reads would be lost.
    ...(settings.replyTo && settings.replyTo !== settings.sender ? { replyTo: settings.replyTo } : {}),
    subject: options.subject,
    html: options.html,
    ...(options.text !== undefined ? { text: options.text } : {}),
    ...(headers ? { headers } : {}),
    ...(options.idempotencyKey ? { idempotencyKey: options.idempotencyKey } : {}),
  });
  console.log(`[Email] Sent via ${sender.id} to ${maskEmailForLog(options.to)}${result.providerRef ? ` (${result.providerRef})` : ""}`);
  return { ...result, provider: sender.id };
}
