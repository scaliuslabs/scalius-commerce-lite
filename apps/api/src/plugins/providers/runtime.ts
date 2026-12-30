// What every app provider adapter needs from the request: one plugin host
// (created on first use, so a request that only reads readiness loads no
// plugin code), whether this deployment can run an installation at all
// (built in, or added), and the strict read of the
// app's settings that readiness and every call rely on. Nothing here
// outlives the request that created it.

import type { Database } from "@scalius/database/client";
import {
  readPluginRuntimeSettings,
  type PluginInstallation,
} from "@scalius/core/modules/plugins";
import { looksLikePlaceholderCredential } from "@scalius/shared/plugins/placeholder-credentials";
import { localizedPluginManifest } from "@scalius/shared/plugins/manifest-translation";
import { appTextIn, type AppText } from "@scalius/shared/plugins/reader-text";
import { qualifiedSettingLabel } from "@scalius/shared/plugins/settings-layout";
import { validatePluginSettingValues } from "@scalius/shared/plugins/settings-schema";
import type { PluginProviderDeclaration } from "@scalius/shared/plugins/providers";
import { executionContextOf, type BackgroundCaller } from "../../background/after-response";
import { BUNDLED_PLUGINS } from "../bundled.gen";
import type { PluginHost } from "../host";
import { canInstallLive } from "../loaders/sandbox-availability";

export interface AppProviderRuntime {
  env: Env;
  db: Database;
  /** The request's plugin host, created on first use. */
  host(): Promise<PluginHost>;
  /** The staff member's language on a dashboard request; null for buyers, webhooks and background work. */
  language?: string | null;
  /** Whether this deployment can run the installation's code. */
  canRun(installation: PluginInstallation): boolean;
}

/**
 * `ctx` is the invocation's own: its `exports` are what an added app's sandbox
 * reaches the store through, so without them the app cannot run
 * (`canInstallLive`) and its provider reads as not ready.
 */
export function createAppProviderRuntime(options: { env: Env; db: Database; ctx: ExecutionContext; language?: string | null }): AppProviderRuntime {
  const { ctx, language = null } = options;
  let host: Promise<PluginHost> | null = null;
  return {
    env: options.env,
    db: options.db,
    language,
    host() {
      host ??= import("../host").then(({ PluginHost }) => new PluginHost({ env: options.env, ctx, db: options.db, language }));
      return host;
    },
    canRun(installation) {
      return installation.source === "bundled"
        ? Object.hasOwn(BUNDLED_PLUGINS, installation.pluginId)
        : canInstallLive(options.env, ctx);
    },
  };
}

/** The parts of a Hono request context provider work needs. */
export interface RequestLike {
  env: Env;
  req: { raw: Request };
  get(key: "db"): Database;
  executionCtx?: unknown;
}

/**
 * The language a dashboard request is read in: the first tag of its
 * `Accept-Language`, which the dashboard sets to its own. Only on
 * `/api/v1/admin`, whose answers no cache keeps (middleware/private-no-store.ts):
 * a cached public answer never depends on it.
 */
export function staffLanguage(request: Request): string | null {
  if (!/\/api\/v1\/admin(?:\/|$)/.test(new URL(request.url).pathname)) return null;
  return /^\s*([a-z]{2,3}(?:-[a-z0-9]{2,8})*)/i.exec(request.headers.get("accept-language") ?? "")?.[1] ?? null;
}

/** The runtime app providers of one Hono request use (one plugin host per request). */
export function requestProviderRuntime(c: RequestLike): AppProviderRuntime {
  return createAppProviderRuntime({ env: c.env, db: c.get("db"), ctx: executionContextOf(c as BackgroundCaller), language: staffLanguage(c.req.raw) });
}

/** What an app provider's saved settings allow, as every settings page and readiness check reads it. */
export interface AppProviderSettings {
  /** The app is active, approved for the port and runnable here. */
  enabled: boolean;
  /** Required settings the merchant has not filled. */
  missingFields: string[];
  /** Secrets that could not be opened (key rotated or missing). Never call the provider then. */
  credentialErrors: string[];
  /** One of those secrets was saved and cannot be opened any more (`credentialErrors` also counts placeholders). */
  unreadableKey: boolean;
  /** From the provider's `environmentSetting` (else the app's `environment` setting): `sandbox` or `live`, when it has one. */
  environment: "test" | "live" | "unknown";
  /** Its connection test may run: nothing is missing, or its keys are saved and only another of its settings is, which the answer can name (the shops a key has). */
  testable: boolean;
  /** Why the provider cannot be used, in the merchant's words. */
  blockedReason?: string;
}

/**
 * One provider's readiness. The app's required settings always count; a
 * provider that names its own settings (`providers.<kind>[].settings`, a
 * regional pack with several providers) also needs each of those set,
 * readable and not an obvious placeholder, and only its own unreadable
 * secrets block it: a broken key of one gateway never stops another.
 */
export async function readAppProviderSettings(
  runtime: AppProviderRuntime,
  installation: PluginInstallation,
  provider: Pick<PluginProviderDeclaration, "kind" | "settings" | "environmentSetting"> & { id?: string; name?: string },
  encryptionKey: string | undefined,
): Promise<AppProviderSettings> {
  // Staff read the app's own words in their language; anyone else reads English.
  const manifest = localizedPluginManifest(installation.manifest, runtime.language);
  const say = (text: AppText) => appTextIn(text, runtime.language);
  const name = manifest.name;
  const providerName = provider.name === undefined ? undefined : manifest.providers.find((entry) => entry.id === provider.id)?.name ?? provider.name;
  const settings = await readPluginRuntimeSettings(installation, encryptionKey);
  const checked = validatePluginSettingValues(installation.manifest.settings, settings.values);
  const own = provider.settings;
  const labels = new Map(manifest.settings.map((field) => [field.key, field.label]));
  // Outside the provider's own sheet a field reads with its provider ("Pathao: Client ID").
  const qualified = (key: string) => qualifiedSettingLabel(manifest, key);
  const unreadable = own ? settings.unreadableSecrets.filter((key) => own.includes(key)) : settings.unreadableSecrets;
  // The app's required settings: activation itself needs them.
  const required = [...new Set(checked.ok ? [] : checked.errors.map((error) => error.key))];
  // The provider's own: the pack activates without them; this provider waits for them.
  const ownMissing: string[] = [];
  const placeholders: string[] = [];
  for (const key of own ?? []) {
    const value = settings.values[key];
    if (unreadable.includes(key) || required.includes(key)) continue;
    if (value === null || value === undefined || value === "") ownMissing.push(key);
    else if (typeof value === "string" && looksLikePlaceholderCredential(value)) placeholders.push(key);
  }
  const missingFields = [...required, ...ownMissing];
  const credentialErrors = [
    ...(unreadable.length > 0 ? [say({
      en: `${name} credentials could not be opened. Save them again in the app's settings.`,
      bn: `${name}-এর গোপন তথ্য খোলা যায়নি। অ্যাপের সেটিংসে আবার সংরক্ষণ করুন।`,
    })] : []),
    ...placeholders.map((key) => say({
      en: `${qualified(key)} looks like a placeholder. Save a real provider value in ${name}'s settings.`,
      bn: `${qualified(key)} নমুনা মান মনে হচ্ছে। ${name}-এর সেটিংসে আসল মান সংরক্ষণ করুন।`,
    })),
  ];
  const approved = installation.status === "active" && installation.grant?.providers.includes(provider.kind) === true;
  const runnable = runtime.canRun(installation);
  const environmentValue = settings.values[provider.environmentSetting ?? "environment"];
  const environment = environmentValue === "live" ? "live" : environmentValue === "sandbox" ? "test" : "unknown";
  const listed = (keys: string[]) => keys.map((key) => (own ? qualified(key) : labels.get(key) ?? key)).join(", ");
  const complete = (keys: string[]) => say({ en: `Complete ${name}'s settings: ${listed(keys)}.`, bn: `${name}-এর সেটিংসে এই তথ্যগুলো দিন: ${listed(keys)}।` });
  // The provider's own fields, named as its setup sheet names them.
  const setUp = (keys: string[]) => {
    if (!providerName) return complete(keys);
    const fields = keys.map((key) => labels.get(key) ?? key).join(", ");
    return say({ en: `Set up ${providerName}: ${fields}.`, bn: `${providerName} সেট আপ করুন: ${fields}।` });
  };
  const blockedReason = credentialErrors[0]
    ?? (required.length > 0 ? complete(required) : undefined)
    ?? (!approved ? say({ en: `Activate ${name} in Apps to use it.`, bn: `এটি ব্যবহার করতে অ্যাপে গিয়ে ${name} চালু করুন।` }) : undefined)
    ?? (ownMissing.length > 0 ? setUp(ownMissing) : undefined)
    ?? (!runnable ? say({
      en: `${name} cannot run here: this store runs only built-in apps, and this one is not built in.`,
      bn: `${name} এখানে চলবে না: এই স্টোরে শুধু বিল্ট-ইন অ্যাপ চলে, আর এটি বিল্ট-ইন নয়।`,
    }) : undefined);
  const enabled = approved && runnable;
  const secrets = new Set(manifest.settings.filter((field) => field.type === "secret").map((field) => field.key));
  const testable = enabled && credentialErrors.length === 0 && required.length === 0
    && (ownMissing.length === 0 || (own!.some((key) => secrets.has(key)) && !ownMissing.some((key) => secrets.has(key))));
  return { enabled, testable, missingFields, credentialErrors, unreadableKey: unreadable.length > 0, environment, ...(blockedReason ? { blockedReason } : {}) };
}

/** Rejects when the signal aborts first: the kernel's deadline applies to app calls too. */
export function withSignal<T>(work: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (!signal) return work;
  if (signal.aborted) return Promise.reject(signal.reason ?? new Error("aborted"));
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(signal.reason ?? new Error("aborted"));
    signal.addEventListener("abort", abort, { once: true });
    work.then(
      (value) => { signal.removeEventListener("abort", abort); resolve(value); },
      (error: unknown) => { signal.removeEventListener("abort", abort); reject(error); },
    );
  });
}
