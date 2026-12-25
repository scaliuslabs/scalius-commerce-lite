// The last connection test of each app provider (QA round 1, m17): a
// provider that offers `testConnection` is "Ready" only after a test passed
// with the settings it has now; until then it is "Set up (not tested)".
//
// Tests run only when the merchant asks (Test connection): page loads read
// the stored outcome and never call a provider. One `system_kv` row per
// provider (`provider-test:<plugin id>:<provider id>`) holds the outcome, when
// it ran, the provider's merchant-safe message on failure, and a fingerprint
// of the stored settings it ran with. Saving any of the provider's settings
// changes the fingerprint (a secret's ciphertext changes on every save), so
// a test of old keys never vouches for new ones. The fingerprint hashes the
// stored form only: secrets stay ciphertext, never decrypted here.

import type { Database } from "@scalius/database/client";
import type { PluginInstallation } from "@scalius/core/modules/plugins";
import { getSystemKvMany, putSystemKv } from "@scalius/core/utils/system-kv";
import { declaredProviderOperations } from "@scalius/shared/plugins/providers";
import { appTextIn, isAppText, mapAppText, type AppText } from "@scalius/shared/plugins/reader-text";
import { qualifiedProviderId } from "@scalius/shared/plugins/providers/kinds";

type Declaration = PluginInstallation["manifest"]["providers"][number];

const KEY_PREFIX = "provider-test:";
const MESSAGE_MAX = 300;

/** How a provider's connection stands: no test offered, not tested with these settings, or the last result. */
type ProviderConnectionStatus = "none" | "untested" | "passed" | "failed";

export interface ProviderConnection {
  status: ProviderConnectionStatus;
  /** When the test that set `passed` or `failed` ran (ISO). */
  testedAt: string | null;
  /** The provider's answer to a failed test (merchant-safe: the host masks it). */
  message: string | null;
  /** True when the last test failed because no answer came back in time: there is nothing in the answer to fix. */
  timedOut?: boolean;
}

/** A test's outcome as the provider gave it, or as its failure reads. */
export interface ProviderConnectionTest {
  ok: boolean;
  /** Every language the provider gave: the stored outcome is read by whoever opens the page next. */
  message: AppText;
  timedOut?: boolean;
}

interface StoredTest {
  ok: boolean;
  at: number;
  fingerprint: string;
  message?: AppText;
  timedOut?: true;
}

/**
 * A failed call as a test outcome. A timeout is the host's deadline
 * (`provider_timeout`), the platform fetch's (`http_timeout`) or an app's own
 * `<name>_timeout` code (`sslcommerz_timeout`).
 */
export function failedConnectionTest(failure: { text: AppText; code: string }): ProviderConnectionTest {
  return { ok: false, message: failure.text, ...(/(^|_)timeout$/.test(failure.code) ? { timedOut: true } : {}) };
}

function providerOffersConnectionTest(declaration: Declaration): boolean {
  return declaredProviderOperations(declaration).includes("testConnection");
}

/** A hash of the stored settings the provider runs with (its own keys, else every app setting). */
async function settingsFingerprint(installation: PluginInstallation, declaration: Declaration): Promise<string> {
  const keys = declaration.settings ? [...declaration.settings] : installation.manifest.settings.map((field) => field.key);
  const stored = keys.sort().map((key) => [key, installation.storedSettings[key] ?? null]);
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify([installation.pluginId, declaration.id, stored])));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

function parseStored(value: string | null | undefined): StoredTest | null {
  if (!value) return null;
  try {
    const parsed = JSON.parse(value) as Partial<StoredTest>;
    return typeof parsed.ok === "boolean" && typeof parsed.at === "number" && typeof parsed.fingerprint === "string"
      ? {
          ok: parsed.ok,
          at: parsed.at,
          fingerprint: parsed.fingerprint,
          ...(isAppText(parsed.message) ? { message: parsed.message } : {}),
          ...(parsed.timedOut === true ? { timedOut: true as const } : {}),
        }
      : null;
  } catch {
    return null;
  }
}

/** Records the outcome of a test that called the provider. */
export async function recordProviderConnectionTest(
  db: Database,
  installation: PluginInstallation,
  declaration: Declaration,
  result: ProviderConnectionTest,
): Promise<void> {
  const stored: StoredTest = {
    ok: result.ok,
    at: Math.floor(Date.now() / 1000),
    fingerprint: await settingsFingerprint(installation, declaration),
    ...(result.ok ? {} : { message: mapAppText(result.message, (words) => words.slice(0, MESSAGE_MAX)), ...(result.timedOut ? { timedOut: true as const } : {}) }),
  };
  await putSystemKv(db, `${KEY_PREFIX}${qualifiedProviderId(installation.pluginId, declaration.id)}`, JSON.stringify(stored));
}

/** The connection of every given provider of one app, in one read; a failure's message in the reader's `language`. */
export async function providerConnections(
  db: Database,
  installation: PluginInstallation,
  declarations: readonly Declaration[],
  language: string | null | undefined,
): Promise<Map<string, ProviderConnection>> {
  const tested = declarations.filter(providerOffersConnectionTest);
  const ids = tested.map((declaration) => qualifiedProviderId(installation.pluginId, declaration.id));
  const rows = ids.length > 0 ? await getSystemKvMany(db, ids.map((id) => `${KEY_PREFIX}${id}`)) : new Map<string, string>();
  const result = new Map<string, ProviderConnection>();
  for (const declaration of declarations) {
    const id = qualifiedProviderId(installation.pluginId, declaration.id);
    if (!providerOffersConnectionTest(declaration)) {
      result.set(id, { status: "none", testedAt: null, message: null });
      continue;
    }
    const stored = parseStored(rows.get(`${KEY_PREFIX}${id}`));
    if (!stored || stored.fingerprint !== await settingsFingerprint(installation, declaration)) {
      result.set(id, { status: "untested", testedAt: null, message: null });
      continue;
    }
    result.set(id, {
      status: stored.ok ? "passed" : "failed",
      testedAt: new Date(stored.at * 1000).toISOString(),
      message: stored.ok || stored.message === undefined ? null : appTextIn(stored.message, language),
      ...(!stored.ok && stored.timedOut ? { timedOut: true } : {}),
    });
  }
  return result;
}
