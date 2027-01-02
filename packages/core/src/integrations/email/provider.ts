// src/integrations/email/provider.ts
// Email as core asks for it (`sendEmail`), and the settings its sender is
// chosen from. A merchant makes two choices, read per send from the `email`
// document: who sends the store's own email and who its marketing. Each is a
// built-in sender with the store's keys (senders.ts) or an app's (`<plugin
// id>:<provider id>`) through the request's AppProviders; the store's own may
// also be left to the sender the deployment brings (binding.ts).

import type { MessageSent } from "@scalius/shared/plugins/providers";
import type { MessagePurpose, MessageRowId, EmailStarter } from "@scalius/shared/message-purposes";
import type { AppProviders } from "../provider-port";
import type { EmailBinding } from "./binding";
import type { EmailSenderSettings } from "./senders";

export interface SendEmailOptions {
  /** What it is for: whoever sends an email knows, so each has to say. */
  purpose: MessagePurpose;
  /** Who set it off. */
  startedBy: EmailStarter;
  to: string;
  subject: string;
  html: string;
  /** Display name for the sender; defaults to the store name. */
  fromName?: string;
  text?: string;
  /** The same for every try of one message, whose content is then the same too: a service that dedupes refuses a second version under one key. */
  idempotencyKey?: string;
  /**
   * Extra message headers. Only the list headers marketing mail needs
   * (RFC 2369 `List-Unsubscribe`, RFC 8058 `List-Unsubscribe-Post`) pass
   * `safeEmailHeaders`; everything else is dropped.
   */
  headers?: Readonly<Record<string, string | undefined>>;
}

/** A message a sender took. One it did not take is a thrown `ProviderError`. */
export interface SentEmail extends MessageSent {
  /** The sender that took it: a built-in one's or an app provider's id, `included` (the deployment's own) or `mailpit`. */
  provider: string;
}

/** The built-in senders a merchant chooses between (Mailpit is the local development sink, never a choice). */
export const BUILT_IN_EMAIL_PROVIDER_IDS = ["cloudflare", "ses", "resend", "smtp"] as const satisfies ReadonlyArray<keyof EmailSenderSettings>;
export type BuiltInEmailProviderId = (typeof BUILT_IN_EMAIL_PROVIDER_IDS)[number];

/** One of the two choices: the sender's id ("" for none chosen) and the address it writes from ("" for none). */
export interface EmailRow { provider: string; from: string }

export interface EmailRuntimeSettings extends Record<MessageRowId, EmailRow> {
  /** The built-in senders whose keys are complete. */
  senders: Partial<EmailSenderSettings>;
  /** Why a saved key cannot be opened, by sender. */
  unreadableKeys?: Partial<Record<BuiltInEmailProviderId, string>>;
  /** The sender the deployment brings, and the address it writes from: the one the deployment names (`named`), else the store's. */
  included: { from: string; named: boolean } | null;
  /** The store name from Business settings: what recipients see as the sender. */
  senderName?: string;
  /** The store's contact address from Business settings: where answers go. */
  replyTo?: string;
  localMailpitUrl: string | null;
}

export interface EmailRuntimeContext {
  db?: unknown;
  env?: Record<string, unknown> & {
    EMAIL?: EmailBinding;
    /** The address `EMAIL` writes from, where the deployment fixes it: nobody types one then. */
    EMAIL_FROM?: string;
    /** The only key that decrypts stored provider credentials. */
    CREDENTIAL_ENCRYPTION_KEY?: string;
    /** Local development only: route mail to a loopback Mailpit. */
    LOCAL_MAILPIT_URL?: string;
  };
  /** Explicit override of `env.CREDENTIAL_ENCRYPTION_KEY`. */
  encryptionKey?: string;
  settings?: EmailRuntimeSettings;
  /** The app providers a saved choice may name; without them an app choice cannot send. */
  appProviders?: AppProviders;
}

export function maskEmailForLog(value: string | undefined): string {
  if (!value) return "unset";
  const [localPart, domain] = value.split("@");
  if (!localPart || !domain) return "redacted";
  const visible = localPart.length <= 2
    ? localPart[0] ?? "*"
    : `${localPart[0]}${localPart[localPart.length - 1]}`;
  return `${visible}***@${domain}`;
}
