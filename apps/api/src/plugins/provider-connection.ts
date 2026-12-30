// The last connection test of each app provider (QA round 1, m17): a
// provider that offers `testConnection` is "Ready" only after a test passed
// with the settings it has now; until then it is "Set up (not tested)".
//
// A test runs when the merchant asks (Test connection), and before a service
// is put in front of buyers or keeps being there with new settings
// (`requireAnsweringProvider`): page loads and checkout read the stored
// outcome or nothing, and never call a provider for it. One `system_kv` row per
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
import { providerErrorOf, qualifiedProviderId, type ProviderErrorCategory } from "@scalius/shared/plugins/providers/kinds";
import { ServiceRefusedError } from "@scalius/core/integrations/service-check";
import { readAppProviderSettings, type AppProviderRuntime } from "./providers/runtime";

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
  /** These settings were accepted by an earlier test; a silent one since leaves that true. */
  accepted?: true;
}

/**
 * A failed call as a test outcome. One that can pass later (`retryable`: no
 * answer in time, unreachable, busy) says nothing about the keys, and reads as
 * no answer: it never takes a service away from buyers.
 */
export function failedConnectionTest(failure: { text: AppText; category: ProviderErrorCategory }): ProviderConnectionTest {
  return { ok: false, message: failure.text, ...(failure.category === "retryable" ? { timedOut: true } : {}) };
}

/** What a provider's service accepted no longer counts: its settings changed while it could not be asked. */
export async function forgetProviderConnection(db: Database, installation: PluginInstallation, declaration: Declaration): Promise<void> {
  await putSystemKv(db, `${KEY_PREFIX}${qualifiedProviderId(installation.pluginId, declaration.id)}`, JSON.stringify({ ok: false, at: 0, fingerprint: "" } satisfies StoredTest));
}

/**
 * The providers whose service accepted exactly the settings they have now.
 * One never tested at all (it has worked since before tests were kept)
 * counts as accepted unless `untested` is false.
 */
export async function acceptedSettings(db: Database, installation: PluginInstallation, declarations: readonly Declaration[], untested = true): Promise<Set<string>> {
  const ids = declarations.map((declaration) => qualifiedProviderId(installation.pluginId, declaration.id));
  const rows = ids.length > 0 ? await getSystemKvMany(db, ids.map((id) => `${KEY_PREFIX}${id}`)) : new Map<string, string>();
  const accepted = new Set<string>();
  for (const [index, declaration] of declarations.entries()) {
    const id = ids[index]!;
    const stored = parseStored(rows.get(`${KEY_PREFIX}${id}`));
    if (stored ? (stored.ok || stored.accepted === true) && stored.fingerprint === await settingsFingerprint(installation, declaration) : untested) accepted.add(id);
  }
  return accepted;
}

export function providerOffersConnectionTest(declaration: Declaration): boolean {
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
          ...(parsed.accepted === true ? { accepted: true as const } : {}),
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
  const accepted = result.ok || (result.timedOut === true && (await acceptedSettings(db, installation, [declaration], false)).size > 0);
  const stored: StoredTest = {
    ok: result.ok,
    at: Math.floor(Date.now() / 1000),
    fingerprint: await settingsFingerprint(installation, declaration),
    ...(accepted ? { accepted: true as const } : {}),
    ...(result.ok ? {} : { message: mapAppText(result.message, (words) => words.slice(0, MESSAGE_MAX)), ...(result.timedOut ? { timedOut: true as const } : {}) }),
  };
  await putSystemKv(db, `${KEY_PREFIX}${qualifiedProviderId(installation.pluginId, declaration.id)}`, JSON.stringify(stored));
}

/** Whether a provider would run with the settings this installation holds: on, approved, complete and readable. */
export async function providerSetup(
  runtime: AppProviderRuntime,
  installation: PluginInstallation,
  declaration: Declaration,
  encryptionKey: string | undefined,
): Promise<{ ready: boolean; testable: boolean; reason: string }> {
  const settings = await readAppProviderSettings(runtime, installation, declaration, encryptionKey);
  return {
    testable: settings.testable,
    ready: settings.enabled && settings.missingFields.length === 0 && settings.credentialErrors.length === 0,
    reason: settings.blockedReason ?? `${declaration.name} is not ready.`,
  };
}

/** Calls the provider's own test with the settings this installation holds, saved or about to be. */
export async function testProviderConnection(
  runtime: AppProviderRuntime,
  installation: PluginInstallation,
  declaration: Declaration,
): Promise<ProviderConnectionTest> {
  try {
    const host = await runtime.host();
    return await host.invokeProvider(installation, declaration.kind, declaration.id, "testConnection", {});
  } catch (error) {
    // The host masks provider messages: they are merchant-safe.
    const failure = providerErrorOf(error);
    if (!failure) throw error;
    return failedConnectionTest(failure);
  }
}

/**
 * Refuses, in the service's own words, a provider that would face buyers with
 * keys it does not accept. One that is not set up yet passes (nothing offers
 * it), and so does one whose app has no test to run. `keepSilent`: a service
 * that gave no answer is returned as it is, for a caller that keeps it off.
 */
export async function requireAnsweringProvider(
  runtime: AppProviderRuntime,
  installation: PluginInstallation,
  declaration: Declaration,
  encryptionKey: string | undefined,
  keepSilent = false,
): Promise<ProviderConnectionTest | null> {
  if (!providerOffersConnectionTest(declaration)) return null;
  if (!(await providerSetup(runtime, installation, declaration, encryptionKey)).ready) return null;
  const result = await testProviderConnection(runtime, installation, declaration);
  if (!result.ok && !(keepSilent && result.timedOut)) throw new ServiceRefusedError(declaration.name, { reason: appTextIn(result.message, runtime.language), timedOut: result.timedOut });
  return result;
}

/**
 * Whether two versions of an installation give a provider the same settings:
 * a save that leaves a service's keys alone never calls it.
 */
export async function sameProviderSettings(before: PluginInstallation, after: PluginInstallation, declaration: Declaration): Promise<boolean> {
  return await settingsFingerprint(before, declaration) === await settingsFingerprint(after, declaration);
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
