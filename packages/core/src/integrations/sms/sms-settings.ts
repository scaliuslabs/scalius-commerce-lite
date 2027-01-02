// src/integrations/sms/sms-settings.ts
// The merchant's two SMS gateway choices (the `sms` settings document), each
// resolved to one SMS port: one for the store's own messages (codes, orders,
// replies), one for marketing, so a campaign neither spends the balance codes
// need nor stops them. Marketing without a choice is sent by nobody, never by
// the store's own gateway. Every gateway is an app provider
// (`<plugin id>:<provider id>`) reached through the request's AppProviders; its
// keys live in the app's own settings, encrypted.
//
// SECURITY: nothing here decrypts or logs a credential. Dispatch reads the
// authoritative document for every send, so a changed choice is never stale.

import {
  readiness,
  readinessIssue,
  type Readiness,
} from "@scalius/shared/readiness";
import { messageRowOf, type MessagePurpose, type MessageRowId } from "@scalius/shared/message-purposes";
import type { Database } from "@scalius/database/client";
import { ValidationError } from "@scalius/core/errors";
import { smsDocument, type SmsSettings } from "../../modules/settings";
import { isAppProviderId, resolveAppProvider, type AppProviders, type BoundProvider } from "../provider-port";
import type { SmsSender } from "./port";

/** A choice the SMS settings can save: an app provider id. */
export function isSmsProviderChoice(id: string): boolean {
  return isAppProviderId(id);
}

export interface SmsSettingsData {
  /** An app provider's `<plugin id>:<provider id>`, or null when none is chosen. */
  activeProvider: string | null;
  activeProviderConfigured: boolean;
  activeProviderError: string | null;
  /** Who sends marketing, by the same ids; null sends none. */
  marketingProvider: string | null;
  marketingProviderConfigured: boolean;
  marketingProviderError: string | null;
  /** The SMS document revision a save must send back as `expectedRevision`. */
  revision: number;
}

/** Stable issue code for SMS provider setup. */
export const SMS_READINESS_CODE = "missing_sms_provider_credentials";

/**
 * The shared readiness vocabulary plus the typed extra callers need: which
 * provider the merchant selected.
 */
export interface SmsProviderReadiness extends Readiness {
  activeProvider: string | null;
  /** Its saved key cannot be opened any more. */
  unreadableKey?: boolean;
}

interface ResolvedSms {
  activeProvider: string | null;
  provider: BoundProvider<"sms"> | null;
  error: string | null;
  unreadableKey?: boolean;
}

/** A saved choice as one SMS port, or why it cannot send. */
async function resolveSmsProvider(settings: SmsSettings, apps: AppProviders | undefined, row: MessageRowId): Promise<ResolvedSms> {
  const activeProvider = (row === "marketing" ? settings.marketingProvider : settings.activeProvider).trim() || null;
  if (!activeProvider) return { activeProvider: null, provider: null, error: "No active SMS provider selected" };
  if (!isAppProviderId(activeProvider)) return { activeProvider: null, provider: null, error: `Unsupported SMS provider "${activeProvider}"` };
  const choice = await resolveAppProvider(apps, "sms", activeProvider);
  return { activeProvider, provider: choice.provider, error: choice.issue, ...(choice.provider ? {} : { unreadableKey: choice.unreadableKey }) };
}

export async function getSmsProviderReadiness(
  db: Database,
  _encryptionKey?: string,
  apps?: AppProviders,
  row: MessageRowId = "store",
): Promise<SmsProviderReadiness> {
  const resolved = await resolveSmsProvider(await smsDocument.read(db), apps, row);
  const value = resolved.provider
    ? readiness.ready()
    : readiness.incomplete([readinessIssue(
        SMS_READINESS_CODE,
        resolved.error ?? "Configure an SMS provider before sending SMS messages.",
      )]);
  return { ...value, activeProvider: resolved.activeProvider, ...(resolved.unreadableKey ? { unreadableKey: true } : {}) };
}

/** The saved choices and whether each can send now. */
export async function getSmsSettings(
  db: Database,
  _encryptionKey?: string,
  apps?: AppProviders,
): Promise<SmsSettingsData> {
  const { value, revision } = await smsDocument.readDetailed(db);
  const store = await resolveSmsProvider(value, apps, "store");
  const marketing = value.marketingProvider === value.activeProvider ? store : await resolveSmsProvider(value, apps, "marketing");
  return {
    activeProvider: store.activeProvider,
    activeProviderConfigured: Boolean(store.provider),
    activeProviderError: store.error,
    marketingProvider: marketing.activeProvider,
    marketingProviderConfigured: Boolean(marketing.provider),
    marketingProviderError: marketing.activeProvider ? marketing.error : null,
    revision,
  };
}

/** `marketingProvider`: "" sends no marketing. */
export type SmsSettingsInput = Partial<SmsSettings>;

/**
 * Saves the gateway choices; the caller checks that an installed app declares
 * them. A gateway's keys are the app's settings.
 */
export async function saveSmsSettings(
  db: Database,
  data: SmsSettingsInput,
  _encryptionKey?: string,
  /** The revision the editor loaded; a stale one is a 409 conflict. */
  options: { expectedRevision?: number } = {},
): Promise<{ revision: number }> {
  const patch = Object.fromEntries(Object.entries(data).filter(([, id]) => id !== undefined)) as SmsSettingsInput;
  if (Object.values(patch).some((id) => id && !isSmsProviderChoice(id))) throw new ValidationError("Unsupported SMS provider.");
  const { revision } = await smsDocument.write(db, patch, {}, options);
  return { revision };
}

/**
 * The SMS provider a message for this purpose goes through, or null (never a
 * throw) when the saved choice cannot send: no choice, an app that is not
 * installed, active and set up, or no app lookup here. Nothing is sent then.
 */
export async function getActiveSmsProvider(
  db: Database,
  purpose: MessagePurpose,
  apps?: AppProviders,
): Promise<SmsSender | null> {
  const { provider, activeProvider, error } = await resolveSmsProvider(await smsDocument.read(db), apps, messageRowOf(purpose));
  if (!provider) {
    if (activeProvider) console.error(`[SMS] Provider "${activeProvider}" is not ready: ${error}`);
    return null;
  }
  return { id: provider.id, label: provider.label, send: (message) => provider.send({ purpose, ...message }, {}) };
}
