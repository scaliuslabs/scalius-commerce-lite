// What becomes of an app's service the store has chosen (a payment method, the
// SMS, e-mail or WhatsApp sender) when it does not accept its keys.
//
// It leaves the place where buyers meet it, and the merchant reads which one
// and why; `putServiceToUse` brings it back in one press. Two silences leave a
// service where it is, because no answer says nothing about its keys:
//
//   - it accepted exactly these keys before;
//   - nothing else can send the codes this store's buyers sign in with.
//     Without it nobody could sign in until somebody notices; with it codes go
//     out again the moment it answers, and a refusal of the first one pauses
//     it and tells staff (background/otp.ts).
//
// A sender that leaves is followed by another of the store's senders when one
// accepts its keys now.

import type { Database } from "@scalius/database/client";
import { checkEmailSender, getEmailRuntimeSettings, type BuiltInEmailProviderId } from "@scalius/core/integrations/email";
import { INCLUDED_SENDER } from "@scalius/core/integrations/provider-port";
import { checkWhatsAppSender } from "@scalius/core/integrations/service-check";
import { getWhatsAppCloudApiSettings } from "@scalius/core/integrations/whatsapp";
import { buildClearNotificationProviderBlocksStatements, EMAIL_PAUSE } from "@scalius/core/modules/notifications";
import { listPluginInstallations, type PluginInstallation } from "@scalius/core/modules/plugins";
import { customerAuthDocument, emailDocument, paymentMethodsDocument, smsDocument, whatsappDocument } from "@scalius/core/modules/settings";
import { SettingsRevisionConflictError } from "@scalius/core/settings-store";
import { appTextIn } from "@scalius/shared/plugins/reader-text";
import { qualifiedProviderId } from "@scalius/shared/plugins/providers/kinds";
import {
  providerOffersConnectionTest,
  providerSetup,
  recordProviderConnectionTest,
  requireAnsweringProvider,
  testProviderConnection,
  type ProviderConnectionTest,
} from "./provider-connection";
import type { AppProviderRuntime } from "./providers/runtime";
import type { ServiceAnswer } from "../schemas/service-answers";

export type Declaration = PluginInstallation["manifest"]["providers"][number];

/** The kinds of service the store chooses for its buyers. */
const CHOSEN_KINDS = ["payment", "sms", "email", "messaging"] as const;
export type ChosenKind = (typeof CHOSEN_KINDS)[number];
type SenderKind = Exclude<ChosenKind, "payment">;

export const isChosenKind = (kind: string): kind is ChosenKind => (CHOSEN_KINDS as readonly string[]).includes(kind);

/** Whether the store can choose this service for its buyers: of the chat apps, one that sends on WhatsApp. */
export const canBeChosen = (declaration: Declaration): boolean =>
  isChosenKind(declaration.kind) && (declaration.kind !== "messaging" || (declaration as { channels?: readonly string[] }).channels?.includes("whatsapp") === true);

export interface Services {
  db: Database;
  runtime: AppProviderRuntime;
  installation: PluginInstallation;
  encryptionKey: string | undefined;
}

const ATTEMPTS = 3;

/** Retries a read-modify-write on a settings document that moved meanwhile. */
async function withRevisionRetry(work: () => Promise<void>): Promise<void> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      await work();
      return;
    } catch (error) {
      if (!(error instanceof SettingsRevisionConflictError) || attempt >= ATTEMPTS) throw error;
    }
  }
}

/** Adds and takes away checkout's payment methods; cash on delivery is what is left when none is. */
export async function changePaymentMethods(db: Database, add: readonly string[], drop: ReadonlySet<string>): Promise<void> {
  if (add.length === 0 && drop.size === 0) return;
  await withRevisionRetry(async () => {
    const stored = await paymentMethodsDocument.readDetailed(db, undefined, { skipCache: true });
    if (stored.invalid) return;
    // Never saved: cash on delivery is the implied method, and stays.
    const current = stored.value.enabledMethods ?? ["cod"];
    const kept = current.filter((method) => !drop.has(method));
    const next = [...kept, ...add.filter((method) => !current.includes(method))];
    if (next.length === current.length && next.every((method, index) => method === current[index])) return;
    await paymentMethodsDocument.write(db, { enabledMethods: next.length > 0 ? next : ["cod"] }, undefined, { expectedRevision: stored.revision });
  });
}

/** Where each sender is chosen and the code channel it serves. The empty choice names no app: for email the deployment's own sender, for WhatsApp Meta itself. */
const SENDERS = {
  sms: {
    channel: "sms",
    read: async (db: Database) => smsDocument.readDetailed(db, undefined, { skipCache: true }).then(({ value, revision }) => ({ id: value.activeProvider.trim(), revision })),
    write: (services: Pick<Services, "db" | "encryptionKey">, id: string, expectedRevision: number) =>
      smsDocument.write(services.db, { activeProvider: id }, undefined, { expectedRevision, after: buildClearNotificationProviderBlocksStatements(services.db, { channel: "sms" }) }),
  },
  email: {
    channel: "email",
    read: async (db: Database) => emailDocument.readDetailed(db, undefined, { skipCache: true }).then(({ value, revision }) => ({ id: value.provider, revision })),
    write: ({ db, encryptionKey }: Pick<Services, "db" | "encryptionKey">, id: string, expectedRevision: number) =>
      emailDocument.write(db, { provider: id }, { encryptionKey }, { expectedRevision, after: buildClearNotificationProviderBlocksStatements(db, { channel: "email" }) }),
  },
  messaging: {
    channel: "whatsapp",
    read: async (db: Database) => whatsappDocument.readDetailed(db, undefined, { skipCache: true }).then(({ value, revision }) => ({ id: value.provider.trim(), revision })),
    write: ({ db, encryptionKey }: Pick<Services, "db" | "encryptionKey">, id: string, expectedRevision: number) =>
      whatsappDocument.write(db, { provider: id }, { encryptionKey }, { expectedRevision, after: buildClearNotificationProviderBlocksStatements(db, { channel: "whatsapp" }) }),
  },
} as const;

/** Moves a sender's place to another; given `from`, only while it still holds the place. */
async function chooseSender(services: Pick<Services, "db" | "encryptionKey">, kind: SenderKind, to: string, from?: string): Promise<void> {
  const place = SENDERS[kind];
  await withRevisionRetry(async () => {
    const stored = await place.read(services.db);
    if (stored.id === to || (from !== undefined && stored.id !== from)) return;
    await place.write(services, to, stored.revision);
  });
}

/** Takes an app's email or SMS service out of the choice for marketing; whether it sends the store's own messages too. */
async function leaveMarketing({ db, encryptionKey }: Pick<Services, "db" | "encryptionKey">, kind: "email" | "sms", id: string): Promise<boolean> {
  await withRevisionRetry(async () => {
    if (kind === "sms") {
      const { value, revision } = await smsDocument.readDetailed(db, undefined, { skipCache: true });
      if (value.marketingProvider === id) await smsDocument.write(db, { marketingProvider: "" }, undefined, { expectedRevision: revision });
      return;
    }
    const { value, revision } = await emailDocument.readDetailed(db, undefined, { skipCache: true });
    if (value.marketingProvider !== id) return;
    await emailDocument.write(db, { marketingProvider: "" }, { encryptionKey }, { expectedRevision: revision, after: buildClearNotificationProviderBlocksStatements(db, { channel: "email", provider: EMAIL_PAUSE.marketing }) });
  });
  return (await SENDERS[kind].read(db)).id === id;
}

/** A service asked with its keys; an app that broke while it was asked gave no answer about them. */
export async function askService(runtime: AppProviderRuntime, installation: PluginInstallation, declaration: Declaration): Promise<ProviderConnectionTest> {
  try {
    return await testProviderConnection(runtime, installation, declaration);
  } catch (error) {
    console.warn(`[Apps] ${installation.pluginId}: ${declaration.id} could not be asked (${error instanceof Error ? error.name : "error"}).`);
    return { ok: false, message: "", timedOut: true };
  }
}

const BUILT_IN_NAMES: Record<BuiltInEmailProviderId, string> = { cloudflare: "Cloudflare", ses: "Amazon SES", resend: "Resend", smtp: "SMTP" };

/** Another sender of the store that accepts its keys now: a built-in one (for email else the deployment's own), or an SMS service of any running app. */
async function standInFor({ db, runtime, encryptionKey }: Services, kind: SenderKind, leaving: string): Promise<{ id: string; name: string } | null> {
  if (kind === "email") {
    const settings = await getEmailRuntimeSettings({ db, env: runtime.env as never, encryptionKey });
    for (const id of Object.keys(settings.senders) as BuiltInEmailProviderId[]) {
      const asked = { ...settings, store: { ...settings.store, provider: id } };
      if (await checkEmailSender(asked, "store").catch(() => null)) return { id, name: BUILT_IN_NAMES[id] };
    }
    return settings.included?.from ? { id: "", name: INCLUDED_SENDER } : null;
  }
  if (kind === "messaging") {
    const { accessToken, phoneNumberId } = await getWhatsAppCloudApiSettings(db, encryptionKey);
    return accessToken && phoneNumberId && (await checkWhatsAppSender({ accessToken, phoneNumberId })).ok ? { id: "", name: "WhatsApp Cloud API" } : null;
  }
  for (const installation of await listPluginInstallations(db)) {
    if (installation.status !== "active") continue;
    for (const declaration of installation.manifest.providers) {
      const id = qualifiedProviderId(installation.pluginId, declaration.id);
      if (declaration.kind !== "sms" || id === leaving || !(await providerSetup(runtime, installation, declaration, encryptionKey)).ready) continue;
      if (providerOffersConnectionTest(declaration)) {
        const result = await askService(runtime, installation, declaration);
        await recordProviderConnectionTest(db, installation, declaration, result);
        if (!result.ok) continue;
      }
      return { id, name: declaration.name };
    }
  }
  return null;
}

/**
 * Settles a chosen service that did not accept its keys (see the file's head)
 * and says what became of it. `accepted`: it took exactly these keys before.
 */
export async function settleService(services: Services, declaration: Declaration, result: ProviderConnectionTest, accepted: boolean): Promise<ServiceAnswer> {
  const { db, runtime, installation } = services;
  const kind = declaration.kind as ChosenKind;
  const id = qualifiedProviderId(installation.pluginId, declaration.id);
  const silent = result.timedOut === true;
  const answer = { id, name: declaration.name, kind, silent, reason: silent ? "" : appTextIn(result.message, runtime.language ?? null), standIn: null, signInCodes: false };
  if (silent && accepted) return { ...answer, state: "accepted_before" };
  if (kind === "payment") {
    await changePaymentMethods(db, [], new Set([id]));
    return { ...answer, state: "off" };
  }
  // Marketing has no stand-in: it waits until somebody is chosen again.
  if (kind !== "messaging" && !(await leaveMarketing(services, kind, id))) return { ...answer, state: "off" };
  const standIn = await standInFor(services, kind, id);
  const signInCodes = (await customerAuthDocument.read(db)).channels.includes(SENDERS[kind].channel);
  if (silent && !standIn && signInCodes) return { ...answer, signInCodes, state: "only_code_sender" };
  await chooseSender(services, kind, standIn?.id ?? "", id);
  return { ...answer, signInCodes, standIn: standIn?.name ?? null, state: standIn ? "replaced" : "off" };
}

/** The merchant turns a service on: asked now, refused in its own words, and put where buyers meet it. */
export async function putServiceToUse(services: Services, declaration: Declaration): Promise<void> {
  const { db, runtime, installation, encryptionKey } = services;
  const result = await requireAnsweringProvider(runtime, installation, declaration, encryptionKey);
  if (result) await recordProviderConnectionTest(db, installation, declaration, result);
  const id = qualifiedProviderId(installation.pluginId, declaration.id);
  if (declaration.kind === "payment") await changePaymentMethods(db, [id], new Set());
  else await chooseSender(services, declaration.kind as SenderKind, id);
}
