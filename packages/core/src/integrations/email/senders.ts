// src/integrations/email/senders.ts
// The senders that work with keys of the merchant's own. Each is a module of
// its own, loaded with its first message.

import type { MessageSent } from "@scalius/shared/plugins/providers";
import type { CloudflareEmailSettings } from "./cloudflare";
import type { EmailMessage, SendEmailWith } from "./message";
import type { ResendSettings } from "./resend";
import type { SesSettings } from "./ses";
import type { SmtpServer } from "./smtp";

/** What each needs of the merchant. */
export interface EmailSenderSettings {
  cloudflare: CloudflareEmailSettings;
  ses: SesSettings;
  resend: ResendSettings;
  smtp: SmtpServer;
}

const SENDERS: { [K in keyof EmailSenderSettings]: () => Promise<{ send: SendEmailWith<EmailSenderSettings[K]> }> } = {
  cloudflare: () => import("./cloudflare"),
  ses: () => import("./ses"),
  resend: () => import("./resend"),
  smtp: () => import("./smtp"),
};

export async function sendThrough<K extends keyof EmailSenderSettings>(id: K, settings: EmailSenderSettings[K], message: EmailMessage): Promise<MessageSent> {
  return (await SENDERS[id]()).send(settings, message);
}
