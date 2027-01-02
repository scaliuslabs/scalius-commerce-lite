// One switch makes an app's payment or SMS service work (QA round 1, m1).
//
//   payment  Turning a payment feature on adds its providers to the checkout's
//            payment methods, after the ones already there. Checkout offers a
//            method only while it is ready (`buildActivePaymentMethods`), so one
//            added before its keys are saved waits for them, and those keys are
//            saved only once the service accepts them. A method the merchant
//            hid is never added back here until its feature is turned off and
//            on again.
//   sms      When the store's own SMS service is not chosen, the first ready SMS
//            provider whose keys its gateway accepts becomes it, unless the
//            merchant chose it for marketing alone: when its feature turns on with its keys
//            already saved, or when its keys are saved.
//
// Buyers never meet a service that has not answered with its keys
// (`provider-connection.ts`): it is tried when it is put to use, every time its
// app starts or is updated, and when a save changes its settings, which is
// refused when a service in use does not accept them (`tryServicesInUse`), so
// the ones that work stay. What becomes of one that does not accept them is
// `service-answers.ts`.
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
import type { ServiceAnswer } from "../schemas/service-answers";
import {
  acceptedSettings,
  forgetProviderConnection,
  providerOffersConnectionTest,
  providerSetup,
  recordProviderConnectionTest,
  requireAnsweringProvider,
  sameProviderSettings,
  type ProviderConnectionTest,
} from "./provider-connection";
import { createAppProviderRuntime, type AppProviderRuntime } from "./providers/runtime";
import { askService, canBeChosen, changePaymentMethods, isChosenKind, putServiceToUse, settleService, type Declaration, type Services } from "./service-answers";

/** The providers a feature brings, as the app declares them. */
function featureProviderIds(installation: PluginInstallation, feature: string): string[] {
  return pluginFeatureRequest(installation.declaredManifest, feature)?.providers.map((provider) => provider.id) ?? [];
}

/** Whether a set-up service accepts its keys: asked now, its answer kept for the app's page. One without a test of its own is taken at its word. */
async function ask({ db, runtime, installation }: Services, declaration: Declaration): Promise<ProviderConnectionTest> {
  if (!providerOffersConnectionTest(declaration)) return { ok: true, message: "" };
  const result = await askService(runtime, installation, declaration);
  await recordProviderConnectionTest(db, installation, declaration, result);
  return result;
}

const idOf = (installation: PluginInstallation, declaration: Declaration) => qualifiedProviderId(installation.pluginId, declaration.id);

/**
 * An app that starts, or runs a new release: each of its services the store
 * has chosen is asked, all at once, and one that does not accept its keys is
 * settled. Keys saved while the app was off are tried here first.
 */
async function askChosenServices(services: Services): Promise<ServiceAnswer[]> {
  const { db, runtime, installation, encryptionKey } = services;
  const chosen = await chosenProviders(db, new Set(installation.manifest.providers.map((provider) => provider.kind)));
  const accepted = await acceptedSettings(db, installation, installation.manifest.providers);
  const asked = await Promise.all(installation.manifest.providers
    .filter((declaration) => isChosenKind(declaration.kind) && chosen.has(idOf(installation, declaration)))
    // Without its keys it waits where it is: saving them tries them (`tryServicesInUse`).
    .map(async (declaration) => ({ declaration, result: (await providerSetup(runtime, installation, declaration, encryptionKey)).ready ? await ask(services, declaration) : null })));
  const answers: ServiceAnswer[] = [];
  for (const { declaration, result } of asked) {
    if (result && !result.ok) answers.push(await settleService(services, declaration, result, accepted.has(idOf(installation, declaration))));
  }
  return answers;
}

/** Adds the turned-on features' payment providers to the checkout's methods (see the file comment); answers those whose service did not accept its keys. */
async function offerPaymentProviders(services: Services, turnedOn: readonly string[]): Promise<ServiceAnswer[]> {
  const { db, runtime, installation, encryptionKey } = services;
  const fresh = new Set(turnedOn.flatMap((feature) => featureProviderIds(installation, feature)));
  const declarations = installation.manifest.providers.filter((provider) => provider.kind === "payment" && fresh.has(provider.id));
  if (declarations.length === 0) return [];
  const before = await paymentMethodsDocument.readDetailed(db, undefined, { skipCache: true });
  // An unreadable document is the merchant's to fix in Settings, Payments: never rewritten here.
  if (before.invalid) return [];
  const listed = new Set(before.value.enabledMethods ?? []);
  const add: string[] = [];
  const answers: ServiceAnswer[] = [];
  for (const declaration of declarations) {
    if (listed.has(idOf(installation, declaration))) continue;
    // Without its keys it waits in the list: saving them tries them (`tryServicesInUse`).
    const result = (await providerSetup(runtime, installation, declaration, encryptionKey)).ready ? await ask(services, declaration) : null;
    if (!result || result.ok) add.push(idOf(installation, declaration));
    else answers.push(await settleService(services, declaration, result, false));
  }
  await changePaymentMethods(db, add, new Set());
  return answers;
}

/** Chooses this app's first SMS provider that is ready and accepts its keys as the store's SMS service when none is chosen; never one the merchant chose for marketing alone. */
async function chooseReadySmsProvider(services: Services): Promise<void> {
  const { db, runtime, installation, encryptionKey } = services;
  if (installation.status !== "active") return;
  // The running manifest: only the SMS providers whose features are on.
  const candidates = installation.manifest.providers.filter((provider) => provider.kind === "sms");
  if (candidates.length === 0) return;
  const stored = await smsDocument.readDetailed(db, undefined, { skipCache: true });
  if (stored.invalid || stored.value.activeProvider.trim()) return;
  for (const declaration of candidates) {
    if (idOf(installation, declaration) === stored.value.marketingProvider.trim()) continue;
    if (!(await providerSetup(runtime, installation, declaration, encryptionKey)).ready) continue;
    if (!(await ask(services, declaration)).ok) continue;
    try {
      // The revision read above: a service chosen meanwhile wins.
      await smsDocument.write(db, { activeProvider: idOf(installation, declaration) }, undefined, { expectedRevision: stored.revision });
    } catch (error) {
      if (!(error instanceof SettingsRevisionConflictError)) throw error;
    }
    return;
  }
}

/** `language`: the staff member's, for the service's own words. */
type AdoptionContext = { db: Database; env: Env; ctx: ExecutionContext; language?: string | null };

const servicesFor = (context: AdoptionContext, installation: PluginInstallation): Services => ({
  db: context.db,
  runtime: createAppProviderRuntime({ env: context.env, db: context.db, ctx: context.ctx, language: context.language ?? null }),
  installation,
  encryptionKey: getCredentialEncryptionKey(context.env as unknown as Record<string, unknown>),
});

/**
 * After an app starts, is updated, a feature turns on or its keys are saved:
 * the services the store has chosen are asked (`started`), its new payment
 * providers join checkout and a ready SMS provider becomes the SMS service
 * when none is chosen. This is the one entry both lanes use: the lifecycle
 * (`lifecycle.ts`: whoever asks, the dashboard or an agent operation) and the
 * settings save. The change is already saved, so a failure here only leaves
 * the service unused, which its status then says. Answers the services that
 * did not accept their keys, and what became of each.
 */
export async function putServicesToUse(
  context: AdoptionContext,
  installation: PluginInstallation,
  { turnedOn = [], started = false }: { turnedOn?: readonly string[]; started?: boolean } = {},
): Promise<ServiceAnswer[]> {
  const answers: ServiceAnswer[] = [];
  try {
    const services = servicesFor(context, installation);
    if (started) answers.push(...await askChosenServices(services));
    answers.push(...await offerPaymentProviders(services, turnedOn));
    await chooseReadySmsProvider(services);
  } catch (error) {
    console.warn(`[Apps] ${installation.pluginId}: its services could not be put to use (${error instanceof Error ? error.name : "error"}).`);
  }
  return answers;
}

/** The app providers the store has chosen where buyers meet them: checkout's methods, the SMS and e-mail service (or only their marketing), the WhatsApp sender. */
async function chosenProviders(db: Database, kinds: ReadonlySet<string>): Promise<Map<string, "chosen" | "marketing">> {
  const [payments, sms, email, whatsapp] = await Promise.all([
    kinds.has("payment") ? paymentMethodsDocument.readDetailed(db) : null,
    kinds.has("sms") ? smsDocument.readDetailed(db) : null,
    kinds.has("email") ? emailDocument.readDetailed(db) : null,
    kinds.has("messaging") ? whatsappDocument.readDetailed(db) : null,
  ]);
  const marketing = [sms?.value.marketingProvider, email?.value.marketingProvider];
  const store = [...(payments && !payments.invalid ? payments.value.enabledMethods ?? [] : []), sms?.value.activeProvider.trim(), email?.value.provider, whatsapp?.value.provider];
  // One that sends both is the store's.
  return new Map([...marketing.map((id) => [id ?? "", "marketing"] as const), ...store.map((id) => [id ?? "", "chosen"] as const)]);
}

/**
 * Before an app's settings are saved: every chosen service whose settings
 * would change is asked with the new ones, all of them before anything is
 * written. The save is refused in the service's own words when one does not
 * accept them. A silent one that never worked yet keeps its new keys and is
 * settled (`services`). An app that is off cannot be asked: what its services
 * accepted before no longer counts, and they are asked when it starts.
 * Returns what to keep once the save is done.
 */
export async function tryServicesInUse(
  context: AdoptionContext,
  candidate: PluginInstallation,
  current: PluginInstallation,
): Promise<{ tried: Array<{ declaration: Declaration; result: ProviderConnectionTest }>; services: ServiceAnswer[] }> {
  const services = servicesFor(context, candidate);
  const { runtime, encryptionKey } = services;
  const chosen = await chosenProviders(context.db, new Set(candidate.manifest.providers.map((provider) => provider.kind)));
  const changed: Declaration[] = [];
  for (const declaration of candidate.manifest.providers) {
    if (chosen.has(idOf(candidate, declaration)) && !await sameProviderSettings(current, candidate, declaration)) changed.push(declaration);
  }
  if (candidate.status !== "active") {
    for (const declaration of changed) await forgetProviderConnection(context.db, candidate, declaration);
    return { tried: [], services: [] };
  }
  const tried: Array<{ declaration: Declaration; result: ProviderConnectionTest }> = [];
  for (const declaration of changed) {
    // One that buyers do not meet yet, because its keys were missing, may stay silent.
    const waits = !(await providerSetup(runtime, current, declaration, encryptionKey)).ready;
    const result = await requireAnsweringProvider(runtime, candidate, declaration, encryptionKey, waits);
    if (result) tried.push({ declaration, result });
  }
  const answers: ServiceAnswer[] = [];
  for (const { declaration, result } of tried) if (!result.ok) answers.push(await settleService(services, declaration, result, false));
  return { tried, services: answers };
}

/** The merchant turns one of the app's services on where buyers meet it. */
export async function turnServiceOn(context: AdoptionContext, installation: PluginInstallation, declaration: Declaration): Promise<void> {
  await putServiceToUse(servicesFor(context, installation), declaration);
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
 * charge the store's currency), the chosen SMS, e-mail or WhatsApp sender
 * (`marketing`: of marketing alone) or another one. One that brings buyers' chats into the inbox is in use whoever
 * sends the store's own messages (chats): every reply goes back through it.
 * Other kinds have no such choice (null).
 */
export type ProviderUse = "offered" | "hidden" | "currency" | "chosen" | "marketing" | "chats" | "not_chosen" | null;

export async function providerUse(db: Database, installations: readonly PluginInstallation[]): Promise<Map<string, ProviderUse>> {
  const running = runningProviders(installations);
  const hasPayment = running.some(({ provider }) => provider.kind === "payment");
  const [chosen, currency] = await Promise.all([
    chosenProviders(db, new Set(running.map(({ provider }) => provider.kind))),
    hasPayment ? getCurrencySettings(db) : null,
  ]);
  return new Map(running.map(({ id, provider }): [string, ProviderUse] => {
    if (provider.kind === "payment") {
      const charges = "chargeCurrencies" in provider ? provider.chargeCurrencies : "any";
      if (Array.isArray(charges) && currency && !charges.includes(currency.currencyCode)) return [id, "currency"];
      return [id, chosen.has(id) ? "offered" : "hidden"];
    }
    if (canBeChosen(provider)) {
      const chosenFor = chosen.get(id);
      if (chosenFor) return [id, chosenFor];
      return [id, provider.kind === "messaging" && provider.operations?.includes("verifyWebhook") ? "chats" : "not_chosen"];
    }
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

/** `marketing`: an SMS service that sends the store's marketing and nothing else. */
export type AppService = { id: string; kind: "payment" | "courier" | "sms"; name: string; ready: boolean; marketing: boolean };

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
    (kind === "payment" && use.get(id) === "offered") || (kind === "sms" && (use.get(id) === "chosen" || use.get(id) === "marketing")) || (kind === "courier" && booked.has(id)));
  const runtime = createAppProviderRuntime({ env, db, ctx });
  const encryptionKey = getCredentialEncryptionKey(env as unknown as Record<string, unknown>);
  return {
    services: await Promise.all(used.map(async ({ id, provider, installation }) => ({
      id,
      kind: provider.kind as AppService["kind"],
      name: provider.name,
      ready: (await providerSetup(runtime, installation, provider, encryptionKey)).ready,
      marketing: use.get(id) === "marketing",
    }))),
    themeApps: installations.map((installation) => installation.pluginId)
      .filter((pluginId) => references.some((reference) => reference.pluginId === pluginId)),
  };
}
