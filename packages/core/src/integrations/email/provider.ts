// src/integrations/email/provider.ts
// Email as core asks for it (`sendEmail`), and the settings its sender is
// chosen from: the deployment's own (binding.ts), Resend with the store's key
// (senders.ts), or an app's (`<plugin id>:<provider id>`) through the
// request's AppProviders. The choice is the `email` document's `provider`,
// read per send.

import type { MessageSent } from "@scalius/shared/plugins/providers";
import type { EmailPurpose } from "@scalius/shared/email-purposes";
import type { AppProviders } from "../provider-port";
import type { EmailBinding } from "./binding";

export interface SendEmailOptions {
  /** What it is for: whoever sends an email knows, so each has to say. */
  purpose: EmailPurpose;
  to: string;
  subject: string;
  html: string;
  /** Display name for the sender; defaults to the store name. */
  fromName?: string;
  text?: string;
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
  /** The sender that took it: `cloudflare`, `resend`, `mailpit` or an app provider id. */
  provider: string;
}

/** The built-in senders a merchant chooses between (Mailpit is the local development sink, never a choice). */
export const BUILT_IN_EMAIL_PROVIDER_IDS = ["cloudflare", "resend"] as const;
export type BuiltInEmailProviderId = (typeof BUILT_IN_EMAIL_PROVIDER_IDS)[number];

export interface EmailRuntimeSettings {
  /** The merchant's choice: a built-in sender or an app provider's `<plugin id>:<provider id>`. */
  provider: string;
  sender: string;
  /** The store name from Business settings: what recipients see as the sender. */
  senderName?: string;
  /** The store's contact address from Business settings: where answers go. */
  replyTo?: string;
  senderConfigured: boolean;
  resendApiKey: string | null;
  hasResendApiKey: boolean;
  cloudflareBindingConfigured: boolean;
  localMailpitUrl: string | null;
  resendCredentialError?: string | null;
}

export interface EmailRuntimeContext {
  db?: unknown;
  env?: Record<string, unknown> & {
    EMAIL?: EmailBinding;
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
