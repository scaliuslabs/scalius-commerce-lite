// What an app leaves in the store, and the one delete of it
// (packages/plugin-sdk/docs/apps.md, "Uninstalling"). Everything an app owns is keyed
// by its plugin id, not by the installation row: its object types (namespace)
// and records, custom fields (namespace) and values, key/value data, the
// customer roles it granted, its background jobs, the catalogue items it
// created (`app_resource_owners`), its webhook endpoints, logs, delivery,
// cron and data-update history. An uninstall that keeps data also keeps the
// app's name and settings in `system_kv` (`plugin-retained:<id>`), so a
// reinstall picks its settings up again and the dashboard can name the data
// of an app that is no longer installed (any source, including a bundled app
// removed from the deployment). Reinstalling reclaims all of it: every
// reader keys on the plugin id. So kept data belongs to the key that signed
// the release that wrote it (none for unsigned or bundled code), and only a
// release with that key reclaims it on its own (security audit N4). A
// release under the id from another key, or a move between a signed upload
// and unsigned or bundled code, is held while the data is kept: the group
// lists here with its owner key, and a Super Admin either deletes the data
// (the release installs clean) or hands it over to the waiting release's key
// (`handOverRemovedAppData`; it then reclaims everything). With nothing kept
// that another release could read, nothing is held.
//
// `appDataDeleteStatements` is the one delete, used by an uninstall that does
// not keep data and by "Delete data" on a removed app's group. Catalogue
// items the app created are not deleted here: the caller runs the staff
// permanent delete on the trashed ones (its rules hold) and the rest become
// the store's own when their ownership rows go.

import type { Database } from "@scalius/database/client";
import { buildBatchGuard, holdRow, isBatchGuardError, safeBatch } from "@scalius/database/client";
import {
  APP_JOB_RUN_KIND,
  appResourceOwners,
  bulkRuns,
  customFieldDefinitions,
  objectTypes,
  pluginCronRuns,
  pluginCustomerRoles,
  pluginEventDeliveries,
  pluginInstallations,
  pluginKv,
  pluginLogEntries,
  pluginMigrations,
  systemKv,
  themeSettings,
  themeSettingsDrafts,
  webhookSubscriptions,
  type AppOwnedResourceType,
  type PluginInstallationSource,
} from "@scalius/database/schema";
import { and, asc, count, eq, ne, sql, type SQL } from "drizzle-orm";
import { endAppFilesStatements } from "../app-files";
import { listObjectTypes } from "../objects";
import { startsWithText } from "../../utils/text-match";
import { appJobKeyPrefix, appJobRowsCondition, openAppJobsKey } from "./app-jobs";
import { PluginError } from "./errors";

const RETAINED_PREFIX = "plugin-retained:";
const MAX_NAME = 80;

/** The `system_kv` key that keeps a removed app's name and settings. */
export function retainedAppKey(pluginId: string): string {
  return `${RETAINED_PREFIX}${pluginId}`;
}

/** What an uninstall that keeps data remembers about the app. */
export interface RetainedApp {
  /** The app's name when it was removed. */
  name: string;
  version: string;
  source: PluginInstallationSource;
  /** The developer key it was installed with: a reinstall under another key gets no secret back. */
  signerKeyId: string | null;
  /** Stored settings (secrets stay sealed). */
  settings: Record<string, unknown>;
  /** Whether any setting differed from its default. */
  settingsCustomized: boolean;
  /** Epoch seconds. */
  removedAt: number;
  /** Advances with every removal: the precondition of "Delete data". */
  revision: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseRetained(value: string): RetainedApp | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    return null;
  }
  if (!isRecord(parsed) || typeof parsed.name !== "string" || !Number.isSafeInteger(parsed.revision) || (parsed.revision as number) < 1) return null;
  const source = parsed.source === "bundled" || parsed.source === "registry" || parsed.source === "upload" ? parsed.source : "upload";
  return {
    name: parsed.name.trim().slice(0, MAX_NAME) || "",
    version: typeof parsed.version === "string" ? parsed.version : "",
    source,
    signerKeyId: typeof parsed.signerKeyId === "string" ? parsed.signerKeyId : null,
    settings: isRecord(parsed.settings) ? parsed.settings : {},
    settingsCustomized: parsed.settingsCustomized === true,
    removedAt: Number.isSafeInteger(parsed.removedAt) ? parsed.removedAt as number : 0,
    revision: parsed.revision as number,
  };
}

/** The retained record and its stored text (the delete's compare-and-set value); null when none. */
export async function readRetainedApp(db: Database, pluginId: string): Promise<{ stored: string; app: RetainedApp | null } | null> {
  const row = await db.select({ value: systemKv.value }).from(systemKv).where(eq(systemKv.key, retainedAppKey(pluginId))).get();
  return row ? { stored: row.value, app: parseRetained(row.value) } : null;
}

/** Writes (or replaces) the retained record of an app being uninstalled with its data kept. */
export function retainAppStatement(
  db: Database,
  pluginId: string,
  app: Omit<RetainedApp, "revision" | "removedAt">,
  previousRevision: number,
) {
  const value = JSON.stringify({
    ...app,
    name: app.name.trim().slice(0, MAX_NAME),
    removedAt: Math.floor(Date.now() / 1000),
    revision: previousRevision + 1,
  });
  return db.insert(systemKv).values({ key: retainedAppKey(pluginId), value, expiresAt: null })
    .onConflictDoUpdate({ target: systemKv.key, set: { value: sql`excluded.value`, expiresAt: null } });
}

/** Forgets the retained record (a reinstall took it, or the data was deleted). */
export function forgetRetainedAppStatement(db: Database, pluginId: string) {
  return db.delete(systemKv).where(eq(systemKv.key, retainedAppKey(pluginId)));
}

const CARD_FIELD_GUARD = "app_data_card_field";

/**
 * True while the published or draft theme shows one of the app's own product
 * fields (`<plugin id>.<key>`) in its Product card fields. Every theme save
 * and publish requires each card field to be a storefront-visible product
 * field, so deleting the app's definitions then would refuse every later
 * theme save: the delete is refused instead, as a custom-field delete is
 * (`custom_field_in_theme`, custom-fields.service.ts).
 */
const qualifiedField = sql`${customFieldDefinitions.namespace} || '.' || ${customFieldDefinitions.key}`;

/** The app's product field definitions that the published or draft theme lists in its Product card fields. */
function appCardFieldsInTheme(pluginId: string): SQL {
  return sql`${customFieldDefinitions.namespace} = ${pluginId} AND ${customFieldDefinitions.ownerType} = 'product' AND (
    EXISTS (SELECT 1 FROM ${themeSettings}, json_each(${themeSettings.colors}, '$.blocks.card.fields') AS card_field WHERE CAST(card_field.value AS TEXT) = ${qualifiedField})
    OR EXISTS (SELECT 1 FROM ${themeSettingsDrafts}, json_each(${themeSettingsDrafts.theme}, '$.blocks.card.fields') AS card_field WHERE CAST(card_field.value AS TEXT) = ${qualifiedField}))`;
}

function appCardFieldInThemeSql(pluginId: string): SQL {
  return sql`EXISTS (SELECT 1 FROM ${customFieldDefinitions} WHERE ${appCardFieldsInTheme(pluginId)})`;
}

/** The first of the app's product fields the draft or live theme shows on cards, or null. */
async function readAppCardFieldInTheme(db: Database, pluginId: string): Promise<string | null> {
  const row = await db.get<{ field: string } | undefined>(sql`SELECT ${qualifiedField} AS field FROM ${customFieldDefinitions}
    WHERE ${appCardFieldsInTheme(pluginId)} ORDER BY ${customFieldDefinitions.key} LIMIT 1`);
  return row?.field ?? null;
}

/**
 * Refuses deleting the app's data (`custom_field_in_theme`, 409) while the
 * draft or live theme shows one of its product fields on cards, naming the
 * field. Call it before the delete (and before the app's uninstall hook), and
 * again when the delete's batch guard fails.
 */
export async function assertAppDataDeletable(db: Database, pluginId: string): Promise<void> {
  const field = await readAppCardFieldInTheme(db, pluginId);
  if (field === null) return;
  throw new PluginError(
    "custom_field_in_theme",
    `Your theme shows ${field} on product cards, and deleting this app's data would delete that field. Remove it from Product card fields in the theme editor and publish, then try again, or keep the app's data.`,
    { field, usedIn: "theme.blocks.card.fields" },
  );
}

/**
 * A delete batch's reading of its own failure: its card-field guard failed (a
 * theme saved since `assertAppDataDeletable` shows one of the app's product
 * fields on cards). Refused as that check refuses (`custom_field_in_theme`,
 * 409), naming the field it now finds; a theme changed back since still
 * refuses this attempt, and a retry deletes. Any other failure is the caller's.
 */
export async function refuseAppDataDeleteInTheme(db: Database, pluginId: string, error: unknown): Promise<void> {
  if (!isBatchGuardError(error, CARD_FIELD_GUARD)) return;
  await assertAppDataDeletable(db, pluginId);
  throw new PluginError(
    "custom_field_in_theme",
    "Your theme showed one of this app's product fields on product cards while its data was being deleted. Try again.",
    { usedIn: "theme.blocks.card.fields" },
  );
}

/**
 * Every statement that permanently deletes what the app owns, for one batch.
 * Records go with their object types and custom-field values with their
 * definitions (cascades, so their cache-dependency triggers fire). The first
 * asks, with the theme and its draft held: a theme saved since `assertAppDataDeletable` that shows one of
 * the app's product fields on cards stops the whole batch.
 */
export function appDataDeleteStatements(db: Database, pluginId: string) {
  return [
    holdRow(db, themeSettings, sql`1 = 1`),
    holdRow(db, themeSettingsDrafts, sql`1 = 1`),
    buildBatchGuard(db, sql`NOT ${appCardFieldInThemeSql(pluginId)}`, CARD_FIELD_GUARD),
    db.delete(pluginKv).where(eq(pluginKv.pluginId, pluginId)),
    db.delete(pluginLogEntries).where(eq(pluginLogEntries.pluginId, pluginId)),
    db.delete(pluginEventDeliveries).where(eq(pluginEventDeliveries.pluginId, pluginId)),
    db.delete(pluginCronRuns).where(eq(pluginCronRuns.pluginId, pluginId)),
    // Its data is gone, so a reinstall runs every data update again.
    db.delete(pluginMigrations).where(eq(pluginMigrations.pluginId, pluginId)),
    // Plugin namespaces are plugin ids; values cascade.
    db.delete(customFieldDefinitions).where(eq(customFieldDefinitions.namespace, pluginId)),
    // Its object types and, by cascade, their records.
    db.delete(objectTypes).where(eq(objectTypes.namespace, pluginId)),
    // The roles it granted customers and its background jobs.
    db.delete(pluginCustomerRoles).where(eq(pluginCustomerRoles.pluginId, pluginId)),
    db.delete(bulkRuns).where(appJobRowsCondition(pluginId)),
    db.delete(systemKv).where(eq(systemKv.key, openAppJobsKey(pluginId))),
    // Which catalogue items it created: the items themselves stay the store's.
    db.delete(appResourceOwners).where(eq(appResourceOwners.pluginId, pluginId)),
    db.delete(webhookSubscriptions).where(eq(webhookSubscriptions.pluginId, pluginId)),
    // Its files end now; the sweep removes them and their bytes.
    ...endAppFilesStatements(db, pluginId),
    forgetRetainedAppStatement(db, pluginId),
  ];
}

/** The catalogue items an app created that sit in the trash: what its data delete permanently deletes. */
export async function listAppCreatedResources(db: Database, pluginId: string): Promise<Array<{ type: AppOwnedResourceType; id: string }>> {
  return db.select({ type: appResourceOwners.resourceType, id: appResourceOwners.resourceId })
    .from(appResourceOwners)
    .where(eq(appResourceOwners.pluginId, pluginId))
    .orderBy(asc(appResourceOwners.resourceType), asc(appResourceOwners.resourceId))
    .all();
}

/** One removed app's data, as the dashboard lists it. */
export interface RemovedAppData {
  pluginId: string;
  /** The app's name when it was removed; its id when the store never recorded one. */
  name: string;
  removedAt: number | null;
  /** The "Delete data" precondition: 0 when the store kept no record of the removal. */
  revision: number;
  /**
   * The key the data belongs to: the signer of the release that kept it
   * (null: unsigned or bundled code, or no record). Only a release signed
   * with it reclaims the data on its own.
   */
  signerKeyId: string | null;
  objectTypes: number;
  records: number;
  /** Object types the dashboard lists (`admin` read or edit), with their handles. */
  objectTypeHandles: string[];
  customFields: number;
  keyValues: number;
  customerRoles: number;
  jobs: number;
  /** Catalogue items it created (they stay; trashed ones are deleted with the data). */
  catalogItems: number;
  settings: boolean;
}

function emptyGroup(pluginId: string): RemovedAppData {
  return {
    pluginId,
    name: pluginId,
    removedAt: null,
    revision: 0,
    signerKeyId: null,
    objectTypes: 0,
    records: 0,
    objectTypeHandles: [],
    customFields: 0,
    keyValues: 0,
    customerRoles: 0,
    jobs: 0,
    catalogItems: 0,
    settings: false,
  };
}

/**
 * The data of every app that is no longer installed, by app, in name order.
 * Reads one grouped count per kind (index ranges keyed by plugin id); an app
 * whose only trace is history (logs, deliveries) or untouched settings is
 * not listed.
 */
export async function listRemovedAppData(db: Database, options: { pluginId?: string } = {}): Promise<RemovedAppData[]> {
  const installed = new Set((await db.select({ id: pluginInstallations.pluginId }).from(pluginInstallations).all()).map((row) => row.id));
  const groups = new Map<string, RemovedAppData>();
  const group = (pluginId: string) => {
    if (installed.has(pluginId)) return null;
    if (options.pluginId !== undefined && pluginId !== options.pluginId) return null;
    let entry = groups.get(pluginId);
    if (!entry) groups.set(pluginId, entry = emptyGroup(pluginId));
    return entry;
  };
  for (const type of await listObjectTypes(db)) {
    if (type.namespace === "custom") continue;
    const entry = group(type.namespace);
    if (!entry) continue;
    entry.objectTypes += 1;
    entry.records += type.recordCount;
    if (type.admin !== "none") entry.objectTypeHandles.push(type.handle);
  }
  const counted = async (
    rows: Promise<Array<{ id: string | null; n: number }>>,
    field: "customFields" | "keyValues" | "customerRoles" | "jobs" | "catalogItems",
  ) => {
    for (const row of await rows) {
      const entry = row.id ? group(row.id) : null;
      if (entry) entry[field] += Number(row.n);
    }
  };
  await counted(db.select({ id: customFieldDefinitions.namespace, n: count() }).from(customFieldDefinitions)
    .where(ne(customFieldDefinitions.namespace, "custom")).groupBy(customFieldDefinitions.namespace).all(), "customFields");
  await counted(db.select({ id: pluginKv.pluginId, n: count() }).from(pluginKv).groupBy(pluginKv.pluginId).all(), "keyValues");
  await counted(db.select({ id: pluginCustomerRoles.pluginId, n: count() }).from(pluginCustomerRoles)
    .groupBy(pluginCustomerRoles.pluginId).all(), "customerRoles");
  await counted(db.select({ id: appResourceOwners.pluginId, n: count() }).from(appResourceOwners)
    .groupBy(appResourceOwners.pluginId).all(), "catalogItems");
  // App job keys are `app:<plugin id>:<job>:...` (app-jobs.ts); plugin ids hold no `:`.
  const jobPrefix = appJobKeyPrefix("").slice(0, -1);
  // Inlined, so the selected and grouped expressions are the same text on every provider;
  // PostgreSQL's substr takes an int length, and instr answers a bigint there.
  const start = sql.raw(String(jobPrefix.length + 1));
  const jobOwner = sql<string>`substr(${bulkRuns.operationKey}, ${start}, CAST(instr(substr(${bulkRuns.operationKey}, ${start}), ':') AS int) - 1)`;
  await counted(db.select({ id: jobOwner, n: count() }).from(bulkRuns)
    .where(and(eq(bulkRuns.kind, APP_JOB_RUN_KIND), startsWithText(bulkRuns.operationKey, jobPrefix)))
    .groupBy(jobOwner).all(), "jobs");
  const retained = await db.select({ key: systemKv.key, value: systemKv.value }).from(systemKv)
    .where(startsWithText(systemKv.key, RETAINED_PREFIX)).all();
  for (const row of retained) {
    const pluginId = row.key.slice(RETAINED_PREFIX.length);
    const app = parseRetained(row.value);
    if (installed.has(pluginId) || !app) continue;
    const entry = groups.get(pluginId) ?? (app.settingsCustomized ? group(pluginId) : null);
    if (!entry) continue;
    if (app.name) entry.name = app.name;
    entry.removedAt = app.removedAt || null;
    entry.revision = app.revision;
    entry.signerKeyId = app.signerKeyId;
    entry.settings = app.settingsCustomized;
  }
  return [...groups.values()]
    .filter((entry) => entry.objectTypes + entry.customFields + entry.keyValues + entry.customerRoles + entry.jobs + entry.catalogItems > 0 || entry.settings)
    .map((entry) => ({ ...entry, objectTypeHandles: entry.objectTypeHandles.sort() }))
    .sort((left, right) => left.name.localeCompare(right.name, "en") || left.pluginId.localeCompare(right.pluginId, "en"));
}

const NOT_INSTALLED_GUARD = "app_data_installed";
const RETAINED_GUARD = "app_data_changed";

/** One removed app's kept data (null: it keeps nothing another release could read). */
export async function removedAppDataOf(db: Database, pluginId: string): Promise<RemovedAppData | null> {
  return (await listRemovedAppData(db, { pluginId }))[0] ?? null;
}

/**
 * A Super Admin hands a removed app's kept data over to another key
 * (`signerKeyId`; null for unsigned or bundled code): the next release of the
 * app signed with that key reclaims it, settings included, as the original
 * developer's would. For moving an app between sources (a signed upload to
 * the store's own bundled code) or to a developer's new key. Refused while
 * the app is installed or once the group changed since `expectedRevision`.
 */
export async function handOverRemovedAppData(
  db: Database,
  pluginId: string,
  input: { expectedRevision: number; signerKeyId: string | null },
): Promise<{ revision: number }> {
  const changed = (currentRevision: number) => new PluginError(
    "installation_revision_conflict",
    `The data of ${pluginId} changed since revision ${input.expectedRevision}; reload and try again.`,
    { currentRevision },
  );
  if (await db.select({ id: pluginInstallations.pluginId }).from(pluginInstallations).where(eq(pluginInstallations.pluginId, pluginId)).get()) {
    throw new PluginError("installation_exists", `${pluginId} is installed and owns its data.`);
  }
  const retained = await readRetainedApp(db, pluginId);
  if (!retained?.app) {
    // No record: nothing names an owner, so any release reclaims the data already.
    if (input.expectedRevision !== 0) throw changed(0);
    return { revision: 0 };
  }
  if (retained.app.revision !== input.expectedRevision) throw changed(retained.app.revision);
  const revision = retained.app.revision + 1;
  const value = JSON.stringify({ ...retained.app, signerKeyId: input.signerKeyId, revision });
  try {
    await safeBatch(db, [
      buildBatchGuard(db, sql`NOT EXISTS (SELECT 1 FROM ${pluginInstallations} WHERE ${pluginInstallations.pluginId} = ${pluginId})`, NOT_INSTALLED_GUARD),
      buildBatchGuard(db, sql`EXISTS (SELECT 1 FROM ${systemKv} WHERE ${systemKv.key} = ${retainedAppKey(pluginId)} AND ${systemKv.value} = ${retained.stored})`, RETAINED_GUARD),
      db.update(systemKv).set({ value }).where(eq(systemKv.key, retainedAppKey(pluginId))),
    ] as never);
  } catch (error) {
    if (isBatchGuardError(error, NOT_INSTALLED_GUARD)) throw new PluginError("installation_exists", `${pluginId} is installed and owns its data.`);
    if (isBatchGuardError(error, RETAINED_GUARD)) throw changed((await readRetainedApp(db, pluginId))?.app?.revision ?? 0);
    throw error;
  }
  return { revision };
}

/**
 * Permanently deletes the data of an app that is not installed, if it is
 * still what the caller saw: `expectedRevision` is the listed `revision`
 * (0 when the store kept no record of the removal). Refused while the app is
 * installed (it owns its data again) or once it was removed again since.
 */
export async function deleteRemovedAppData(db: Database, pluginId: string, expectedRevision: number): Promise<void> {
  const changed = (currentRevision: number) => new PluginError(
    "installation_revision_conflict",
    `The data of ${pluginId} changed since revision ${expectedRevision}; reload and try again.`,
    { currentRevision },
  );
  const installedAgain = () => new PluginError("installation_exists", `${pluginId} is installed again and owns its data; uninstall it to delete the data.`);
  if (await db.select({ id: pluginInstallations.pluginId }).from(pluginInstallations).where(eq(pluginInstallations.pluginId, pluginId)).get()) {
    throw installedAgain();
  }
  const retained = await readRetainedApp(db, pluginId);
  // A record this release cannot read lists as 0; the batch still compares its stored text.
  const current = retained?.app?.revision ?? 0;
  if (current !== expectedRevision) throw changed(current);
  await assertAppDataDeletable(db, pluginId);
  const keyMatches = retained
    ? sql`EXISTS (SELECT 1 FROM ${systemKv} WHERE ${systemKv.key} = ${retainedAppKey(pluginId)} AND ${systemKv.value} = ${retained.stored})`
    : sql`NOT EXISTS (SELECT 1 FROM ${systemKv} WHERE ${systemKv.key} = ${retainedAppKey(pluginId)})`;
  try {
    await safeBatch(db, [
      buildBatchGuard(db, sql`NOT EXISTS (SELECT 1 FROM ${pluginInstallations} WHERE ${pluginInstallations.pluginId} = ${pluginId})`, NOT_INSTALLED_GUARD),
      buildBatchGuard(db, keyMatches, RETAINED_GUARD),
      ...appDataDeleteStatements(db, pluginId),
    ] as never);
  } catch (error) {
    if (isBatchGuardError(error, NOT_INSTALLED_GUARD) && await db.select({ id: pluginInstallations.pluginId }).from(pluginInstallations).where(eq(pluginInstallations.pluginId, pluginId)).get()) {
      throw installedAgain();
    }
    // A theme saved meanwhile that shows one of the app's fields on cards.
    await refuseAppDataDeleteInTheme(db, pluginId, error);
    if (isBatchGuardError(error, RETAINED_GUARD)) throw changed((await readRetainedApp(db, pluginId))?.app?.revision ?? 0);
    throw error;
  }
}
