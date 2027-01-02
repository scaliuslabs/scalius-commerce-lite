// src/integrations/email/settings.ts
// The email document as a send reads it, and whether the store can send.

import { isEmailAddress } from "@scalius/shared/text-scan";
import type { Database } from "@scalius/database/client";
import { businessDocument, emailDocument, storeDisplayName, type EmailSettings } from "../../modules/settings";
import { platformDocument } from "../../modules/platform";
import { readSettingsDocuments } from "../../settings-store";
import {
  readiness,
  readinessIssue,
  type Readiness,
  type ReadinessIssue,
} from "@scalius/shared/readiness";
import type { MessageRowId } from "@scalius/shared/message-purposes";
import { INCLUDED_SENDER, isAppProviderId, resolveAppProvider } from "../provider-port";
import type { BuiltInEmailProviderId, EmailRuntimeContext, EmailRuntimeSettings } from "./provider";

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

/** Stable issue codes for email delivery setup. */
export const EMAIL_READINESS_CODES = {
  missingSender: "missing_email_sender",
  missingProvider: "missing_email_provider_credentials",
} as const;

/** The shared readiness vocabulary plus the sender it is about. */
export interface EmailProviderReadiness extends Readiness {
  /** The sender's id: `included`, a built-in one's or an app provider's, or `mailpit` in local development. */
  provider: string;
}

export function resolveLocalMailpitUrl(value: unknown): string | null {
  if (typeof value !== "string" || !value.trim()) return null;
  try {
    const url = new URL(value.trim());
    if (
      url.protocol !== "http:"
      || !LOOPBACK_HOSTS.has(url.hostname)
      || url.username
      || url.password
      || (url.pathname !== "/" && url.pathname !== "")
      || url.search
      || url.hash
    ) return null;
    return url.origin;
  } catch {
    return null;
  }
}

function encryptionKeyFromContext(context?: EmailRuntimeContext): string | undefined {
  return context?.encryptionKey
    ?? context?.env?.CREDENTIAL_ENCRYPTION_KEY;
}

async function resolveDb(context?: EmailRuntimeContext): Promise<Database> {
  if (context?.db) return context.db as Database;
  const { getDb } = await import("@scalius/database/client");
  return getDb(context?.env);
}

const address = (value: unknown): string => {
  const trimmed = typeof value === "string" ? value.trim() : "";
  return isEmailAddress(trimmed) ? trimmed : "";
};

/** The email document as a send reads it, beside what the deployment itself brings. */
export function emailRuntimeOf(
  saved: EmailSettings,
  env: EmailRuntimeContext["env"],
  secretErrors: Partial<Record<keyof EmailSettings, string>> = {},
): EmailRuntimeSettings {
  const s = saved;
  const own = address(s.sender);
  const named = address(env?.EMAIL_FROM);
  const included = env?.EMAIL ? { from: named || own, named: named !== "" } : null;
  return {
    store: { provider: s.provider, from: s.provider === "" && included ? included.from : own },
    marketing: { provider: s.marketingProvider, from: address(s.marketingSender) || own },
    senders: {
      ...(s.cloudflareAccountId && s.cloudflareApiToken ? { cloudflare: { accountId: s.cloudflareAccountId, apiToken: s.cloudflareApiToken } } : {}),
      ...(s.sesRegion && s.sesAccessKeyId && s.sesSecretAccessKey ? { ses: { region: s.sesRegion, accessKeyId: s.sesAccessKeyId, secretAccessKey: s.sesSecretAccessKey } } : {}),
      ...(s.resendApiKey ? { resend: { apiKey: s.resendApiKey } } : {}),
      ...(s.smtpHost && s.smtpUser && s.smtpPassword ? { smtp: { host: s.smtpHost, port: s.smtpPort, user: s.smtpUser, password: s.smtpPassword } } : {}),
    },
    unreadableKeys: { cloudflare: secretErrors.cloudflareApiToken, ses: secretErrors.sesSecretAccessKey, resend: secretErrors.resendApiKey, smtp: secretErrors.smtpPassword },
    included,
    localMailpitUrl: resolveLocalMailpitUrl(env?.LOCAL_MAILPIT_URL),
  };
}

export async function getEmailRuntimeSettings(
  context?: EmailRuntimeContext,
): Promise<EmailRuntimeSettings> {
  if (context?.settings) return context.settings;

  try {
    const db = await resolveDb(context);
    // One read for the email document and the store's display name and contact address
    // (none on a dispatch's scoped handle that already read them).
    const rows = await readSettingsDocuments(db, [emailDocument, businessDocument, platformDocument]);
    const ctx = { encryptionKey: encryptionKeyFromContext(context) };
    const [stored, business, platform] = await Promise.all([
      emailDocument.fromRows(rows, ctx),
      businessDocument.fromRows(rows, ctx),
      platformDocument.fromRows(rows, ctx),
    ]);
    return {
      ...emailRuntimeOf(stored.value, context?.env, stored.secretErrors),
      senderName: storeDisplayName(business.value, platform.value.storefrontUrl) ?? "",
      replyTo: address(business.value.email) || undefined,
    };
  } catch (error: unknown) {
    console.error("[Email] Failed to load email settings from DB:", error);
    // Whom the merchant chose is unknown, so nobody is asked.
    return { ...emailRuntimeOf(emailDocument.defaults, { LOCAL_MAILPIT_URL: context?.env?.LOCAL_MAILPIT_URL }) };
  }
}

/** Why a row's sender cannot send, or null when it can. An app is asked through the context's AppProviders. */
async function providerIssue(
  settings: EmailRuntimeSettings,
  row: MessageRowId,
  context: EmailRuntimeContext | undefined,
): Promise<string | null> {
  const { provider } = settings[row];
  if (isAppProviderId(provider)) return (await resolveAppProvider(context?.appProviders, "email", provider)).issue;
  if (!provider) {
    if (row === "marketing") return "No service for marketing email is chosen.";
    return settings.included ? null : "No email service is chosen.";
  }
  const id = provider as BuiltInEmailProviderId;
  return settings.senders[id] ? null : settings.unreadableKeys?.[id] ?? "The chosen email service still needs its keys.";
}

/** Whether the store can send its own email now (or its marketing): through the sender the merchant chose, and no other. */
export async function getEmailProviderReadiness(
  context?: EmailRuntimeContext,
  row: MessageRowId = "store",
): Promise<EmailProviderReadiness> {
  const settings = await getEmailRuntimeSettings(context);
  // A fresh local store can deliver email, sign-in codes included, before the
  // merchant sets anything.
  if (settings.localMailpitUrl) return { ...readiness.ready(), provider: "mailpit" };
  const issues: ReadinessIssue[] = [];
  const { provider, from } = settings[row];
  const issue = await providerIssue(settings, row, context);
  if (!from && (provider || row === "store")) {
    issues.push(readinessIssue(
      EMAIL_READINESS_CODES.missingSender,
      "Sender email is required before enabling email delivery.",
    ));
  }
  if (issue) issues.push(readinessIssue(EMAIL_READINESS_CODES.missingProvider, issue));
  return { ...readiness.from(issues), provider: provider || INCLUDED_SENDER };
}
