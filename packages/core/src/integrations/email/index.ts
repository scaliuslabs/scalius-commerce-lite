// src/integrations/email/index.ts
// `sendEmail`: one message through the email port. The sender is the
// merchant's choice (the `email` document), read per send: a built-in one
// with the store's settings, or an app provider through the context's
// AppProviders, asked only when the choice names an app. While the chosen
// sender cannot send (not configured, the app not ready), the other built-in
// one takes the message when it can; with none, or with no sender address set,
// nothing is delivered and `sendEmail` throws. Local development captures
// everything in Mailpit.

import type { ProviderError } from "@scalius/shared/plugins/providers";
import { bindProvider, isAppProviderId, noSender, resolveAppProvider } from "../provider-port";
import { cloudflareEmail } from "./cloudflare";
import { mailpitEmail } from "./mailpit";
import {
  maskEmailForLog,
  resolveSender,
  safeEmailHeaders,
  type BuiltInEmailProviderId,
  type EmailAdapter,
  type EmailProvider,
  type EmailRuntimeContext,
  type EmailRuntimeSettings,
  type SendEmailOptions,
  type SentEmail,
} from "./provider";
import { resendEmail } from "./resend";
import { getEmailRuntimeSettings, senderMissing } from "./settings";

export type {
  BuiltInEmailProviderId,
  CloudflareEmailBinding,
  EmailAdapter,
  EmailAdapterSettings,
  EmailProvider,
  EmailRuntimeContext,
  EmailRuntimeSettings,
  SendEmailOptions,
  SentEmail,
} from "./provider";
export { BUILT_IN_EMAIL_PROVIDER_IDS } from "./provider";
export { cloudflareEmail } from "./cloudflare";
export { mailpitEmail } from "./mailpit";
export { resendEmail } from "./resend";
export { getEmailProviderReadiness, getEmailRuntimeSettings,  } from "./settings";
export type { EmailProviderReadiness } from "./settings";

const BUILT_IN_EMAIL_ADAPTERS: Record<BuiltInEmailProviderId, EmailAdapter> = {
  cloudflare: cloudflareEmail,
  resend: resendEmail,
};

/** Email is not set up (no sender address, or no service that can send). */
export const EMAIL_NOT_SET_UP = "No email sender is set up.";

/** No sender can take the message: logged (never its words), and thrown. */
function noEmailSender({ to, subject, html, from, text }: SendEmailOptions, settings: EmailRuntimeSettings): ProviderError {
  console.warn("[Email] No configured provider available; email was not delivered", {
    providerPreference: settings.provider,
    from: maskEmailForLog(from || settings.sender),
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

/** The first sender in order that can send now, or null and whether a saved key that cannot be opened is why. */
async function resolveEmailProvider(
  settings: EmailRuntimeSettings,
  context: EmailRuntimeContext | undefined,
): Promise<{ provider: EmailProvider | null; unreadableKey: boolean }> {
  let unreadableKey = Boolean(settings.resendCredentialError);
  const adapterSettings = { runtime: settings, binding: context?.env?.EMAIL };
  if (settings.localMailpitUrl) return { provider: bindProvider("email", mailpitEmail, adapterSettings), unreadableKey };
  for (const id of providerOrder(settings)) {
    if (isAppProviderId(id)) {
      const choice = await resolveAppProvider(context?.appProviders, "email", id);
      if (choice.provider) return { provider: choice.provider, unreadableKey };
      unreadableKey ||= choice.unreadableKey === true;
      continue;
    }
    const adapter = BUILT_IN_EMAIL_ADAPTERS[id as BuiltInEmailProviderId];
    if (adapter?.configured(adapterSettings)) return { provider: bindProvider("email", adapter, adapterSettings), unreadableKey };
  }
  return { provider: null, unreadableKey };
}

/** Sends an email through the merchant's sender (see the file comment). It answers once a sender took it; otherwise it throws a `ProviderError`. */
export async function sendEmail(
  options: SendEmailOptions,
  context?: EmailRuntimeContext,
): Promise<SentEmail> {
  const settings = await getEmailRuntimeSettings(context);
  const { provider, unreadableKey } = await resolveEmailProvider(settings, context);
  if (!provider && unreadableKey) throw noSender("", true);
  if (!provider || senderMissing(settings)) throw noEmailSender(options, settings);

  // Every sender gets the store's sender address and name, resolved once.
  const sender = resolveSender(options, settings);
  const headers = safeEmailHeaders(options.headers);
  const result = await provider.send({
    to: options.to,
    subject: options.subject,
    html: options.html,
    ...(options.text !== undefined ? { text: options.text } : {}),
    from: sender.email,
    ...(sender.name ? { fromName: sender.name } : {}),
    ...(headers ? { headers } : {}),
    ...(options.idempotencyKey ? { idempotencyKey: options.idempotencyKey } : {}),
  }, {});
  return { ...result, provider: provider.id };
}
