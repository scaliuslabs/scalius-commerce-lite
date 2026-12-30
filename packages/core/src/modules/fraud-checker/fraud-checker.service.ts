// src/modules/fraud-checker/fraud-checker.service.ts
// The merchant's fraud checkers (`fraud-checker` settings rows, each value
// encrypted whole) and the phone lookup through the fraud port. A row names
// an installed app's fraud provider (`providerType: "<plugin id>:<provider
// id>"`), whose credentials live in the app's settings; the lookup goes
// through the first active row, reaching the app through the request's
// AppProviders. A manual tool on the order page: it advises, it never blocks.

import { normalizeMarketCountry } from "@scalius/shared/markets";
import { parsePhoneNumberFromString } from "@scalius/shared/customer-utils";
import { providerErrorOf, providerServesCountry, type CourierHistory } from "@scalius/shared/plugins/providers";
import { settings } from "@scalius/database/schema";
import type { Database } from "@scalius/database/client";
import { eq, and, desc, sql } from "drizzle-orm";
import { nanoid } from "nanoid";
import { encryptCredential, readStoredCredentialStrict, type CredentialOwner } from "@scalius/core/utils/credential-encryption";
import {
  NotFoundError,
  ValidationError,
  ServiceUnavailableError,
} from "@scalius/core/errors";
import { isAppProviderId, resolveAppProvider, type AppProviders } from "../../integrations/provider-port";
import type { FraudProvider } from "./provider";

export interface FraudCheckerProvider {
  id: string;
  name: string;
  isActive: boolean;
  /** The app provider (`<plugin id>:<provider id>`) the row looks up through. */
  providerType: string;
}

/** A row as stored (decrypted). */
interface StoredRow {
  name: string;
  isActive: boolean;
  providerType?: string;
}

const CATEGORY = "fraud-checker";

/** A provider's stored row decrypts only under its own settings key. */
function rowOwner(providerId: string): CredentialOwner {
  return { table: "settings", row: `${CATEGORY}:${providerId}`, field: "value" };
}

async function parseStoredRow(providerId: string, value: string, encryptionKey?: string): Promise<StoredRow | null> {
  try {
    const read = await readStoredCredentialStrict(value, encryptionKey, "Fraud checker provider credentials", rowOwner(providerId));
    if (read.error) return null;
    const parsed = JSON.parse(read.value) as StoredRow;
    return parsed && typeof parsed === "object" && typeof parsed.name === "string" ? parsed : null;
  } catch {
    return null;
  }
}

/** A stored row as the dashboard and the lookup read it; null for a type that names no app provider. */
function toProvider(id: string, row: StoredRow): FraudCheckerProvider | null {
  const providerType = row.providerType ?? "";
  if (!isAppProviderId(providerType)) return null;
  return { id, name: row.name, isActive: row.isActive === true, providerType };
}

/**
 * Get all fraud checker providers
 */
export async function getFraudProviders(
  db: Database,
  encryptionKey?: string,
  options?: { limit: number; offset: number },
): Promise<FraudCheckerProvider[]> {
  const baseQuery = db
    .select()
    .from(settings)
    .where(eq(settings.category, CATEGORY))
    .orderBy(desc(settings.updatedAt), desc(settings.key));
  const providerSettings = options
    ? await baseQuery
      .limit(Math.max(1, Math.min(options.limit, 21)))
      .offset(Math.max(0, options.offset))
    : await baseQuery;

  const providers = await Promise.all(providerSettings.map(async (setting) => {
    const data = await parseStoredRow(setting.key, setting.value, encryptionKey);
    return data ? toProvider(setting.key, data) : null;
  }));
  return providers.filter((provider): provider is FraudCheckerProvider => provider !== null);
}

/**
 * Get a specific provider by ID
 */
export async function getFraudProvider(
  db: Database,
  id: string,
  encryptionKey?: string,
): Promise<FraudCheckerProvider | null> {
  const [setting] = await db
    .select()
    .from(settings)
    .where(and(eq(settings.category, CATEGORY), eq(settings.key, id)));
  if (!setting) return null;
  const data = await parseStoredRow(setting.key, setting.value, encryptionKey);
  return data ? toProvider(setting.key, data) : null;
}

/**
 * Save a fraud checker row (create or update). It names an app provider only;
 * the caller checks that an installed app declares it.
 */
export async function saveFraudProvider(
  db: Database,
  provider: { id?: string; name: string; /** Omitted: on for a new one, kept on an edit. */ isActive?: boolean; providerType: string },
  encryptionKey: string,
): Promise<FraudCheckerProvider> {
  if (!encryptionKey) {
    throw new ServiceUnavailableError("CREDENTIAL_ENCRYPTION_KEY is required to store provider credentials.");
  }
  if (!provider.name?.trim()) throw new ValidationError("Missing required fields: name");
  if (!isAppProviderId(provider.providerType)) {
    throw new ValidationError(`Unsupported fraud checker provider type: ${provider.providerType}`);
  }
  const providerId = provider.id || nanoid();
  const existing = await getFraudProvider(db, providerId, encryptionKey);
  const stored: StoredRow = { name: provider.name, isActive: provider.isActive ?? existing?.isActive ?? true, providerType: provider.providerType };
  const storedValue = await encryptCredential(JSON.stringify(stored), encryptionKey, rowOwner(providerId));

  if (existing) {
    await db
      .update(settings)
      .set({ value: storedValue, updatedAt: sql`unixepoch()` })
      .where(and(eq(settings.category, CATEGORY), eq(settings.key, providerId)));
  } else {
    const present = await db
      .select({ key: settings.key })
      .from(settings)
      .where(and(eq(settings.category, CATEGORY), eq(settings.key, providerId)))
      .get();
    // A row this key cannot read is never replaced blindly.
    if (present) throw new ValidationError("This fraud checker could not be read. Delete it and add it again.");
    await db.insert(settings).values({
      id: nanoid(),
      key: providerId,
      category: CATEGORY,
      type: "json",
      value: storedValue,
      updatedAt: sql`unixepoch()`,
    });
  }

  return { id: providerId, ...stored, providerType: provider.providerType };
}

/**
 * Delete a fraud checker provider
 */
export async function deleteFraudProvider(db: Database, id: string): Promise<boolean> {
  const existing = await db
    .select({ key: settings.key })
    .from(settings)
    .where(and(eq(settings.category, CATEGORY), eq(settings.key, id)))
    .get();
  if (!existing) {
    throw new NotFoundError(`Fraud checker provider "${id}" not found`);
  }

  await db
    .delete(settings)
    .where(and(eq(settings.category, CATEGORY), eq(settings.key, id)));
  return true;
}

/** The row's app provider, or why it cannot be used now (merchant-facing). */
async function fraudProviderFor(
  row: FraudCheckerProvider,
  apps: AppProviders | undefined,
): Promise<{ provider: FraudProvider; issue: null } | { provider: null; issue: string }> {
  return resolveAppProvider(apps, "courier_history", row.providerType);
}

/**
 * Test a provider connection with the checker's own test. A checker without
 * one, or whose app cannot be used now, says so.
 */
export async function testFraudProvider(
  db: Database,
  id: string,
  encryptionKey?: string,
  apps?: AppProviders,
): Promise<{ success: boolean; message: string }> {
  const row = await getFraudProvider(db, id, encryptionKey);
  if (!row) {
    throw new NotFoundError(`Fraud checker provider "${id}" not found`);
  }
  const choice = await fraudProviderFor(row, apps);
  if (!choice.provider) return { success: false, message: choice.issue };
  if (!choice.provider.testConnection) return { success: false, message: `${choice.provider.label} offers no connection test.` };
  try {
    const result = await choice.provider.testConnection({}, {});
    return { success: result.ok, message: result.message };
  } catch (error: unknown) {
    return { success: false, message: providerErrorOf(error)?.message ?? "Connection failed" };
  }
}

/**
 * What a lookup gives: the provider's check; or, when the buyer is in a
 * country the provider does not know (MARKETS-DESIGN step 3a), no call at all
 * and the reason; or, when the checker cannot answer now, why: its app is not
 * installed, active or set up (no call), or the service itself refused the
 * key, the number or did not answer (the port's ProviderError, in its words).
 */
export type FraudLookupResult =
  | { status: "checked"; check: CourierHistory }
  | { status: "country_unsupported"; provider: string; countryCode: string | null }
  | { status: "unavailable"; provider: string; reason: string };

/** The buyer's country: the order's shipping country, else the phone's. */
function lookupCountry(phone: string, countryCode: string | null | undefined): string | null {
  const given = normalizeMarketCountry(countryCode);
  if (given) return given;
  try {
    return parsePhoneNumberFromString(phone)?.country ?? null;
  } catch {
    return null;
  }
}

/**
 * Look a phone up with one saved checker. A provider's own merchant-facing
 * error (the port's ProviderError) is an answer; anything else is masked.
 */
export async function fraudLookup(
  row: FraudCheckerProvider,
  phone: string,
  apps?: AppProviders,
  options: { countryCode?: string | null } = {},
): Promise<FraudLookupResult> {
  const choice = await fraudProviderFor(row, apps);
  if (!choice.provider) return { status: "unavailable", provider: row.name, reason: choice.issue };
  const provider = choice.provider;
  const country = lookupCountry(phone, options.countryCode);
  if (!providerServesCountry(provider.countries, country)) {
    return { status: "country_unsupported", provider: provider.label, countryCode: country };
  }
  try {
    return { status: "checked", check: await provider.check({ phone }, {}) };
  } catch (error: unknown) {
    const failure = providerErrorOf(error);
    if (failure) return { status: "unavailable", provider: provider.label, reason: failure.message };
    throw new ServiceUnavailableError("Fraud check lookup failed");
  }
}

/**
 * Lookup fraud data using the first active provider. `countryCode` is the
 * order's shipping country (else the phone's country is used).
 */
export async function fraudLookupWithActiveProvider(
  db: Database,
  phone: string,
  encryptionKey?: string,
  apps?: AppProviders,
  options: { countryCode?: string | null } = {},
): Promise<FraudLookupResult> {
  const providers = await getFraudProviders(db, encryptionKey);
  const activeProvider = providers.find((p) => p.isActive);

  if (!activeProvider) {
    throw new NotFoundError(
      "No active fraud checker provider configured",
    );
  }

  return fraudLookup(activeProvider, phone, apps, options);
}
