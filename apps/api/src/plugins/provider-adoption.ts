// One switch makes an app's payment or SMS service work (QA round 1, m1).
//
//   payment  Turning a payment feature on adds its providers to the checkout's
//            payment methods, after the ones already there. Checkout offers a
//            method only while it is ready (`buildActivePaymentMethods`), so one
//            added before its keys are saved waits for them, and those keys are
//            saved only once the service accepts them. Settings, Payments
//            stays the one place to reorder or hide methods: a method the
//            merchant hid is never added back until its feature is turned off
//            and on again.
//   sms      When no notification SMS service is chosen, the first ready SMS
//            provider whose keys its gateway accepts becomes it: when its feature turns on with its keys
//            already saved, or when its keys are saved. A chosen service is
//            never replaced here.
//
// Buyers never meet a service that has not answered with its keys
// (`provider-connection.ts`): it is tried when it is put to use, and a save
// that changes the settings of one in use is refused when it does not accept
// them (`tryServicesInUse`), so the ones that work stay.
//
// `providerUse` is the other half: how the app page says whether a running
// provider is actually used, so "Ready" never shows for one checkout skips.
// `servicesOf` says what a store loses when apps stop.

import type { Database } from "@scalius/database/client";
import { deliveryProviders } from "@scalius/database/schema";
import { ServiceUnavailableError } from "@scalius/core/errors";
import { getPluginInstallation, type PluginInstallation } from "@scalius/core/modules/plugins";
import { emailDocument, getCurrencySettings, getThemeSettings, paymentMethodsDocument, smsDocument, whatsappDocument } from "@scalius/core/modules/settings";
import { SettingsRevisionConflictError } from "@scalius/core/settings-store";
import { pluginFeatureRequest } from "@scalius/shared/plugins";
import { parseQualifiedProviderId, qualifiedProviderId } from "@scalius/shared/plugins/providers/kinds";
import { storefrontThemeAppReferences } from "@scalius/shared/storefront-theme/app-references";
import { and, eq, inArray } from "drizzle-orm";
import { getCredentialEncryptionKey } from "../utils/encryption-key";
import {
  providerConnections,
  providerOffersConnectionTest,
  providerSetup,
  recordProviderConnectionTest,
  requireAnsweringProvider,
  sameProviderSettings,
  testProviderConnection,
  type ProviderConnectionTest,
} from "./provider-connection";
import { createAppProviderRuntime, type AppProviderRuntime } from "./providers/runtime";

const ATTEMPTS = 3;

type Declaration = PluginInstallation["manifest"]["providers"][number];

/** The providers a feature brings, as the app declares them. */
function featureProviderIds(installation: PluginInstallation, feature: string): string[] {
  return pluginFeatureRequest(installation.declaredManifest, feature)?.providers.map((provider) => provider.id) ?? [];
}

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

interface Services {
  db: Database;
  runtime: AppProviderRuntime;
  installation: PluginInstallation;
  encryptionKey: string | undefined;
}

/**
 * Whether a set-up service accepts its keys: asked now, its answer kept for
 * the app's page. A service without a test of its own is taken at its word.
 */
async function answers({ db, runtime, installation }: Services, declaration: Declaration): Promise<{ ok: boolean; refused: boolean }> {
  if (!providerOffersConnectionTest(declaration)) return { ok: true, refused: false };
  const result = await testProviderConnection(runtime, installation, declaration);
  await recordProviderConnectionTest(db, installation, declaration, result);
  return { ok: result.ok, refused: !result.ok && result.timedOut !== true };
}

/**
 * Adds the turned-on features' payment providers to the checkout's methods
 * (see the file comment). An app that starts again also has the methods it
 * left in the list looked at: keys saved while it was off were never tried,
 * so a method whose service refuses them leaves checkout.
 */
async function offerPaymentProviders(services: Services, turnedOn: readonly string[], restarted: boolean): Promise<void> {
  const { db, runtime, installation, encryptionKey } = services;
  const fresh = new Set(turnedOn.flatMap((feature) => featureProviderIds(installation, feature)));
  const declarations = installation.manifest.providers.filter((provider) => provider.kind === "payment");
  if (declarations.length === 0 || (fresh.size === 0 && !restarted)) return;
  const idOf = (declaration: Declaration) => qualifiedProviderId(installation.pluginId, declaration.id);
  const before = await paymentMethodsDocument.readDetailed(db, undefined, { skipCache: true });
  // An unreadable document is the merchant's to fix in Settings, Payments: never rewritten here.
  if (before.invalid) return;
  const listed = new Set(before.value.enabledMethods ?? []);
  const tested = restarted ? await providerConnections(db, installation, declarations, null) : new Map();
  const add: string[] = [];
  const drop = new Set<string>();
  for (const declaration of declarations) {
    const id = idOf(declaration);
    const kept = listed.has(id);
    if (kept ? !restarted || tested.get(id)?.status === "passed" : !fresh.has(declaration.id)) continue;
    // Without its keys it waits in the list: saving them tries them (`tryServicesInUse`).
    const answer = (await providerSetup(runtime, installation, declaration, encryptionKey)).ready
      ? await answers(services, declaration)
      : { ok: true, refused: false };
    if (!kept && answer.ok) add.push(id);
    if (kept && answer.refused) drop.add(id);
  }
  await changePaymentMethods(db, add, drop);
}

/** Adds and takes away checkout's payment methods; cash on delivery is what is left when none is. */
async function changePaymentMethods(db: Database, add: readonly string[], drop: ReadonlySet<string>): Promise<void> {
  if (add.length === 0 && drop.size === 0) return;
  await withRevisionRetry(async () => {
    const stored = await paymentMethodsDocument.readDetailed(db, undefined, { skipCache: true });
    if (stored.invalid) return;
    // Never saved: cash on delivery is the implied method, and stays.
    const current = stored.value.enabledMethods ?? ["cod"];
    const kept = current.filter((method) => !drop.has(method));
    const next = [...kept, ...add.filter((method) => !current.includes(method))];
    const enabledMethods = next.length > 0 ? next : ["cod"];
    await paymentMethodsDocument.write(db, {
      enabledMethods,
      defaultMethod: enabledMethods.includes(stored.value.defaultMethod) ? stored.value.defaultMethod : enabledMethods[0]!,
    }, undefined, { expectedRevision: stored.revision });
  });
}

/** Chooses this app's first SMS provider that is ready and accepts its keys as the notification SMS service when none is chosen. */
async function chooseReadySmsProvider(services: Services): Promise<void> {
  const { db, runtime, installation, encryptionKey } = services;
  if (installation.status !== "active") return;
  // The running manifest: only the SMS providers whose features are on.
  const candidates = installation.manifest.providers.filter((provider) => provider.kind === "sms");
  if (candidates.length === 0) return;
  const stored = await smsDocument.readDetailed(db, undefined, { skipCache: true });
  if (stored.invalid || stored.value.activeProvider.trim()) return;
  for (const declaration of candidates) {
    if (!(await providerSetup(runtime, installation, declaration, encryptionKey)).ready) continue;
    if (!(await answers(services, declaration)).ok) continue;
    try {
      // The revision read above: a service chosen meanwhile wins.
      await smsDocument.write(db, { activeProvider: qualifiedProviderId(installation.pluginId, declaration.id) }, undefined, { expectedRevision: stored.revision });
    } catch (error) {
      if (!(error instanceof SettingsRevisionConflictError)) throw error;
    }
    return;
  }
}

type AdoptionContext = { db: Database; env: Env; ctx: ExecutionContext };

const servicesFor = (context: AdoptionContext, installation: PluginInstallation): Services => ({
  db: context.db,
  runtime: createAppProviderRuntime({ env: context.env, db: context.db, ctx: context.ctx }),
  installation,
  encryptionKey: getCredentialEncryptionKey(context.env as unknown as Record<string, unknown>),
});

/**
 * After an app starts, features turn on or an app's keys are saved: its
 * payment providers join checkout and a ready SMS provider becomes the SMS
 * service when none is chosen. This is the one entry both lanes use: the
 * lifecycle (`lifecycle.ts`: activating an app and turning a feature on,
 * whoever asks, the dashboard or an agent operation) and the settings save.
 * The change is already saved, so a failure here only leaves the service
 * unused, which its status then says.
 */
export async function putServicesToUse(
  context: AdoptionContext,
  installation: PluginInstallation,
  { turnedOn = [], restarted = false }: { turnedOn?: readonly string[]; restarted?: boolean } = {},
): Promise<void> {
  try {
    const services = servicesFor(context, installation);
    await offerPaymentProviders(services, turnedOn, restarted);
    await chooseReadySmsProvider(services);
  } catch (error) {
    console.warn(`[Apps] ${installation.pluginId}: its services could not be put to use (${error instanceof Error ? error.name : "error"}).`);
  }
}

/** The app providers the store has chosen where buyers meet them: checkout's methods, the SMS and e-mail service, the WhatsApp sender. */
async function chosenProviders(db: Database, kinds: ReadonlySet<string>): Promise<Set<string>> {
  const [payments, sms, email, whatsapp] = await Promise.all([
    kinds.has("payment") ? paymentMethodsDocument.readDetailed(db) : null,
    kinds.has("sms") ? smsDocument.readDetailed(db) : null,
    kinds.has("email") ? emailDocument.readDetailed(db) : null,
    kinds.has("messaging") ? whatsappDocument.readDetailed(db) : null,
  ]);
  return new Set([
    ...(payments && !payments.invalid ? payments.value.enabledMethods ?? [] : []),
    sms?.value.activeProvider.trim() ?? "",
    email?.value.provider ?? "",
    whatsapp?.value.provider ?? "",
  ]);
}

/**
 * Before an app's settings are saved: every service in use whose settings
 * would change is tried with the new ones, and the save is refused in the
 * service's own words when it does not accept them. A silent one that never
 * worked yet keeps its new keys and leaves the place it waited in (checkout's
 * methods, the SMS service): `notOn` names it. Returns what to keep once the
 * save is done.
 */
export async function tryServicesInUse(
  context: AdoptionContext & { language?: string | null },
  candidate: PluginInstallation,
  current: PluginInstallation,
): Promise<{ tried: Array<{ declaration: Declaration; result: ProviderConnectionTest }>; notOn: string | null }> {
  const { runtime, encryptionKey } = servicesFor(context, candidate);
  const chosen = await chosenProviders(context.db, new Set(candidate.manifest.providers.map((provider) => provider.kind)));
  const tried: Array<{ declaration: Declaration; result: ProviderConnectionTest }> = [];
  let notOn: string | null = null;
  for (const declaration of candidate.manifest.providers) {
    const id = qualifiedProviderId(candidate.pluginId, declaration.id);
    if (!chosen.has(id) || await sameProviderSettings(current, candidate, declaration)) continue;
    const waits = (declaration.kind === "payment" || declaration.kind === "sms")
      && !(await providerSetup(runtime, current, declaration, encryptionKey)).ready;
    const result = await requireAnsweringProvider({ ...runtime, language: context.language ?? null }, candidate, declaration, encryptionKey, waits);
    if (!result) continue;
    tried.push({ declaration, result });
    if (result.ok) continue;
    notOn = declaration.name;
    if (declaration.kind === "payment") await changePaymentMethods(context.db, [], new Set([id]));
    else await smsDocument.write(context.db, { activeProvider: "" });
  }
  return { tried, notOn };
}

/** Before the store chooses an app's service for buyers: it is tried with its saved keys, and refused in its own words when they fail. */
export async function requireChosenServiceAnswers(
  db: Database,
  runtime: AppProviderRuntime,
  encryptionKey: string | undefined,
  kind: Declaration["kind"],
  id: string,
): Promise<void> {
  const parsed = parseQualifiedProviderId(id);
  const installation = parsed ? await getPluginInstallation(db, parsed.pluginId) : null;
  const declaration = installation?.manifest.providers.find((provider) => provider.kind === kind && provider.id === parsed?.providerId);
  if (!installation || !declaration) return;
  const result = await requireAnsweringProvider(runtime, installation, declaration, encryptionKey);
  if (result) await recordProviderConnectionTest(db, installation, declaration, result);
}

const runningProviders = (installations: readonly PluginInstallation[]) => installations.flatMap((installation) =>
  installation.manifest.providers.map((provider) => ({ id: qualifiedProviderId(installation.pluginId, provider.id), provider, installation })));

/**
 * Whether a running provider is used by the store, for its status on the app
 * page: a payment method checkout lists or the merchant hid (or that cannot
 * charge the store's currency), the chosen SMS service or another one. Other
 * kinds have no such choice (null).
 */
export type ProviderUse = "offered" | "hidden" | "currency" | "chosen" | "not_chosen" | null;

export async function providerUse(db: Database, installations: readonly PluginInstallation[]): Promise<Map<string, ProviderUse>> {
  const running = runningProviders(installations);
  const hasPayment = running.some(({ provider }) => provider.kind === "payment");
  const hasSms = running.some(({ provider }) => provider.kind === "sms");
  const [payments, currency, sms] = await Promise.all([
    hasPayment ? paymentMethodsDocument.readDetailed(db) : null,
    hasPayment ? getCurrencySettings(db) : null,
    hasSms ? smsDocument.readDetailed(db) : null,
  ]);
  const enabled = payments && !payments.invalid ? payments.value.enabledMethods ?? ["cod"] : [];
  const chosenSms = sms && !sms.invalid ? sms.value.activeProvider.trim() : "";
  return new Map(running.map(({ id, provider }): [string, ProviderUse] => {
    if (provider.kind === "payment") {
      const charges = "chargeCurrencies" in provider ? provider.chargeCurrencies : "any";
      if (Array.isArray(charges) && currency && !charges.includes(currency.currencyCode)) return [id, "currency"];
      return [id, enabled.includes(id) ? "offered" : "hidden"];
    }
    if (provider.kind === "sms") return [id, chosenSms === id ? "chosen" : "not_chosen"];
    return [id, null];
  }));
}

/** The app parts the published theme shows. An unreadable one renders the store's default, which names no app. */
export async function publishedThemeAppReferences(db: Database) {
  const theme = await getThemeSettings(db).then((published) => published.theme, (error: unknown) => {
    if (error instanceof ServiceUnavailableError) return null;
    throw error;
  });
  return theme ? storefrontThemeAppReferences(theme).filter((reference) => !reference.hidden) : [];
}

export type AppService = { id: string; kind: "payment" | "courier" | "sms"; name: string; ready: boolean };

/**
 * What the store loses when these running apps stop: the payment methods
 * checkout offers, the couriers it books with, its SMS service, and the apps
 * that draw its published theme. One without its keys is `ready: false`:
 * buyers never had it, so nothing is lost there.
 */
export async function servicesOf(
  { db, env, ctx }: { db: Database; env: Env; ctx: ExecutionContext },
  installations: readonly PluginInstallation[],
): Promise<{ services: AppService[]; themeApps: string[] }> {
  const running = runningProviders(installations);
  const courierIds = running.flatMap(({ id, provider }) => provider.kind === "courier" ? [id] : []);
  const [use, couriers, references] = await Promise.all([
    providerUse(db, installations),
    courierIds.length === 0 ? [] : db.selectDistinct({ type: deliveryProviders.type }).from(deliveryProviders)
      .where(and(eq(deliveryProviders.isActive, true), inArray(deliveryProviders.type, courierIds))).all(),
    publishedThemeAppReferences(db),
  ]);
  const booked = new Set(couriers.map((row) => row.type));
  const used = running.filter(({ id, provider: { kind } }) =>
    (kind === "payment" && use.get(id) === "offered") || (kind === "sms" && use.get(id) === "chosen") || (kind === "courier" && booked.has(id)));
  const runtime = createAppProviderRuntime({ env, db, ctx });
  const encryptionKey = getCredentialEncryptionKey(env as unknown as Record<string, unknown>);
  return {
    services: await Promise.all(used.map(async ({ id, provider, installation }) => ({
      id,
      kind: provider.kind as AppService["kind"],
      name: provider.name,
      ready: (await providerSetup(runtime, installation, provider, encryptionKey)).ready,
    }))),
    themeApps: installations.map((installation) => installation.pluginId)
      .filter((pluginId) => references.some((reference) => reference.pluginId === pluginId)),
  };
}
