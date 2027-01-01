// src/integrations/email/senders.ts
// The senders that work with keys of the merchant's own. Each is a module of
// its own, loaded with its first message.

import type { MessageSent } from "@scalius/shared/plugins/providers";
import type { CloudflareEmailSettings } from "./cloudflare";
import type { CheckEmailSender, EmailMessage, SendEmailWith } from "./message";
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

interface Sender<Settings> { send: SendEmailWith<Settings>; check: CheckEmailSender<Settings> }

const SENDERS: { [K in keyof EmailSenderSettings]: () => Promise<Sender<EmailSenderSettings[K]>> } = {
  cloudflare: () => import("./cloudflare"),
  ses: () => import("./ses"),
  resend: () => import("./resend"),
  smtp: () => import("./smtp"),
};

export async function sendThrough<K extends keyof EmailSenderSettings>(id: K, settings: EmailSenderSettings[K], message: EmailMessage): Promise<MessageSent> {
  return (await SENDERS[id]()).send(settings, message);
}

export async function askSender<K extends keyof EmailSenderSettings>(id: K, settings: EmailSenderSettings[K], from: string): Promise<{ trial?: boolean }> {
  return (await SENDERS[id]()).check(settings, from);
}
