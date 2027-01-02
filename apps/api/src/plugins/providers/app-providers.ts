// The app providers core may reach for SMS, email, courier history (the fraud check), tax,
// machine translation, AI drafting, chat messaging, push, search, address
// autocomplete, exchange rates and buyer sign-in
// (`AppProviders`, @scalius/core/integrations/provider-port). Core asks only
// when the merchant's saved choice is an app id (`<plugin id>:<provider id>`),
// so a store on built-in providers reads no plugin table. One answer per id
// per request (or background run): readiness and the send that follows share
// one installation read.
//
// An app answers only when it is installed, declares that provider, is
// active and approved for the port, can run here and has complete, readable
// settings. Anything else is the merchant-facing reason it cannot be used,
// and core fails closed on it.

import type { Database } from "@scalius/database/client";
import { deps } from "@scalius/core/cache-deps";
import type {
  AppProviderChoice,
  AppProviderKind,
  AppProviders,
  BoundProvider,
} from "@scalius/core/integrations/provider-port";
import { getPluginInstallation, type PluginInstallation } from "@scalius/core/modules/plugins";
import { parseQualifiedProviderId, type PluginProviderDeclaration } from "@scalius/shared/plugins/providers";
import { isQualifiedProviderId } from "@scalius/shared/plugins/providers/kinds";
import { localizedPluginManifest } from "@scalius/shared/plugins/manifest-translation";
import { appTextIn, type AppText } from "@scalius/shared/plugins/reader-text";
import { ValidationError } from "../../utils/api-error";
import { getCredentialEncryptionKey } from "../../utils/encryption-key";
import { appCourierHistoryProvider } from "./courier-history";
import { appTaxProvider } from "./tax";
import { appPortProvider } from "./port";
import {
  createAppProviderRuntime,
  readAppProviderSettings,
  requestProviderRuntime,
  type AppProviderRuntime,
  type RequestLike,
} from "./runtime";

type Adapter = (runtime: AppProviderRuntime, installation: PluginInstallation, declaration: PluginProviderDeclaration) => BoundProvider<AppProviderKind>;

const ADAPTERS: Record<AppProviderKind, Adapter> = {
  sms: appPortProvider("sms") as Adapter,
  email: appPortProvider("email") as Adapter,
  courier_history: appCourierHistoryProvider as Adapter,
  tax: appTaxProvider as Adapter,
  translation: appPortProvider("translation") as Adapter,
  ai: appPortProvider("ai") as Adapter,
  messaging: appPortProvider("messaging") as Adapter,
  push: appPortProvider("push") as Adapter,
  search: appPortProvider("search") as Adapter,
  address: appPortProvider("address") as Adapter,
  fx: appPortProvider("fx") as Adapter,
  identity: appPortProvider("identity") as Adapter,
  payout: appPortProvider("payout") as Adapter,
};

const PORT_NAMES: Record<AppProviderKind, string> = {
  sms: "SMS",
  email: "email",
  courier_history: "courier history",
  tax: "tax",
  translation: "translation",
  ai: "AI",
  messaging: "messaging",
  push: "push",
  search: "search",
  address: "address autocomplete",
  fx: "exchange rate",
  identity: "sign-in",
  payout: "payout",
};

async function resolveChoice(
  runtime: AppProviderRuntime,
  encryptionKey: string | undefined,
  kind: AppProviderKind,
  id: string,
): Promise<AppProviderChoice<AppProviderKind>> {
  // Staff read why in their language; anyone else reads English.
  const unusable = (issue: AppText) => ({ provider: null, issue: appTextIn(issue, runtime.language ?? null) });
  const notInstalled = unusable({
    en: `The ${PORT_NAMES[kind]} app provider you chose is not installed. Choose another provider.`,
    bn: "আপনি যে অ্যাপ বেছেছিলেন সেটি এখন ইনস্টল করা নেই। অন্য একটি বাছুন।",
  });
  const parsed = parseQualifiedProviderId(id);
  if (!parsed) return notInstalled;
  // Cached public output that depends on this answer (sign-in channels) follows the app's state.
  deps.plugin(parsed.pluginId);
  const installation = await getPluginInstallation(runtime.db, parsed.pluginId);
  const declaration = installation?.manifest.providers.find((provider) => provider.kind === kind && provider.id === parsed.providerId);
  if (!installation) return notInstalled;
  if (!declaration) {
    // A provider of a feature that is off: say which switch turns it on.
    const declared = installation.declaredManifest.providers.find((provider) => provider.kind === kind && provider.id === parsed.providerId);
    if (!declared) return notInstalled;
    const { name, features } = localizedPluginManifest(installation.declaredManifest, runtime.language);
    if (installation.status !== "active") return unusable({ en: `Activate ${name} in Apps to use it.`, bn: `এটি ব্যবহার করতে অ্যাপে গিয়ে ${name} চালু করুন।` });
    const feature = features.find((entry) => entry.providers.includes(declared.id));
    // On (or in the base) but outside the approved grant: an update asked for this port and it waits for approval.
    if (!feature || installation.features.includes(feature.id)) return unusable({ en: `Approve the access ${name} asks for in Apps to use it.`, bn: `এটি ব্যবহার করতে অ্যাপে গিয়ে ${name} যে অনুমতি চায় তা দিন।` });
    return unusable({ en: `Turn on ${feature.name} in ${name}'s features to use it.`, bn: `এটি ব্যবহার করতে ${name}-এর ফিচারে গিয়ে ${feature.name} চালু করুন।` });
  }
  const settings = await readAppProviderSettings(runtime, installation, declaration, encryptionKey);
  if (!settings.enabled || settings.missingFields.length > 0 || settings.credentialErrors.length > 0) {
    return {
      provider: null,
      issue: settings.blockedReason ?? `${declaration.name} is not ready.`,
      unreadableKey: settings.enabled && settings.unreadableKey,
    };
  }
  return { provider: ADAPTERS[kind](runtime, installation, declaration), issue: null };
}

/**
 * Refuses a saved choice that names no installed app's provider of the port.
 * Readiness (active, approved, configured) is checked where it is used, so a
 * merchant may choose an app before finishing its setup.
 */
export async function assertAppProviderInstalled(db: Database, kind: AppProviderKind, id: string): Promise<void> {
  const parsed = parseQualifiedProviderId(id);
  const installation = parsed ? await getPluginInstallation(db, parsed.pluginId) : null;
  const declared = installation?.manifest.providers.some((provider) => provider.kind === kind && provider.id === parsed?.providerId);
  if (!declared) throw new ValidationError(`No installed app provides this ${PORT_NAMES[kind]} provider.`);
}

/**
 * A provider choice of a port with a built-in provider (tax: `system`): the
 * built-in always exists; an app's (`<app id>:<provider id>`) must be installed.
 */
export async function assertProviderChoiceInstalled(db: Database, kind: AppProviderKind, providerId: string | null | undefined): Promise<void> {
  if (providerId && isQualifiedProviderId(providerId)) await assertAppProviderInstalled(db, kind, providerId);
}

/** The app providers of one runtime; each id is resolved once. */
export function createAppProviders(runtime: AppProviderRuntime, encryptionKey: string | undefined): AppProviders {
  const resolved = new Map<string, Promise<AppProviderChoice<AppProviderKind>>>();
  return {
    resolve<K extends AppProviderKind>(kind: K, id: string): Promise<AppProviderChoice<K>> {
      const key = `${kind}\u0000${id}`;
      let choice = resolved.get(key);
      if (!choice) {
        choice = resolveChoice(runtime, encryptionKey, kind, id);
        resolved.set(key, choice);
      }
      return choice as Promise<AppProviderChoice<K>>;
    },
  };
}

const perRequest = new WeakMap<Request, AppProviders>();

/**
 * The app providers of one Hono request (one plugin host, one lookup per id).
 * Nothing is built until an app id is resolved: a request on built-in
 * providers only carries the handle.
 */
export function requestAppProviders(c: RequestLike): AppProviders {
  let providers = perRequest.get(c.req.raw);
  if (!providers) {
    let built: AppProviders | null = null;
    providers = {
      resolve(kind, id) {
        built ??= createAppProviders(requestProviderRuntime(c), getCredentialEncryptionKey(c.env as unknown as Record<string, unknown>));
        return built.resolve(kind, id);
      },
    };
    perRequest.set(c.req.raw, providers);
  }
  return providers;
}

/**
 * For work without a Hono request (background work, scheduled jobs): app
 * providers on the invocation's execution context, created without any read.
 * `encryptionKey` is the CREDENTIAL_ENCRYPTION_KEY the caller already read.
 */
export function backgroundAppProviders(env: Env, db: Database, ctx: ExecutionContext, encryptionKey: string | undefined): AppProviders {
  return createAppProviders(createAppProviderRuntime({ env, db, ctx }), encryptionKey);
}
