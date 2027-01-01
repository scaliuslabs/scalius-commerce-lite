// src/integrations/email/index.ts
// `sendEmail`: one message of the store through the sender the merchant chose
// for it (`provider.ts`): the store's own email through one, marketing through
// another. That sender takes it or nobody does; a choice that cannot send
// (no key, the app not ready) and a missing address are thrown. Only codes and
// password links have a second way, the deployment's own sender
// (`sendCodeEmail`, modules/notifications/email-under-pause.ts). Local
// development captures everything in Mailpit.
//
// Here the message is finished, so every sender gets the same: the store's
// name as the sender's, and the store's contact address as the one answers go
// to.

import { emailRowOf, type EmailPurpose, type EmailRowId } from "@scalius/shared/email-purposes";
import type { MessageSent, ProviderError } from "@scalius/shared/plugins/providers";
import type { Database } from "@scalius/database/client";
import { INCLUDED_SENDER, isAppProviderId, noSender, resolveAppProvider } from "../provider-port";
import { EmailFailure, headerName, safeEmailHeaders, type EmailMessage } from "./message";
import { noteEmailTrial } from "./proof";
import {
  maskEmailForLog,
  type BuiltInEmailProviderId,
  type EmailRuntimeContext,
  type EmailRuntimeSettings,
  type SendEmailOptions,
  type SentEmail,
} from "./provider";
import { askSender, sendThrough } from "./senders";
import { getEmailRuntimeSettings } from "./settings";

export type {
  BuiltInEmailProviderId,
  EmailRuntimeContext,
  EmailRuntimeSettings,
  SendEmailOptions,
  SentEmail,
} from "./provider";
export type { EmailBinding } from "./binding";
export { EMAIL_PROBLEMS, EmailFailure, type EmailProblem } from "./message";
export { emailRuntimeOf, getEmailProviderReadiness, getEmailRuntimeSettings } from "./settings";
export type { EmailProviderReadiness } from "./settings";
export { forgetEmailProofs, keepEmailProof, readEmailProofs, type EmailProof } from "./proof";

/** Email is not set up (no sender address, or no service that can send). */
export const EMAIL_NOT_SET_UP = "No email sender is set up.";

/** Signs what Mailpit captures of a local store without an address. */
const LOCAL_FROM = "noreply@example.com";

/** No sender can take the message: logged (never its words), and thrown. */
function noEmailSender({ purpose, to, subject, html, text }: SendEmailOptions, settings: EmailRuntimeSettings): ProviderError {
  const { provider, from } = settings[emailRowOf(purpose)];
  console.warn("[Email] No configured provider available; email was not delivered", {
    purpose,
    providerPreference: provider,
    from: maskEmailForLog(from),
    to: maskEmailForLog(to),
    subjectLength: subject.length,
    htmlLength: html.length,
    textLength: text?.length ?? 0,
    contentLogged: false,
  });
  return noSender(EMAIL_NOT_SET_UP);
}

interface ReadySender { id: string; from: string; send(message: EmailMessage): Promise<MessageSent> }

/** The deployment's own sender, or null without one. */
function includedSender({ included }: EmailRuntimeSettings, context: EmailRuntimeContext | undefined): ReadySender | null {
  const binding = context?.env?.EMAIL;
  return binding && included ? { id: INCLUDED_SENDER, from: included.from, send: async (message) => (await import("./binding")).send(binding, message) } : null;
}

/** The sender a row's email goes through, or null and whether a saved key that cannot be opened is why. */
async function chosenSender(settings: EmailRuntimeSettings, row: EmailRowId, context: EmailRuntimeContext | undefined): Promise<{ sender: ReadySender | null; unreadableKey: boolean }> {
  const { localMailpitUrl } = settings;
  const { provider, from } = settings[row];
  const ready = (sender: ReadySender | null) => ({ sender, unreadableKey: false });
  if (localMailpitUrl) return ready({ id: "mailpit", from: from || LOCAL_FROM, send: async (message) => (await import("./mailpit")).send(localMailpitUrl, message) });
  if (!provider) return ready(row === "store" ? includedSender(settings, context) : null);
  if (isAppProviderId(provider)) {
    const choice = await resolveAppProvider(context?.appProviders, "email", provider);
    if (!choice.provider) return { sender: null, unreadableKey: choice.unreadableKey === true };
    const app = choice.provider;
    return ready({
      id: app.id,
      from,
      send: ({ purpose: _purpose, startedBy: _startedBy, from: { email, name }, ...message }) => app.send({ ...message, from: email, ...(name ? { fromName: name } : {}) }, {}),
    });
  }
  const id = provider as BuiltInEmailProviderId;
  const keys = settings.senders[id];
  return keys
    ? ready({ id, from, send: (message) => sendThrough(id, keys, message) })
    : { sender: null, unreadableKey: Boolean(settings.unreadableKeys?.[id]) };
}

async function deliver(sender: ReadySender, options: SendEmailOptions, settings: EmailRuntimeSettings): Promise<SentEmail> {
  const name = headerName(options.fromName ?? settings.senderName);
  const headers = safeEmailHeaders(options.headers);
  const result = await sender.send({
    purpose: options.purpose,
    startedBy: options.startedBy,
    to: options.to,
    from: { email: sender.from, ...(name ? { name } : {}) },
    // An answer to an address nobody reads would be lost.
    ...(settings.replyTo && settings.replyTo !== sender.from ? { replyTo: settings.replyTo } : {}),
    subject: options.subject,
    html: options.html,
    ...(options.text !== undefined ? { text: options.text } : {}),
    ...(headers ? { headers } : {}),
    ...(options.idempotencyKey ? { idempotencyKey: options.idempotencyKey } : {}),
  });
  console.log(`[Email] Sent via ${sender.id} to ${maskEmailForLog(options.to)}${result.providerRef ? ` (${result.providerRef})` : ""}`);
  return { ...result, provider: sender.id };
}

/** Sends an email through the sender chosen for it (see the file comment). It answers once it was taken; otherwise it throws a `ProviderError`. */
export async function sendChosen(options: SendEmailOptions, context?: EmailRuntimeContext): Promise<SentEmail> {
  const settings = await getEmailRuntimeSettings(context);
  const row = emailRowOf(options.purpose);
  const { sender, unreadableKey } = await chosenSender(settings, row, context);
  if (!sender && unreadableKey) throw noSender("", true);
  if (!sender?.from) throw noEmailSender(options, settings);
  try {
    return await deliver(sender, options, settings);
  } catch (error: unknown) {
    // Only a real message shows it for a service that does not say it when asked.
    if (error instanceof EmailFailure && error.problem === "trial" && context?.db) await noteEmailTrial(context.db as Database, row, settings[row]);
    throw error;
  }
}

/** Every email but a code, which waits for nobody: that is `sendCodeEmail`'s (modules/notifications/email-under-pause.ts). */
export const sendEmail = (options: SendEmailOptions & { purpose: Exclude<EmailPurpose, "code"> }, context?: EmailRuntimeContext): Promise<SentEmail> => sendChosen(options, context);

/** A code through the deployment's own sender; null where it brings none, or the store chose no other. */
export async function sendIncluded(options: SendEmailOptions & { purpose: "code" }, context?: EmailRuntimeContext): Promise<SentEmail | null> {
  const settings = await getEmailRuntimeSettings(context);
  const sender = settings.store.provider ? includedSender(settings, context) : null;
  return sender?.from ? deliver(sender, options, settings) : null;
}

/** Whether a sign-in code can go out by email: through the chosen sender, or the deployment's own. */
export async function codesCanGo(context: EmailRuntimeContext): Promise<boolean> {
  const settings = await getEmailRuntimeSettings(context);
  const { sender } = await chosenSender(settings, "store", context);
  return Boolean(sender?.from || settings.included?.from);
}

/**
 * Asks a row's built-in sender whether its keys may send from its address, and
 * sends nothing; throws the `EmailFailure`. Null for one that is not asked
 * here: without keys, the deployment's own, an app's.
 */
export async function checkEmailSender(settings: EmailRuntimeSettings, row: EmailRowId): Promise<{ trial?: boolean } | null> {
  const { provider, from } = settings[row];
  const id = provider as BuiltInEmailProviderId;
  const keys = settings.senders[id];
  return keys && from ? askSender(id, keys, from) : null;
}
