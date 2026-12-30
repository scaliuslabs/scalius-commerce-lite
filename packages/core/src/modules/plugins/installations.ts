// Plugin installations (packages/plugin-sdk/docs/apps.md, P1): install, approve and
// activate, turn features on and off, deactivate, update, uninstall, and the
// merchant's settings. Every write is a compare-and-set on `revision`; the
// extension-point registrations are rewritten in the same batch as the
// manifest or grant they derive from.
//
// Features (`manifest.features`): the approved grant records which are on.
// An installation is read through `pluginManifestWithFeatures` and then
// `pluginManifestWithinGrant`, so `installation.manifest` is the app as it
// runs (off features and everything its grant does not cover removed) and
// every runtime reader gates on it; `declaredManifest` keeps the whole
// declaration for the dashboard, updates and the load check.
//
// An update never pauses an app: its new code runs at once under the grant
// it had, narrowed to what the new manifest still asks (a removed capability
// ends with the write); what it asks beyond that waits for a Super Admin
// (`pluginNeedsApproval`) and stays off until approved.

import type { Database } from "@scalius/database/client";
import { buildBatchGuard, chunkInsertRowsForD1, isBatchGuardError, isDatabaseError, safeBatch } from "@scalius/database/client";
import {
  pluginEventDeliveries,
  pluginInstallations,
  webhookSubscriptions,
  bulkRuns,
  permissions,
  pluginMigrations,
  pluginRegistrations,
  rolePermissions,
  salesChannels,
  userPermissions,
  type PluginInstallationRow,
  type PluginInstallationSource,
  type PluginInstallationStatus,
} from "@scalius/database/schema";
import { goneEventSentence, goneEventsOf } from "@scalius/shared/gone";
import { looksLikePlaceholderCredential } from "@scalius/shared/plugins/placeholder-credentials";
import { isPluginLinkValue } from "@scalius/shared/plugins/settings-schema";
import { pluginObjectPatternIssues } from "@scalius/shared/plugins/object-patterns";
import { pluginManifestPolicyIssues } from "@scalius/shared/plugins/manifest-policy";
import { themeTemplateBasesAfterUninstall, themeTemplateBasesBeforeUpdate } from "./template-bases";
import {
  PLUGIN_EXTENSION_RUN,
  PLUGIN_FUNCTION_POINTS,
  FIRST_PARTY_PLUGIN_VENDOR,
  isPluginScope,
  knownPluginFeatures,
  parsePluginManifest,
  pluginCompatibility,
  pluginGrantExpands,
  pluginRequiredQuestions,
  pluginGrantKey,
  pluginGrantRequest,
  pluginFeatureOwners,
  pluginManifestWithFeatures,
  pluginSettingDefaults,
  resolvePluginSettingValues,
  storedPluginSettingTranslations,
  validatePluginSettingTranslations,
  validatePluginSettingValues,
  PLUGIN_SETTING_TRANSLATIONS_KEY,
  type PluginSettingTranslations,
  type PluginFunctionPoint,
  type PluginGrantRequest,
  type PluginManifest,
  type PluginSettingField,
  type PluginSettingValue,
  type PluginSettingValues,
} from "@scalius/shared/plugins";
import { and, asc, eq, getTableColumns, inArray, ne, not, notExists, notInArray, sql } from "drizzle-orm";
import { accessMoved } from "../../auth/rbac/access-step";
import { appPermission } from "../../auth/rbac/app-rights";
import { appSalesChannelId } from "@scalius/shared/sales-channels";
import { PluginError } from "./errors";
import { openAppJobsCondition, releaseTimedAppJobsStatement } from "./app-jobs";
import { PLUGIN_DELIVERY_QUEUE, releaseHeldPluginDeliveriesStatement } from "./held-deliveries";
import {
  appDataDeleteStatements,
  assertAppDataDeletable,
  refuseAppDataDeleteInTheme,
  forgetRetainedAppStatement,
  readRetainedApp,
  removedAppDataOf,
  retainAppStatement,
  type RetainedApp,
} from "./app-data";
import {
  derivePluginSettingsKey,
  isSealedPluginSecret,
  openPluginSecret,
  sealPluginSecret,
} from "./settings-crypto";
import { pluginGrantApproving, pluginGrantWithin, pluginManifestWithinGrant } from "@scalius/shared/plugins/grant-within";
import { MERCHANT_HOSTS_MAX } from "@scalius/shared/plugins/merchant-hosts";
import { pluginLogStatements } from "./logs";
import { readableAppObjects, readsAppObject, type ReadableAppObjects } from "./app-objects";
import { isObjectTypeMoved, listIndexConflict, planAppObjectTypes, prepareAppListIndexes, syncAppObjectTypes } from "../objects";
import { captureEventStartExclusions } from "../events";

/** One function point the store let checkout continue past, who did it and when (unix seconds). */
export interface StoreCheckoutContinue {
  point: PluginFunctionPoint;
  by: string | null;
  at: number;
}

const STORE_CHECKOUT_CONTINUES = "storeCheckoutContinues";

/** The store's list from a stored grant's JSON (absent or malformed: none). */
function parseCheckoutContinues(value: string | null): StoreCheckoutContinue[] {
  const raw = parseJsonObject(value)?.[STORE_CHECKOUT_CONTINUES];
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((entry) => {
    if (!isObject(entry) || typeof entry.point !== "string" || !(PLUGIN_FUNCTION_POINTS as readonly string[]).includes(entry.point)) return [];
    return [{ point: entry.point as PluginFunctionPoint, by: typeof entry.by === "string" ? entry.by : null, at: typeof entry.at === "number" ? entry.at : 0 }];
  });
}

const AGREED_APP_OBJECTS = "agreedAppObjects";

/** The other apps' types a stored grant's yes was given for, each with the time that type was made. */
function parseAgreedAppObjects(value: string | null): Record<string, number> {
  const raw = parseJsonObject(value)?.[AGREED_APP_OBJECTS];
  return isObject(raw) ? Object.fromEntries(Object.entries(raw).filter((entry): entry is [string, number] => typeof entry[1] === "number")) : {};
}

/** One host the store owner agreed the app may send to, who did and when (unix seconds). */
export interface MerchantHost {
  host: string;
  by: string | null;
  at: number;
}

const MERCHANT_HOSTS = "agreedHosts";

function parseMerchantHosts(value: string | null): MerchantHost[] {
  const raw = parseJsonObject(value)?.[MERCHANT_HOSTS];
  return Array.isArray(raw) ? raw.flatMap((entry) => (isObject(entry) && typeof entry.host === "string"
    ? [{ host: entry.host, by: typeof entry.by === "string" ? entry.by : null, at: typeof entry.at === "number" ? entry.at : 0 }] : [])) : [];
}

/** What the store keeps beside a grant. */
interface BesideGrant {
  continues: readonly StoreCheckoutContinue[];
  agreed: Readonly<Record<string, number>>;
  hosts: readonly MerchantHost[];
}

/** The grant columns: the grant, with what the store keeps beside it (the key is the grant's alone). */
function grantColumns(grant: PluginGrantRequest | null, { continues, agreed, hosts }: BesideGrant) {
  if (!grant) return { grantJson: null, grantKey: null };
  // The store's list never approves anything: its points are never blocking in the stored grant.
  const points = new Set<string>(continues.map((entry) => entry.point));
  const stored = { ...grant, blockingFunctions: grant.blockingFunctions.filter((point) => !points.has(point)) };
  // An agreement ends with the name: a type the app stops asking for is agreed to anew.
  const kept = Object.entries(agreed).filter(([name]) => grant.readAppObjects.includes(name));
  return {
    grantJson: JSON.stringify({
      ...stored,
      ...(continues.length > 0 ? { [STORE_CHECKOUT_CONTINUES]: continues } : {}),
      ...(kept.length > 0 ? { [AGREED_APP_OBJECTS]: Object.fromEntries(kept) } : {}),
      ...(grant.merchantHosts && hosts.length > 0 ? { [MERCHANT_HOSTS]: hosts } : {}),
    }),
    grantKey: pluginGrantKey(stored),
  };
}

/** The store's list kept for what `manifest` still asks to block at. */
function continuesStillAsked(continues: readonly StoreCheckoutContinue[], request: PluginGrantRequest): StoreCheckoutContinue[] {
  return continues.filter((entry) => request.blockingFunctions.includes(entry.point));
}

/**
 * What approving the app approves: its request with these features, minus
 * the blockings the store turned off (only the store gives those back,
 * `setPluginFunctionBlocking`). The consent screen shows this and its key.
 */
export function pluginApprovableRequest(
  installation: Pick<PluginInstallation, "declaredManifest" | "checkoutContinues">,
  features: readonly string[],
): PluginGrantRequest {
  const request = pluginGrantRequest(installation.declaredManifest, features);
  const points = new Set<string>(installation.checkoutContinues.map((entry) => entry.point));
  return points.size === 0 ? request : { ...request, blockingFunctions: request.blockingFunctions.filter((point) => !points.has(point)) };
}

export interface PluginInstallation {
  pluginId: string;
  version: string;
  source: PluginInstallationSource;
  bundleSha256: string;
  /**
   * The manifest as the app runs: the base plus the features that are on
   * (`pluginManifestWithFeatures`). Every runtime reader uses this one.
   */
  manifest: PluginManifest;
  /** The manifest as declared, every feature included (dashboard, updates, load check). */
  declaredManifest: PluginManifest;
  /** The features that are on (`grant.features`, declared ones only); none before approval. */
  features: string[];
  /** The approved grant; null until a Super Admin approves one. */
  grant: PluginGrantRequest | null;
  grantKey: string | null;
  /**
   * Function points the store let checkout continue past when they fail
   * (`setPluginFunctionBlocking`): the app asks to block there, was approved
   * to, and the store withdrew it. Stored beside the grant (`grant_json`), so
   * it travels with every grant write; only the store gives the blocking back.
   */
  checkoutContinues: StoreCheckoutContinue[];
  /**
   * The other apps' types the merchant agreed to (`grant.readAppObjects`),
   * each with the time that type was made: the yes is for the type that was
   * there, so one that was not, or was made again since, waits for its own
   * (app-objects.ts). Stored beside the grant.
   */
  agreedAppObjects: Readonly<Record<string, number>>;
  /**
   * The hosts the store owner agreed to, one by one (`allowMerchantHost`),
   * beside the grant: no release or approval adds one, and one taken away
   * stays away.
   */
  merchantHosts: readonly MerchantHost[];
  status: PluginInstallationStatus;
  failureReason: string | null;
  /** Stored setting values: secret fields hold `ps1:` ciphertext. */
  storedSettings: Record<string, unknown>;
  revision: number;
  installedBy: string | null;
  activatedBy: string | null;
  installedAt: number;
  activatedAt: number | null;
  updatedAt: number;
  /** The newest data update that ran (`manifest.migrations`). */
  migratedVersion: number;
  /** The trusted key that verified the bundle (registry or signed upload); null for bundled code and unsigned uploads. */
  signerKeyId: string | null;
  /** Bytes in its storage and key/value data at the last measurement (null: not measured yet). */
  storageBytes: number;
  storageMeasuredAt: number | null;
  /**
   * The merchant's place for the app at each function point it was ordered
   * at, lower first (`functionRunOrder`); a point absent here runs by the
   * manifest's priority after the ordered apps.
   */
  functionRanks: Readonly<Partial<Record<PluginFunctionPoint, number>>>;
}

/** The stored ranks, keeping only function points with a whole, non-negative rank. */
export function parseFunctionRanks(value: string | null | undefined): Partial<Record<PluginFunctionPoint, number>> {
  const parsed = parseJsonObject(value ?? null) ?? {};
  const ranks: Partial<Record<PluginFunctionPoint, number>> = {};
  for (const point of PLUGIN_FUNCTION_POINTS) {
    const rank = parsed[point];
    if (typeof rank === "number" && Number.isSafeInteger(rank) && rank >= 0) ranks[point] = rank;
  }
  return ranks;
}

/** The ranks as stored: function points in their declared order (the one form, so a guard compares text). */
export function serializeFunctionRanks(ranks: Readonly<Partial<Record<PluginFunctionPoint, number>>>): string {
  return JSON.stringify(Object.fromEntries(PLUGIN_FUNCTION_POINTS.flatMap((point) => ranks[point] === undefined ? [] : [[point, ranks[point]]])));
}

const SHA256 = /^[0-9a-f]{64}$/;
const MAX_FAILURE_REASON = 500;

function parseJsonObject(value: string | null): Record<string, unknown> | null {
  if (value === null) return null;
  try {
    const parsed: unknown = JSON.parse(value);
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : null;
  } catch {
    return null;
  }
}

function stringList(value: unknown): string[] | null {
  return Array.isArray(value) && value.every((item) => typeof item === "string") ? [...value] : null;
}

/**
 * A stored grant, or null when absent or malformed (a malformed grant grants
 * nothing: the app waits for a Super Admin to approve it). `installed` is the
 * manifest beside it (null when it no longer reads): a grant written before
 * it named the buyer questions an order cannot be placed without approved
 * those the installed release asks.
 */
export function parseStoredPluginGrant(value: string | null, installed: PluginManifest | null): PluginGrantRequest | null {
  const raw = parseJsonObject(value);
  if (!raw) return null;
  const lists = ["scopes", "allowedHosts", "events", "functions", "blockingFunctions", "providers", "storefrontScripts", "customFieldOwners"] as const;
  const parsed: Partial<Record<(typeof lists)[number], string[]>> = {};
  for (const key of lists) {
    const list = stringList(raw[key]);
    if (!list) return null;
    parsed[key] = list;
  }
  if (!parsed.scopes!.every(isPluginScope)) return null;
  if (typeof raw.publicRoutes !== "boolean" || typeof raw.storefrontSurfaces !== "boolean") return null;
  // Dimensions added later read as their default when a stored grant predates them.
  if (raw.storefrontCode !== undefined && typeof raw.storefrontCode !== "boolean") return null;
  if (raw.storefrontPixel !== undefined && typeof raw.storefrontPixel !== "boolean") return null;
  if (raw.adminScreens !== undefined && typeof raw.adminScreens !== "boolean") return null;
  if (raw.storefrontBuyerPages !== undefined && typeof raw.storefrontBuyerPages !== "boolean") return null;
  const connect = raw.storefrontConnect === undefined ? [] : stringList(raw.storefrontConnect);
  if (connect === null) return null;
  const features = raw.features === undefined ? [] : stringList(raw.features);
  if (features === null) return null;
  const messageRecipients = raw.messageRecipients === undefined ? [] : stringList(raw.messageRecipients);
  if (messageRecipients === null) return null;
  const deviceRoutes = raw.deviceRoutes === undefined ? [] : stringList(raw.deviceRoutes);
  if (deviceRoutes === null) return null;
  const extensions = raw.extensions === undefined ? [] : stringList(raw.extensions);
  if (extensions === null) return null;
  const requiredQuestions = raw.requiredQuestions === undefined
    ? installed ? pluginRequiredQuestions(installed).map((question) => question.id).sort() : []
    : stringList(raw.requiredQuestions);
  if (requiredQuestions === null) return null;
  const lentScopes = raw.lentScopes === undefined ? [] : stringList(raw.lentScopes);
  const readAppObjects = raw.readAppObjects === undefined ? [] : stringList(raw.readAppObjects);
  if (lentScopes === null || readAppObjects === null) return null;
  return {
    ...(parsed as Record<(typeof lists)[number], string[]>),
    publicRoutes: raw.publicRoutes,
    storefrontSurfaces: raw.storefrontSurfaces,
    storefrontCode: raw.storefrontCode === true,
    storefrontConnect: connect,
    storefrontPixel: raw.storefrontPixel === true,
    adminScreens: raw.adminScreens === true,
    storefrontBuyerPages: raw.storefrontBuyerPages === true,
    buyerFiles: raw.buyerFiles === true,
    merchantHosts: raw.merchantHosts === true,
    features,
    messageRecipients,
    deviceRoutes,
    extensions,
    requiredQuestions,
    lentScopes,
    readAppObjects,
  } as PluginGrantRequest;
}

/**
 * A stored manifest read in the current shape. Each step is pure and leaves a
 * current manifest as it is; only the stored row's read shape changes, and
 * its grant still needs approval (`parseStoredPluginGrant`).
 *
 * 1. Before `themeVersion` was required: a template or page preset that does
 *    not state it was written for theme document version 10, as it was read
 *    when it was installed.
 * 2. A `link` setting default the link rule now refuses (it once took any
 *    `/` path) is left out (`readableLinkDefaults`).
 */
export function upgradeStoredPluginManifest(manifest: Record<string, unknown>): Record<string, unknown> {
  return readableLinkDefaults(statedThemeVersions(manifest));
}

/**
 * A `link` setting's default the link rule refuses now (`/api/…`, `/_x/…`, a
 * backslash: it once took any `/` path) is left out, in any settings list the
 * manifest has, so the installed app keeps running and the field reads unset.
 * Installing or updating an app refuses such a default.
 */
function readableLinkDefaults<Value>(value: Value): Value {
  if (Array.isArray(value)) {
    const items = value.map(readableLinkDefaults);
    return (items.some((item, index) => item !== value[index]) ? items : value) as Value;
  }
  if (!isObject(value)) return value;
  if (value.type === "link" && typeof value.default === "string" && !isPluginLinkValue(value.default)) {
    const { default: _refused, ...rest } = value;
    return rest as Value;
  }
  let changed = false;
  const next: Record<string, unknown> = {};
  for (const [key, child] of Object.entries(value)) {
    next[key] = readableLinkDefaults(child);
    if (next[key] !== child) changed = true;
  }
  return (changed ? next : value) as Value;
}

/** The theme document version a stored template or preset without one was read at (`themeVersion` was optional then). */
const STORED_DECLARATION_THEME_VERSION = 10;

function statedThemeVersions(manifest: Record<string, unknown>): Record<string, unknown> {
  const storefront = manifest.storefront;
  if (!isObject(storefront)) return manifest;
  const stated = (list: unknown) => Array.isArray(list)
    ? list.map((entry) => isObject(entry) && entry.themeVersion === undefined ? { ...entry, themeVersion: STORED_DECLARATION_THEME_VERSION } : entry)
    : list;
  if (!Array.isArray(storefront.templates) && !Array.isArray(storefront.pagePresets)) return manifest;
  return {
    ...manifest,
    storefront: {
      ...storefront,
      ...(Array.isArray(storefront.templates) ? { templates: stated(storefront.templates) } : {}),
      ...(Array.isArray(storefront.pagePresets) ? { pagePresets: stated(storefront.pagePresets) } : {}),
    },
  };
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** A row as the runtime reads it; a manifest that no longer parses yields null (the plugin cannot run). */
export function toPluginInstallation(row: PluginInstallationRow): PluginInstallation | null {
  const storedManifest = parseJsonObject(row.manifestJson);
  const manifestJson = storedManifest ? upgradeStoredPluginManifest(storedManifest) : null;
  const parsed = manifestJson ? parsePluginManifest(manifestJson) : null;
  if (!parsed?.ok || parsed.manifest.id !== row.pluginId) return null;
  const grant = parseStoredPluginGrant(row.grantJson, parsed.manifest);
  const features = knownPluginFeatures(parsed.manifest, grant?.features ?? []);
  return {
    pluginId: row.pluginId,
    version: row.version,
    source: row.source,
    bundleSha256: row.bundleSha256,
    manifest: runningPluginManifest(parsed.manifest, features, grant),
    declaredManifest: parsed.manifest,
    features,
    grant,
    grantKey: row.grantKey,
    checkoutContinues: parseCheckoutContinues(row.grantJson),
    agreedAppObjects: parseAgreedAppObjects(row.grantJson),
    merchantHosts: grant?.merchantHosts ? parseMerchantHosts(row.grantJson) : [],
    status: row.status,
    failureReason: row.failureReason,
    storedSettings: parseJsonObject(row.settingsJson) ?? {},
    revision: row.revision,
    installedBy: row.installedBy,
    activatedBy: row.activatedBy,
    installedAt: row.installedAt,
    activatedAt: row.activatedAt,
    updatedAt: row.updatedAt,
    migratedVersion: row.migratedVersion ?? 0,
    signerKeyId: row.signerKeyId ?? null,
    storageBytes: row.storageBytes ?? 0,
    storageMeasuredAt: row.storageMeasuredAt ?? null,
    functionRanks: parseFunctionRanks(row.functionRanks),
  };
}

export async function getPluginInstallation(db: Database, pluginId: string): Promise<PluginInstallation | null> {
  const row = await db.select().from(pluginInstallations).where(eq(pluginInstallations.pluginId, pluginId)).get();
  return row ? toPluginInstallation(row) : null;
}

export async function requirePluginInstallation(db: Database, pluginId: string): Promise<PluginInstallation> {
  const installation = await getPluginInstallation(db, pluginId);
  if (!installation) throw new PluginError("installation_not_found", `Plugin ${pluginId} is not installed.`);
  return installation;
}

export async function listPluginInstallations(db: Database): Promise<PluginInstallation[]> {
  return (await readPluginInstallations(db)).installations;
}

/**
 * An installation row whose stored manifest this release cannot read: the
 * app cannot run, so the runtime skips it, but it is never invisible. The
 * Apps page lists it as failed, and a bundled one is rewritten from the
 * deployed code on the next sync (`updatePluginInstallation` accepts it).
 */
export interface UnreadablePluginInstallation {
  pluginId: string;
  version: string;
  source: PluginInstallationSource;
  status: PluginInstallationStatus;
  failureReason: string | null;
  revision: number;
  /** The stored manifest's name when it has one (the dashboard's label). */
  name: string | null;
  installedAt: number;
  activatedAt: number | null;
  updatedAt: number;
}

function unreadableInstallation(row: PluginInstallationRow): UnreadablePluginInstallation {
  const stored = parseJsonObject(row.manifestJson);
  return {
    pluginId: row.pluginId,
    version: row.version,
    source: row.source,
    status: row.status,
    failureReason: row.failureReason,
    revision: row.revision,
    name: typeof stored?.name === "string" && stored.name.trim() ? stored.name.trim().slice(0, 80) : null,
    installedAt: row.installedAt,
    activatedAt: row.activatedAt,
    updatedAt: row.updatedAt,
  };
}

/** One installation row: readable, unreadable (its stored manifest no longer reads), or null when none. */
export async function readPluginInstallation(db: Database, pluginId: string): Promise<
  { readable: true; installation: PluginInstallation } | { readable: false; installation: UnreadablePluginInstallation } | null
> {
  const row = await db.select().from(pluginInstallations).where(eq(pluginInstallations.pluginId, pluginId)).get();
  if (!row) return null;
  const installation = toPluginInstallation(row);
  return installation ? { readable: true, installation } : { readable: false, installation: unreadableInstallation(row) };
}

/** Every installation, in id order: those the runtime reads, and those whose stored manifest it cannot. */
export async function readPluginInstallations(db: Database): Promise<{
  installations: PluginInstallation[];
  unreadable: UnreadablePluginInstallation[];
}> {
  const rows = await db.select().from(pluginInstallations).orderBy(asc(pluginInstallations.pluginId)).all();
  const installations: PluginInstallation[] = [];
  const unreadable: UnreadablePluginInstallation[] = [];
  for (const row of rows) {
    const installation = toPluginInstallation(row);
    if (installation) installations.push(installation);
    else unreadable.push(unreadableInstallation(row));
  }
  return { installations, unreadable };
}

/**
 * What an update replaces. A row whose stored manifest no longer reads is
 * replaced too (its grant and settings still read on their own): the old
 * declarations are reconciled from the new manifest, along with its sales channels.
 */
interface InstallationBeforeUpdate {
  status: PluginInstallationStatus;
  grant: PluginGrantRequest | null;
  activatedBy: string | null;
  features: string[];
  storedSettings: Record<string, unknown>;
  /** The stored manifest as it runs; null when it no longer reads. */
  manifest: PluginManifest | null;
  /** The release it runs; absent when its manifest no longer reads. */
  version?: string;
  /** The developer key the app was installed with (`requirePinnedSigner`). */
  signerKeyId: string | null;
  checkoutContinues: StoreCheckoutContinue[];
  agreedAppObjects: Readonly<Record<string, number>>;
  merchantHosts: readonly MerchantHost[];
}

async function installationBeforeUpdate(db: Database, pluginId: string): Promise<InstallationBeforeUpdate> {
  const row = await db.select().from(pluginInstallations).where(eq(pluginInstallations.pluginId, pluginId)).get();
  if (!row) throw new PluginError("installation_not_found", `Plugin ${pluginId} is not installed.`);
  const installation = toPluginInstallation(row);
  if (installation) return installation;
  const grant = parseStoredPluginGrant(row.grantJson, null);
  return {
    status: row.status,
    grant,
    activatedBy: row.activatedBy,
    features: grant?.features ?? [],
    storedSettings: parseJsonObject(row.settingsJson) ?? {},
    manifest: null,
    signerKeyId: row.signerKeyId ?? null,
    checkoutContinues: parseCheckoutContinues(row.grantJson),
    agreedAppObjects: parseAgreedAppObjects(row.grantJson),
    merchantHosts: grant?.merchantHosts ? parseMerchantHosts(row.grantJson) : [],
  };
}

// ── Manifest checks beyond the schema ────────────────────────────────────

/** A manifest the store can install: parsed, known permissions only, nothing reserved. */
export function requireInstallableManifest(value: unknown, source: PluginInstallationSource): PluginManifest {
  // The plugin API version and the platform release first: a clear "needs a
  // newer Scalius" instead of a schema error.
  const compatible = pluginCompatibility(value);
  if (!compatible.ok) throw new PluginError("installation_incompatible", compatible.message, { reason: compatible.reason });
  const parsed = parsePluginManifest(value);
  if (!parsed.ok) {
    throw new PluginError("manifest_invalid", `The plugin manifest is invalid: ${parsed.issues[0]?.path} ${parsed.issues[0]?.message}`, {
      issues: parsed.issues,
    });
  }
  const manifest = parsed.manifest;
  // A release's policy (object patterns, buyer words) is checked here, where it changes what the store
  // runs; a stored manifest's read checks its structure only (manifest-policy.ts).
  const policy = pluginManifestPolicyIssues(manifest);
  if (policy.length > 0) {
    throw new PluginError("manifest_invalid", `The plugin manifest is invalid: ${policy[0]!.path} ${policy[0]!.message}`, {
      issues: policy, ...(policy[0]!.reason ? { reason: policy[0]!.reason } : {}),
    });
  }
  // Only code compiled into the deployment may use the first-party id space,
  // whatever path it arrives by (audit R2 F6): nobody else may pose as us.
  if (source !== "bundled" && manifest.id.startsWith(`${FIRST_PARTY_PLUGIN_VENDOR}.`)) {
    throw new PluginError("manifest_reserved_vendor", `Plugin ids under ${FIRST_PARTY_PLUGIN_VENDOR}.* are reserved for apps bundled with Scalius.`);
  }
  return manifest;
}

/** Persisted declarations stay readable; changing executable state validates them first. */
function requireSupportedObjectPatterns(manifest: PluginManifest): void {
  const issues = pluginObjectPatternIssues(manifest);
  if (issues.length > 0) {
    throw new PluginError("manifest_invalid", `The plugin manifest is invalid: ${issues[0]!.path} ${issues[0]!.message}`, { issues });
  }
}

/**
 * The manifest as the app runs: its on features, within its approved grant
 * (`pluginManifestWithinGrant`). An app with no grant yet runs nothing; its
 * manifest reads with its features only, for the consent screen.
 */
export function runningPluginManifest(declared: PluginManifest, features: readonly string[], grant: PluginGrantRequest | null): PluginManifest {
  const withFeatures = pluginManifestWithFeatures(declared, features);
  return grant ? pluginManifestWithinGrant(withFeatures, grant) : withFeatures;
}

/** Registrations of the running manifest: an off feature, or anything the grant does not cover, registers nothing. */
function registrationRows(pluginId: string, manifest: PluginManifest) {
  return [
    ...manifest.events.map((filter) => ({ kind: "event" as const, name: filter, pluginId, priority: 100 })),
    ...manifest.functions.map((fn) => ({ kind: "function" as const, name: fn.point, pluginId, priority: fn.priority })),
    // Storefront extensions render through the function pipeline under one run name.
    ...(manifest.storefront.extensions.length > 0 ? [{ kind: "function" as const, name: PLUGIN_EXTENSION_RUN, pluginId, priority: 100 }] : []),
    ...manifest.cron.map((job) => ({ kind: "cron" as const, name: job.name, pluginId, priority: 100 })),
    // One row per port the app provides: "who provides payment" is one index read.
    ...[...new Set(manifest.providers.map((provider) => provider.kind))]
      .map((kind) => ({ kind: "provider" as const, name: kind, pluginId, priority: 100 })),
  ];
}

/**
 * The app's sales channels (`manifest.salesChannels`, MARKETS-DESIGN D6), in
 * the batch of each manifest write: declared channels are upserted with the
 * manifest's names and on while the app runs; a channel the manifest no
 * longer declares is removed when no order names it, else switched off.
 */
function salesChannelStatements(
  db: Database,
  pluginId: string,
  declaredChannels: ReadonlyArray<{ id: string; name: string }>,
  running: boolean,
  /** The manifest this write replaces declared channels: only then can a row need removing. */
  hadChannels = false,
) {
  // An app without channels before or after writes nothing (most apps).
  if (declaredChannels.length === 0 && !hadChannels) return [];
  const declared = declaredChannels.map((channel, index) => ({
    id: appSalesChannelId(pluginId, channel.id),
    handle: appSalesChannelId(pluginId, channel.id),
    name: channel.name,
    kind: "app" as const,
    pluginId,
    status: running ? "active" as const : "inactive" as const,
    position: 100 + index,
  }));
  const ids = declared.map((channel) => channel.id);
  const undeclared = ids.length > 0 ? notInArray(salesChannels.id, ids) : undefined;
  return [
    ...(declared.length > 0
      ? [db.insert(salesChannels).values(declared).onConflictDoUpdate({
        target: salesChannels.id,
        set: { name: sql`excluded.name`, status: sql`excluded.status`, updatedAt: sql`unixepoch()` },
      })]
      : []),
    db.delete(salesChannels).where(and(
      eq(salesChannels.pluginId, pluginId),
      undeclared,
      sql`NOT EXISTS (SELECT 1 FROM orders WHERE orders.sales_channel_id = ${salesChannels.id} AND orders.sales_channel_id <> 'sc_online_store')`,
    )),
    db.update(salesChannels).set({ status: "inactive", updatedAt: sql`unixepoch()` }).where(and(
      eq(salesChannels.pluginId, pluginId),
      undeclared,
      eq(salesChannels.status, "active"),
    )),
  ];
}

/** The app's declared channels follow its status: on while it is active. */
function salesChannelStatusStatements(db: Database, pluginId: string, manifest: PluginManifest, running: boolean) {
  const ids = manifest.salesChannels.map((channel) => appSalesChannelId(pluginId, channel.id));
  if (ids.length === 0) return [];
  return [db.update(salesChannels)
    .set({ status: running ? "active" : "inactive", updatedAt: sql`unixepoch()` })
    .where(and(
      eq(salesChannels.pluginId, pluginId),
      inArray(salesChannels.id, ids),
      sql`${salesChannels.status} <> ${running ? "active" : "inactive"}`,
    ))];
}

/**
 * What a role may hold of an approved app: "use this app", and each of its
 * rights, as rows of `permissions` (auth/rbac/app-rights.ts). Written with
 * every grant and manifest, so a right the release drops goes in the same
 * write and takes its grants to roles and people with it, as an uninstall
 * does with all of them: another release, or another developer's app under
 * this id, never finds them again. A personal denial stays, with the row it
 * hangs on, and holds again when the right comes back: a denial that went
 * would let its person in through a role ticked anew. Counted as a change of
 * staff access, because what a right lends decides who may give it.
 */
function staffPermissionStatements(db: Database, pluginId: string, manifest: Pick<PluginManifest, "name" | "rights"> | null) {
  const rows = manifest ? [
    { name: appPermission(pluginId), displayName: manifest.name, description: null, action: "use" },
    ...(manifest.rights ?? []).map((right) => ({
      name: appPermission(pluginId, right.id), displayName: right.name, description: right.description ?? null, action: right.id,
    })),
  ].map((row) => ({ ...row, id: crypto.randomUUID(), resource: appPermission(pluginId), category: "Apps" })) : [];
  const gone = and(
    eq(permissions.resource, appPermission(pluginId)),
    rows.length > 0 ? notInArray(permissions.name, rows.map((row) => row.name)) : undefined,
  );
  const goneIds = db.select({ id: permissions.id }).from(permissions).where(gone);
  return [
    accessMoved(db),
    db.delete(rolePermissions).where(inArray(rolePermissions.permissionId, goneIds)),
    db.delete(userPermissions).where(and(eq(userPermissions.granted, true), inArray(userPermissions.permissionId, goneIds))),
    db.delete(permissions).where(and(gone, notExists(db.select({ id: userPermissions.id }).from(userPermissions).where(eq(userPermissions.permissionId, permissions.id))))),
    ...chunkInsertRowsForD1(rows, (row) => db.insert(permissions).values(row)).map((chunk) =>
      db.insert(permissions).values(chunk).onConflictDoUpdate({
        target: permissions.name,
        set: { displayName: sql`excluded.display_name`, description: sql`excluded.description`, updatedAt: sql`unixepoch()` },
      })),
  ];
}

/** A registration written again starts anew in all but the day's count of search questions, which the merchant's limit is held against. */
const registeredAnew = Object.fromEntries(Object.entries(getTableColumns(pluginRegistrations))
  .filter(([key]) => !["kind", "name", "pluginId", "asksDay", "asks"].includes(key))
  .map(([key, column]) => [key, sql`excluded.${sql.identifier(column.name)}`]));

/** The app's registrations in place of those it had, in the batch of each write that changes them. */
function registrationStatements(db: Database, pluginId: string, declared: PluginManifest, features: readonly string[], grant: PluginGrantRequest | null) {
  const rows = registrationRows(pluginId, runningPluginManifest(declared, features, grant));
  const isSearch = and(eq(pluginRegistrations.kind, "provider"), eq(pluginRegistrations.name, "search"))!;
  const searches = rows.some((row) => row.kind === "provider" && row.name === "search");
  // Chunked by their compiled row, bound circuit defaults included.
  const insert = (values: typeof rows) => db.insert(pluginRegistrations).values(values).onConflictDoUpdate({
    target: [pluginRegistrations.kind, pluginRegistrations.name, pluginRegistrations.pluginId], set: registeredAnew,
  });
  return [
    db.delete(pluginRegistrations).where(and(eq(pluginRegistrations.pluginId, pluginId), searches ? not(isSearch) : undefined)),
    ...chunkInsertRowsForD1(rows, (row) => insert([row])).map(insert),
  ];
}

function requireSha256(value: string): string {
  if (!SHA256.test(value)) throw new PluginError("manifest_invalid", "The bundle SHA-256 must be 64 lowercase hex characters.");
  return value;
}

function isPrimaryKeyConflict(error: unknown): boolean {
  return isDatabaseError(error, "unique", ["plugin_installations_pkey", "plugin_installations.plugin_id"]);
}

const REVISION_GUARD = "plugin_revision_conflict";

/** Fails the whole batch unless the installation is still at `expectedRevision`. */
function revisionGuard(db: Database, pluginId: string, expectedRevision: number) {
  return buildBatchGuard(
    db,
    sql`EXISTS (SELECT 1 FROM ${pluginInstallations} WHERE ${pluginInstallations.pluginId} = ${pluginId} AND ${pluginInstallations.revision} = ${expectedRevision})`,
    REVISION_GUARD,
  );
}

async function requireRevision(
  db: Database,
  pluginId: string,
  expectedRevision: number,
  updated: Array<{ revision: number }>,
): Promise<void> {
  if (updated.length > 0) return;
  const current = await db.select({ revision: pluginInstallations.revision })
    .from(pluginInstallations).where(eq(pluginInstallations.pluginId, pluginId)).get();
  if (!current) throw new PluginError("installation_not_found", `Plugin ${pluginId} is not installed.`);
  throw new PluginError(
    "installation_revision_conflict",
    `Plugin ${pluginId} changed since revision ${expectedRevision}; reload and try again.`,
    { currentRevision: current.revision },
  );
}

// ── Lifecycle ────────────────────────────────────────────────────────────

export interface InstallPluginInput {
  manifest: unknown;
  source: PluginInstallationSource;
  bundleSha256: string;
  actorUserId?: string | null;
  /** The trusted key that verified the bundle (registry or signed upload). */
  signerKeyId?: string | null;
}

/** The newest data update this app ran before (kept with its data across a keep-data uninstall). */
function migratedVersionSql(pluginId: string) {
  return sql`(SELECT COALESCE(MAX(${pluginMigrations.version}), 0) FROM ${pluginMigrations} WHERE ${pluginMigrations.pluginId} = ${pluginId})`;
}

/** One line in the app's log for each thing its release lists that left the platform. */
function goneLogStatements(db: Database, manifest: PluginManifest) {
  return pluginLogStatements(db, manifest.id, goneEventsOf(manifest).map((name) => ({ level: "warn" as const, source: "host", message: goneEventSentence(name) }))).statements;
}

/** Installs (status `installed`, nothing runs yet) with the manifest's setting defaults. */
export async function installPlugin(db: Database, input: InstallPluginInput): Promise<PluginInstallation> {
  const manifest = requireInstallableManifest(input.manifest, input.source);
  const sha256 = requireSha256(input.bundleSha256);
  if (await getPluginInstallation(db, manifest.id)) {
    throw new PluginError("installation_exists", `Plugin ${manifest.id} is already installed.`);
  }
  // Data kept by an earlier uninstall comes back with it, settings included,
  // but only to code signed with the key it belongs to (security audit N4).
  const kept = (await readRetainedApp(db, manifest.id))?.app ?? null;
  const retained = kept && await retainedDataFor(db, manifest.id, kept, input.signerKeyId ?? null);
  const settings = retained
    ? migrateStoredSettings(retained.settings, manifest.settings)
    : pluginSettingDefaults(manifest.settings);
  try {
    await safeBatch(db, [
      // Another key's release over a record that keeps nothing: the old
      // release's history (logs, data updates run) goes, so this one starts clean.
      ...(kept && !retained ? appDataDeleteStatements(db, manifest.id) : []),
      db.insert(pluginInstallations).values({
        pluginId: manifest.id,
        version: manifest.version,
        source: input.source,
        bundleSha256: sha256,
        manifestJson: JSON.stringify(manifest),
        status: "installed",
        settingsJson: JSON.stringify(settings),
        revision: 1,
        installedBy: input.actorUserId ?? null,
        installedAt: sql`unixepoch()`,
        updatedAt: sql`unixepoch()`,
        migratedVersion: migratedVersionSql(manifest.id),
        signerKeyId: input.signerKeyId ?? null,
      }),
      // Nothing is approved yet: only the base registers (every feature starts off).
      ...registrationStatements(db, manifest.id, manifest, [], null),
      ...salesChannelStatements(db, manifest.id, manifest.salesChannels, false),
      forgetRetainedAppStatement(db, manifest.id),
      ...goneLogStatements(db, manifest),
    ] as never);
  } catch (error) {
    if (isPrimaryKeyConflict(error)) throw new PluginError("installation_exists", `Plugin ${manifest.id} is already installed.`);
    // The old release's leftovers are deleted only while the theme shows none of its fields on cards.
    if (kept && !retained) await refuseAppDataDeleteInTheme(db, manifest.id, error);
    throw error;
  }
  await syncInstallationObjects(db, manifest.id, manifest);
  return requirePluginInstallation(db, manifest.id);
}

function missingRequiredSettings(installation: PluginInstallation): string[] {
  return installation.manifest.settings
    .filter((field) => field.required)
    .filter((field) => {
      const stored = installation.storedSettings[field.key];
      return field.type === "secret" ? !isSealedPluginSecret(stored) : stored === undefined || stored === null || stored === "";
    })
    .map((field) => field.key);
}

/**
 * A Super Admin approves the manifest's grant request and the plugin starts
 * running. Required settings must be filled first. The caller checks that the
 * actor is a Super Admin; the actor is recorded as the plugin's acting user.
 * `features` turns those features on with the approval (left out: the ones
 * on before, none on a first activation).
 */
export async function activatePlugin(
  db: Database,
  pluginId: string,
  options: {
    actorUserId: string;
    expectedRevision: number;
    /**
     * The grant key of the request the approver was shown. When given, a
     * manifest that changed since (a new grant request) refuses instead of
     * approving something nobody saw.
     */
    expectedGrantKey?: string;
    /**
     * The other apps' types the approver was shown as there to read. When
     * given, the yes is for these alone: one that came since is asked for again.
     */
    shownAppObjects?: readonly string[];
    features?: readonly string[];
  },
): Promise<PluginInstallation> {
  const current = await requirePluginInstallation(db, pluginId);
  requireSupportedObjectPatterns(current.declaredManifest);
  const features = options.features ? knownPluginFeatures(current.declaredManifest, options.features) : current.features;
  const installation = withFeatures(current, features);
  const missing = missingRequiredSettings(installation);
  if (missing.length > 0) {
    throw new PluginError("installation_settings_incomplete", `Fill in the required settings first: ${missing.join(", ")}.`, { missing });
  }
  const continues = continuesStillAsked(current.checkoutContinues, pluginGrantRequest(installation.declaredManifest, features));
  const grant = pluginApprovableRequest({ declaredManifest: installation.declaredManifest, checkoutContinues: continues }, features);
  if (options.expectedGrantKey !== undefined && options.expectedGrantKey !== pluginGrantKey(grant)) {
    throw new PluginError("installation_grant_changed", `${installation.manifest.name} now asks for different access; review it again.`, {
      currentRevision: installation.revision,
    });
  }
  await prepareAppListIndexes(db, pluginId, installation.manifest);
  const agreed = Object.fromEntries([...await readableAppObjects(db, grant.readAppObjects.filter((name) => options.shownAppObjects?.includes(name) ?? true))].map(([name, type]) => [name, type.madeAt]));
  try {
    await safeBatch(db, [
      revisionGuard(db, pluginId, options.expectedRevision),
      db.update(pluginInstallations).set({
        status: "active",
        ...grantColumns(grant, { continues, agreed, hosts: current.merchantHosts }),
        failureReason: null,
        activatedBy: options.actorUserId,
        // First approval: the app receives events from now. Approving it
        // again (after a stop, a failure or an update) keeps the first time,
        // so nothing that happened while it was off falls before it.
        activatedAt: current.grant ? sql`COALESCE(${pluginInstallations.activatedAt}, unixepoch())` : sql`unixepoch()`,
        eventStartExclusions: current.grant && current.activatedAt !== null
          ? sql`${pluginInstallations.eventStartExclusions}`
          : captureEventStartExclusions(),
        revision: sql`${pluginInstallations.revision} + 1`,
        updatedAt: sql`unixepoch()`,
      }).where(eq(pluginInstallations.pluginId, pluginId)),
      ...registrationStatements(db, pluginId, installation.declaredManifest, features, grant),
      ...staffPermissionStatements(db, pluginId, installation.declaredManifest),
      // Its sales channels are on while it runs.
      ...salesChannelStatusStatements(db, pluginId, installation.manifest, true),
      // The events kept while it was off become due.
      releaseHeldPluginDeliveriesStatement(db, pluginId),
      releaseTimedAppJobsStatement(db, pluginId),
    ] as never);
  } catch (error) {
    if (isBatchGuardError(error, REVISION_GUARD)) await requireRevision(db, pluginId, options.expectedRevision, []);
    throw error;
  }
  await syncInstallationObjects(db, pluginId, installation.manifest);
  return requirePluginInstallation(db, pluginId);
}

/** The installation as it would run with exactly `features` on. */
function withFeatures(installation: PluginInstallation, features: readonly string[]): PluginInstallation {
  const known = knownPluginFeatures(installation.declaredManifest, features);
  return { ...installation, features: known, manifest: pluginManifestWithFeatures(installation.declaredManifest, known) };
}

/**
 * Turns one of an active app's features on or off. On asks for that feature's
 * access, so the caller checks the actor is a Super Admin (a person's consent)
 * and passes the grant key of the request it showed (`expectedGrantKey`, the
 * key of `pluginGrantRequest(declared, features + feature)`); the approver
 * becomes the app's acting user. Off revokes the feature's access at once and
 * needs no approval. Either way its registrations follow in the same batch,
 * so an off feature's providers, events, functions and cron jobs stop with
 * the write. Turning on a feature that is on (or off one that is off) changes
 * nothing.
 */
export async function setPluginFeature(
  db: Database,
  pluginId: string,
  options: {
    feature: string;
    enabled: boolean;
    expectedRevision: number;
    actorUserId?: string;
    expectedGrantKey?: string;
  },
): Promise<{ installation: PluginInstallation; changed: boolean }> {
  const installation = await requirePluginInstallation(db, pluginId);
  const declared = installation.declaredManifest;
  if (!declared.features.some((feature) => feature.id === options.feature)) {
    throw new PluginError("feature_not_found", `${declared.name} has no feature ${options.feature}.`);
  }
  if (installation.revision !== options.expectedRevision) await requireRevision(db, pluginId, options.expectedRevision, []);
  const on = installation.features.includes(options.feature);
  if (on === options.enabled) return { installation, changed: false };
  if (options.enabled) requireSupportedObjectPatterns(declared);
  if (options.enabled && (installation.status !== "active" || !installation.grant)) {
    throw new PluginError("installation_inactive", `Turn on ${declared.name} first, then its features.`);
  }
  if (!installation.grant) throw new PluginError("installation_inactive", `${declared.name} is not approved.`);
  const features = options.enabled
    ? [...installation.features, options.feature]
    : installation.features.filter((feature) => feature !== options.feature);
  const before = pluginGrantRequest(declared, installation.features);
  const request = pluginGrantRequest(declared, features);
  if (options.enabled && options.expectedGrantKey !== undefined && options.expectedGrantKey !== pluginGrantKey(request)) {
    throw new PluginError("installation_grant_changed", `${declared.name} now asks for different access; review it again.`, {
      currentRevision: installation.revision,
    });
  }
  if (options.enabled) await prepareAppListIndexes(db, pluginId, pluginManifestWithFeatures(declared, features), "The feature stays off until it is built. Turn it on then.");
  // On approves the feature's own claims and keeps what was granted; anything
  // still waiting (an update's new permissions, a blocking turned off) stays
  // out. Off only ever narrows.
  const grant = options.enabled
    ? pluginGrantApproving(installation.grant, before, request)
    : pluginGrantWithin(installation.grant, request);
  try {
    await safeBatch(db, [
      revisionGuard(db, pluginId, options.expectedRevision),
      db.update(pluginInstallations).set({
        ...grantColumns(grant, { continues: continuesStillAsked(installation.checkoutContinues, request), agreed: installation.agreedAppObjects, hosts: installation.merchantHosts }),
        ...(options.enabled && options.actorUserId ? { activatedBy: options.actorUserId } : {}),
        revision: sql`${pluginInstallations.revision} + 1`,
        updatedAt: sql`unixepoch()`,
      }).where(eq(pluginInstallations.pluginId, pluginId)),
      ...registrationStatements(db, pluginId, declared, features, grant),
    ] as never);
  } catch (error) {
    if (isBatchGuardError(error, REVISION_GUARD)) await requireRevision(db, pluginId, options.expectedRevision, []);
    throw error;
  }
  return { installation: await requirePluginInstallation(db, pluginId), changed: true };
}

export async function deactivatePlugin(
  db: Database,
  pluginId: string,
  options: { expectedRevision: number },
): Promise<PluginInstallation> {
  const installation = await requirePluginInstallation(db, pluginId);
  try {
    await safeBatch(db, [
      revisionGuard(db, pluginId, options.expectedRevision),
      db.update(pluginInstallations).set({
        status: "disabled",
        revision: sql`${pluginInstallations.revision} + 1`,
        updatedAt: sql`unixepoch()`,
      }).where(eq(pluginInstallations.pluginId, pluginId)),
      ...salesChannelStatusStatements(db, pluginId, installation.manifest, false),
    ] as never);
  } catch (error) {
    if (isBatchGuardError(error, REVISION_GUARD)) await requireRevision(db, pluginId, options.expectedRevision, []);
    throw error;
  }
  return requirePluginInstallation(db, pluginId);
}

/**
 * The host could not load the plugin (missing bundle, hash mismatch,
 * handlers that disagree with the manifest): it stops running until an
 * update or re-activation. Runtime throws and timeouts are logged, not this.
 */
export async function markPluginFailed(db: Database, pluginId: string, reason: string): Promise<void> {
  const trimmed = reason.trim().slice(0, MAX_FAILURE_REASON) || "The plugin could not be loaded.";
  await safeBatch(db, [
    db.update(pluginInstallations).set({
      status: "failed",
      failureReason: trimmed,
      revision: sql`${pluginInstallations.revision} + 1`,
      updatedAt: sql`unixepoch()`,
      // Never over a stop: a run that began before the app was switched off
      // and then fails to load has nothing left to stop, and `failed` is a
      // state an update resumes from, which a stopped app must not be.
    }).where(and(eq(pluginInstallations.pluginId, pluginId), ne(pluginInstallations.status, "disabled"))),
    // A failed app sells nothing: every channel of it is off.
    db.update(salesChannels).set({ status: "inactive", updatedAt: sql`unixepoch()` })
      .where(and(eq(salesChannels.pluginId, pluginId), eq(salesChannels.status, "active"))),
  ] as never);
}

const objectProblems = (manifest: PluginManifest, problems: readonly string[]) => `${manifest.name}'s object types could not be saved: ${problems.join("; ")}`;
async function failInstallationObjects(db: Database, pluginId: string, manifest: PluginManifest, problems: readonly string[]): Promise<never> {
  const reason = objectProblems(manifest, problems);
  await markPluginFailed(db, pluginId, reason);
  throw new PluginError("installation_objects_invalid", reason);
}
/** An app cannot run against an object schema its release could not apply. */
async function syncInstallationObjects(db: Database, pluginId: string, manifest: PluginManifest): Promise<void> {
  let reason: string;
  try {
    const problems = await syncAppObjectTypes(db, pluginId, manifest.objects);
    if (problems.length === 0) return;
    reason = objectProblems(manifest, problems);
  } catch (error) {
    console.warn(`[plugins] ${pluginId} object types could not be synced (${error instanceof Error ? error.name : "error"})`);
    reason = `${manifest.name}'s object types could not be saved.`;
  }
  await markPluginFailed(db, pluginId, reason);
  throw new PluginError("installation_objects_invalid", reason);
}

/**
 * Data kept by a keep-data uninstall belongs to the key that signed the
 * release that wrote it (security audit N4; null for unsigned or bundled
 * code). Everything an app owns is keyed by its plugin id (its key/value
 * data, records, custom fields, customer roles and catalogue ownership), so
 * a release under the same id with another key, or a move between a signed
 * upload and unsigned or bundled code, would read all of it. The release
 * with the same key reclaims everything, settings included (the retained
 * record is returned). Another release is held while data is kept: the
 * group stays listed under Data from removed apps with its owner key, where
 * a Super Admin deletes it (the release then installs clean) or hands it
 * over to the release's key (`handOverRemovedAppData`). When nothing is
 * kept that the release could read (default settings, no records), it
 * installs clean now (null) and the empty record goes with the install.
 */
async function retainedDataFor(db: Database, pluginId: string, retained: RetainedApp, signerKeyId: string | null): Promise<RetainedApp | null> {
  if (retained.signerKeyId === signerKeyId) return retained;
  const kept = await removedAppDataOf(db, pluginId);
  if (!kept) return null;
  throw new PluginError(
    "retained_data_other_developer",
    `${retained.name} left data in this store that belongs to the key that signed the version that wrote it, and this release is ${signerKeyId ? "signed with another key" : "unsigned or part of the store's own code"}. It installs once the store owner decides under Apps, Data left by uninstalled apps: hand the data over to this release, or delete it.`,
    { pluginId, retainedSigner: retained.signerKeyId, releaseSigner: signerKeyId, retainedRevision: retained.revision },
  );
}

/** Whether any stored setting differs from its default (a sealed secret always does). */
function settingsCustomized(stored: Record<string, unknown>, schema: readonly PluginSettingField[]): boolean {
  const defaults = pluginSettingDefaults([...schema]);
  return Object.entries(stored).some(([key, value]) =>
    value !== null && value !== undefined && JSON.stringify(value) !== JSON.stringify(defaults[key] ?? null));
}

/**
 * The stored values of the settings a release still has, each as it was saved,
 * and the defaults of new ones. One the release no longer takes (an option it
 * dropped, a lower limit) stays too: the app reads what of it still parses
 * (`resolvePluginSettingValues`) and the settings screen says what to correct
 * (`pluginSettingIssues`). An update never empties what the merchant typed.
 */
function migrateStoredSettings(stored: Record<string, unknown>, schema: readonly PluginSettingField[]): Record<string, unknown> {
  const next: Record<string, unknown> = { ...pluginSettingDefaults([...schema]) };
  for (const field of schema) {
    const value = stored[field.key];
    if (value === undefined || value === null) continue;
    // A secret is sealed, and nothing else is: a value of one kind is never read as the other.
    if ((field.type === "secret") === isSealedPluginSecret(value)) next[field.key] = value;
  }
  // Translations of the settings still translatable stay (`$translations`).
  return withSettingTranslations(next, storedPluginSettingTranslations(schema, stored));
}

/** The written translations plus the stored ones of settings whose feature is off (they are not in the form). */
function keepDormantTranslations(written: PluginSettingTranslations, installation: PluginInstallation, live: ReadonlySet<string>): PluginSettingTranslations {
  const merged: PluginSettingTranslations = Object.fromEntries(Object.entries(written).map(([locale, texts]) => [locale, { ...texts }]));
  for (const [locale, texts] of Object.entries(storedPluginSettingTranslations(installation.declaredManifest.settings, installation.storedSettings))) {
    for (const [key, text] of Object.entries(texts)) if (!live.has(key)) (merged[locale] ??= {})[key] = text;
  }
  return merged;
}

/** A settings document with its translations under `$translations` (left out when there are none). */
function withSettingTranslations(values: Record<string, unknown>, translations: PluginSettingTranslations): Record<string, unknown> {
  return Object.keys(translations).length > 0 ? { ...values, [PLUGIN_SETTING_TRANSLATIONS_KEY]: translations } : values;
}

export interface UpdatePluginInput {
  manifest: unknown;
  source: PluginInstallationSource;
  bundleSha256: string;
  expectedRevision: number;
  /** The trusted key that verified the new bundle (null: bundled code or an unsigned upload). */
  signerKeyId?: string | null;
  /** The new developer key a Super Admin accepted for an app installed unsigned (`requirePinnedSigner`). */
  acceptedSignerKeyId?: string | null;
}

/**
 * The developer key an app was installed with stays its signer (audit R2
 * F6): a registry or uploaded update must be signed by the same key, so a
 * developer trusted for one app cannot ship code under another app's id and
 * grant. An app installed unsigned has no developer the store knows, so its
 * first signed update brings a new one, whoever signed it: a Super Admin
 * accepts exactly that key (`acceptedSignerKeyId`) before its code gets the
 * app's grant and data, as a reinstall over kept data asks.
 * Another developer's release under this id installs only after the app is
 * uninstalled and its data deleted (`requireRetainedDataSigner`): one
 * developer's stored data never passes to another's code.
 */
export function requirePinnedSigner(
  current: { signerKeyId: string | null; manifest: { name: string } | null; pluginId: string },
  update: { source: PluginInstallationSource; signerKeyId: string | null; signerName?: string | null; acceptedSignerKeyId?: string | null },
): void {
  if (update.source === "bundled" || update.signerKeyId === current.signerKeyId) return;
  const name = current.manifest?.name ?? current.pluginId;
  if (current.signerKeyId === null) {
    if (update.acceptedSignerKeyId === update.signerKeyId) return;
    throw new PluginError(
      "signature_developer_new",
      `${name} was installed without a signature, and this version is signed by ${update.signerName ?? "a developer"}. The store owner decides whether that developer may take over the app, its access and its data.`,
      { pluginId: current.pluginId, keyId: update.signerKeyId, developer: update.signerName ?? null },
    );
  }
  throw new PluginError(
    "signature_signer_changed",
    update.signerKeyId === null
      ? `${name} was installed from a signed release; an update must be signed by the same developer.`
      : `${name} was installed from a release signed by another developer. An update must come from the same developer.`,
    { installedSigner: current.signerKeyId, releaseSigner: update.signerKeyId },
  );
}

/**
 * Replaces the code and manifest; the new code runs at once. The approved
 * grant is kept, narrowed to what the new manifest still asks
 * (`pluginGrantWithin`): a capability the release drops ends with this
 * write, and one it adds stays off (`pluginManifestWithinGrant`) until a
 * Super Admin approves it (`pluginNeedsApproval` reports it). So an update
 * never pauses the app: what it was allowed before, it still does. A
 * `failed` plugin was running when it failed (only active plugins run), and
 * an `installed` one with a grant was paused by an older release waiting for
 * approval; an update resumes both. A stopped (`disabled`) or never approved
 * app keeps its status. Object types and their indexes are reconciled before
 * new code runs. A row whose stored manifest no longer reads is replaced the
 * same way (`installationBeforeUpdate`): its approved grant still decides.
 */
export async function updatePluginInstallation(
  db: Database,
  pluginId: string,
  input: UpdatePluginInput,
): Promise<PluginInstallation> {
  const current = await installationBeforeUpdate(db, pluginId);
  const manifest = requireInstallableManifest(input.manifest, input.source);
  if (manifest.id !== pluginId) throw new PluginError("manifest_invalid", `The manifest is for ${manifest.id}, not ${pluginId}.`);
  requirePinnedSigner({ ...current, pluginId }, { source: input.source, signerKeyId: input.signerKeyId ?? null, acceptedSignerKeyId: input.acceptedSignerKeyId });
  const sha256 = requireSha256(input.bundleSha256);
  // Features stay as they were (those the new manifest still declares); a new feature starts off.
  const features = knownPluginFeatures(manifest, current.features);
  const request = pluginGrantRequest(manifest, features);
  const approved = current.grant !== null && current.activatedBy !== null;
  const wasRunning = approved && (current.status === "active" || current.status === "failed" || current.status === "installed");
  const status: PluginInstallationStatus = wasRunning ? "active" : current.status;
  const grant = current.grant ? pluginGrantWithin(current.grant, request) : null;
  const settings = migrateStoredSettings(current.storedSettings, manifest.settings);
  // The release this replaces stays the base of its templates the store's theme uses (template-bases.ts).
  const templateBases = await themeTemplateBasesBeforeUpdate(db, pluginId, current);
  // The running version goes on until the indexes the new one reads at checkout are built. A deploy took a bundled app's old code along.
  const release = pluginManifestWithFeatures(manifest, features);
  if (status === "active" && input.source !== "bundled") {
    const conflict = current.status === "active" && current.manifest ? listIndexConflict(current.manifest, release) : null;
    if (conflict) throw new PluginError("installation_incompatible", conflict, { reason: "list_index" });
    await prepareAppListIndexes(db, pluginId, release);
  }
  // The types change in the write that changes the manifest: no request that ends between leaves one beside the other's.
  const types = await planAppObjectTypes(db, pluginId, manifest.objects, current.manifest);

  try {
    await safeBatch(db, [
      revisionGuard(db, pluginId, input.expectedRevision),
      db.update(pluginInstallations).set({
        version: manifest.version,
        source: input.source,
        bundleSha256: sha256,
        manifestJson: JSON.stringify(manifest),
        status,
        failureReason: null,
        ...grantColumns(grant, { continues: continuesStillAsked(current.checkoutContinues, request), agreed: current.agreedAppObjects, hosts: current.merchantHosts }),
        settingsJson: JSON.stringify(settings),
        signerKeyId: input.signerKeyId ?? null,
        revision: sql`${pluginInstallations.revision} + 1`,
        updatedAt: sql`unixepoch()`,
      }).where(eq(pluginInstallations.pluginId, pluginId)),
      ...registrationStatements(db, pluginId, manifest, features, grant),
      // An app nobody approved gives nobody anything to hold.
      ...(grant ? staffPermissionStatements(db, pluginId, manifest) : []),
      ...salesChannelStatements(db, pluginId, manifest.salesChannels, status === "active", (current.manifest?.salesChannels.length ?? 1) > 0),
      // A failed app the update resumes receives the events kept while it was off.
      ...(status === "active" ? [releaseHeldPluginDeliveriesStatement(db, pluginId), releaseTimedAppJobsStatement(db, pluginId)] : []),
      ...templateBases,
      ...goneLogStatements(db, manifest),
      ...types.statements,
    ] as never);
  } catch (error) {
    if (isBatchGuardError(error, REVISION_GUARD)) await requireRevision(db, pluginId, input.expectedRevision, []);
    if (isObjectTypeMoved(error)) throw new PluginError("installation_revision_conflict", `${manifest.name}'s records changed shape meanwhile; reload and try again.`, { currentRevision: input.expectedRevision });
    throw error;
  }

  if (types.problems.length) await failInstallationObjects(db, pluginId, manifest, types.problems);
  await types.build();
  return requirePluginInstallation(db, pluginId);
}

/**
 * Puts back the release an update replaced (its code, manifest, grant,
 * status and settings as they were), after the update failed: a data update
 * threw or the new code could not load. Data updates stay recorded; object
 * declarations follow the restored release, removing types it does not
 * declare and their records. `undoing` is the failed release's bundle hash:
 * a row that holds another release (a later update) is refused. An app
 * stopped while the update ran (emergency stop, limit breach, turned off)
 * gets its previous code back but stays `disabled` with its held deliveries,
 * its stop reason followed by `reason`: only an approval starts it.
 * Otherwise `reason` is the failure reason the dashboard shows.
 */
export async function restorePluginRelease(
  db: Database,
  previous: PluginInstallation,
  options: { undoing: string; reason: string },
): Promise<PluginInstallation> {
  const pluginId = previous.pluginId;
  // A rollback point saved before features existed has only `manifest` (then the whole declaration).
  const declared = previous.declaredManifest ?? previous.manifest;
  requireSupportedObjectPatterns(declared);
  const features = knownPluginFeatures(declared, previous.grant?.features ?? []);
  // The status is decided from the row the batch is guarded on, so a stop
  // that lands after the read makes the guard refuse, and the next read sees it.
  for (let race = 0; ; race += 1) {
    const current = await requirePluginInstallation(db, pluginId);
    if (current.bundleSha256 !== options.undoing) {
      throw new PluginError(
        "installation_revision_conflict",
        `Plugin ${pluginId} no longer runs the release being rolled back; reload and try again.`,
        { currentRevision: current.revision },
      );
    }
    const stopped = current.status === "disabled";
    const status = stopped ? "disabled" : previous.status;
    // A stop's reason leads; the failed update is said after it, never lost.
    const failureReason = [stopped ? current.failureReason : null, options.reason]
      .map((part) => part?.trim()).filter(Boolean).join(" ").slice(0, MAX_FAILURE_REASON) || null;
    try {
      await safeBatch(db, [
        revisionGuard(db, pluginId, current.revision),
        db.update(pluginInstallations).set({
          version: previous.version,
          source: previous.source,
          bundleSha256: previous.bundleSha256,
          manifestJson: JSON.stringify(declared),
          status,
          failureReason,
          // The store's choices made since (a blocking turned off during the load check, a host agreed to or taken away) survive the rollback.
          ...grantColumns(previous.grant, { continues: continuesStillAsked(current.checkoutContinues, pluginGrantRequest(declared, features)), agreed: previous.agreedAppObjects ?? {}, hosts: current.merchantHosts }),
          settingsJson: JSON.stringify(previous.storedSettings),
          signerKeyId: previous.signerKeyId,
          revision: sql`${pluginInstallations.revision} + 1`,
          updatedAt: sql`unixepoch()`,
        }).where(eq(pluginInstallations.pluginId, pluginId)),
        ...registrationStatements(db, pluginId, declared, features, previous.grant && withoutContinued(previous.grant, current.checkoutContinues)),
        ...(previous.grant ? staffPermissionStatements(db, pluginId, declared) : []),
        ...salesChannelStatements(db, pluginId, declared.salesChannels, status === "active", current.manifest.salesChannels.length > 0),
        ...(status === "active" ? [releaseHeldPluginDeliveriesStatement(db, pluginId), releaseTimedAppJobsStatement(db, pluginId)] : []),
      ] as never);
      break;
    } catch (error) {
      if (isBatchGuardError(error, REVISION_GUARD) && race < 3) continue;
      if (isBatchGuardError(error, REVISION_GUARD)) await requireRevision(db, pluginId, current.revision, []);
      throw error;
    }
  }
  await syncInstallationObjects(db, pluginId, declared);
  return requirePluginInstallation(db, pluginId);
}

/**
 * Removes the installation (its registrations go with it), in one batch.
 * `keepData: true` keeps everything the plugin owns for a reinstall: storage
 * records, KV, logs, the delivery and cron history (deliveries still waiting
 * are cancelled), its custom fields, and its name and settings
 * (`retainAppStatement`): a reinstall takes the settings back. `keepData:
 * false` deletes all of it (`appDataDeleteStatements`), including its
 * custom-field namespace (definitions and, by cascade, values), the customer
 * roles it granted, its background jobs and which catalogue items it created;
 * the caller deletes the trashed ones of those (`listAppCreatedResources`,
 * read before this). Either way a job still running stops (`app_inactive`).
 */
export async function uninstallPlugin(
  db: Database,
  pluginId: string,
  options: { keepData: boolean; expectedRevision: number },
): Promise<void> {
  const read = await readPluginInstallation(db, pluginId);
  const installed = read?.readable ? read.installation : null;
  const hadChannels = (installed?.manifest.salesChannels.length ?? 0) > 0;
  // Read here: a query builder is a thenable, so the statement is built, never awaited, below.
  const previousRetained = options.keepData ? (await readRetainedApp(db, pluginId))?.app?.revision ?? 0 : 0;
  // Deleting the data deletes the app's custom fields: refused while the theme's cards show one.
  if (!options.keepData) await assertAppDataDeletable(db, pluginId);
  // The bases of its templates the store's theme no longer uses go with it (template-bases.ts).
  const templateBases = await themeTemplateBasesAfterUninstall(db, pluginId);
  const retain = () => {
    const settings = installed?.storedSettings ?? {};
    return retainAppStatement(db, pluginId, {
      name: installed?.declaredManifest.name ?? (read && !read.readable ? read.installation.name : null) ?? pluginId,
      version: read?.installation.version ?? "",
      source: read?.installation.source ?? "upload",
      signerKeyId: installed?.signerKeyId ?? null,
      settings,
      settingsCustomized: installed ? settingsCustomized(settings, installed.declaredManifest.settings) : false,
    }, previousRetained);
  };
  try {
    await safeBatch(db, [
      revisionGuard(db, pluginId, options.expectedRevision),
      db.delete(pluginInstallations).where(eq(pluginInstallations.pluginId, pluginId)),
      // Its own webhook endpoints go with it, kept data or not (their deliveries cascade).
      db.delete(webhookSubscriptions).where(eq(webhookSubscriptions.pluginId, pluginId)),
      // So does what roles and people hold of it.
      ...staffPermissionStatements(db, pluginId, null),
      // Its channels go (or, when orders name them, stay switched off).
      ...salesChannelStatements(db, pluginId, [], false, hadChannels),
      // Its waiting and running jobs stop with it (kept or deleted below).
      db.update(bulkRuns).set({
        status: "failed",
        errorCode: "app_inactive",
        finishedAt: sql`unixepoch()`,
        leaseUntil: null,
        updatedAt: sql`unixepoch()`,
      }).where(openAppJobsCondition(pluginId)),
      ...(options.keepData
        ? [
          // Every delivery not yet settled ends, a running one too: its runner's outcome then writes nothing.
          PLUGIN_DELIVERY_QUEUE.cancel(db, eq(pluginEventDeliveries.pluginId, pluginId), "The app was uninstalled.", "open"),
          retain(),
        ]
        : appDataDeleteStatements(db, pluginId)),
      ...templateBases,
    ] as never);
  } catch (error) {
    if (isBatchGuardError(error, REVISION_GUARD)) await requireRevision(db, pluginId, options.expectedRevision, []);
    // A theme saved since the check above that shows one of the app's fields on cards.
    if (!options.keepData) await refuseAppDataDeleteInTheme(db, pluginId, error);
    throw error;
  }
}

/**
 * The manifest asks for access the approved grant does not cover (an update's
 * new permissions, a blocking the store turned off, or, of the types there are
 * in `readable`, one the merchant never agreed to): the app runs without it
 * until a Super Admin approves the request (`activatePlugin`).
 */
export function pluginNeedsApproval(installation: PluginInstallation, readable: ReadableAppObjects = new Map()): boolean {
  return installation.grant !== null
    && (pluginGrantExpands(installation.grant, pluginApprovableRequest(installation, installation.features)) || waitingAppObjects(installation, readable).length > 0);
}

/** The approved names whose type came, or was made again, after the approval: they wait for a yes of their own. */
export function waitingAppObjects(installation: Pick<PluginInstallation, "grant" | "agreedAppObjects">, readable: ReadableAppObjects): string[] {
  return (installation.grant?.readAppObjects ?? []).filter((name) => readable.has(name) && !readsAppObject(installation.agreedAppObjects, name, readable));
}

function withoutContinued(grant: PluginGrantRequest, continues: readonly StoreCheckoutContinue[]): PluginGrantRequest {
  const points = new Set<string>(continues.map((entry) => entry.point));
  return { ...grant, blockingFunctions: grant.blockingFunctions.filter((point) => !points.has(point)) };
}

/**
 * The store's own choice for one function the app asks to run as blocking
 * (`onError: "block"`) and was approved to. `blocking: false` lets checkout
 * continue when it fails: the point joins the store's list
 * (`checkoutContinues`, with who and when) and leaves the grant's blocking,
 * so the function keeps running as an optional one; it only narrows, so
 * anyone who may manage apps can do it. `blocking: true` gives back only a
 * blocking on that list (a Super Admin's consent, checked by the caller):
 * it never approves a blocking the store never approved. The change and its
 * line in the app's log (`audit`) are one batch. Updates, feature changes,
 * approvals and rollbacks keep the list while the app still asks to block there.
 */
export async function setPluginFunctionBlocking(
  db: Database,
  pluginId: string,
  options: { point: PluginFunctionPoint; blocking: boolean; expectedRevision: number; actorUserId?: string | null; audit?: string },
): Promise<{ installation: PluginInstallation; changed: boolean }> {
  const installation = await requirePluginInstallation(db, pluginId);
  const declared = installation.declaredManifest;
  if (installation.revision !== options.expectedRevision) await requireRevision(db, pluginId, options.expectedRevision, []);
  const granted = installation.grant;
  const listed = installation.checkoutContinues.some((entry) => entry.point === options.point);
  if (options.blocking ? listed === false && granted?.blockingFunctions.includes(options.point) === true : listed) {
    return { installation, changed: false };
  }
  const asks = pluginGrantRequest(declared, installation.features).blockingFunctions.includes(options.point);
  if (!granted || !asks || (options.blocking ? !listed : !granted.blockingFunctions.includes(options.point))) {
    throw new PluginError(
      "installation_function_not_blocking",
      options.blocking
        ? `${declared.name}'s ${options.point} was not turned off by the store; approving it as blocking is part of approving the app.`
        : `${declared.name} is not approved to block checkout at ${options.point}.`,
    );
  }
  const continues = options.blocking
    ? installation.checkoutContinues.filter((entry) => entry.point !== options.point)
    : [...installation.checkoutContinues, { point: options.point, by: options.actorUserId ?? null, at: Math.floor(Date.now() / 1000) }];
  const grant: PluginGrantRequest = options.blocking
    ? { ...granted, blockingFunctions: [...new Set([...granted.blockingFunctions, options.point])].sort() }
    : granted;
  try {
    await safeBatch(db, [
      revisionGuard(db, pluginId, options.expectedRevision),
      db.update(pluginInstallations).set({
        ...grantColumns(grant, { continues, agreed: installation.agreedAppObjects, hosts: installation.merchantHosts }),
        revision: sql`${pluginInstallations.revision} + 1`,
        updatedAt: sql`unixepoch()`,
      }).where(eq(pluginInstallations.pluginId, pluginId)),
      ...registrationStatements(db, pluginId, declared, installation.features, withoutContinued(grant, continues)),
      ...(options.audit ? pluginLogStatements(db, pluginId, [{ level: "warn", source: "host", message: options.audit }]).statements : []),
    ] as never);
  } catch (error) {
    if (isBatchGuardError(error, REVISION_GUARD)) await requireRevision(db, pluginId, options.expectedRevision, []);
    throw error;
  }
  return { installation: await requirePluginInstallation(db, pluginId), changed: true };
}

/**
 * The owner's yes for one host the app may send to, or its end. The caller
 * checks that a yes comes from a Super Admin at the store's own dialog, as an
 * approval does; taking a host away only narrows, so whoever manages apps may.
 * Other writes of the grant meet the revision and read this one again.
 */
export async function setMerchantHost(
  db: Database,
  pluginId: string,
  options: { host: string; allowed: boolean; actorUserId: string | null; audit: string },
): Promise<PluginInstallation> {
  for (let race = 0; ; race += 1) {
    const installation = await requirePluginInstallation(db, pluginId);
    const { grant, merchantHosts } = installation;
    if (merchantHosts.some((entry) => entry.host === options.host) === options.allowed) return installation;
    if (options.allowed && (installation.status !== "active" || !grant)) throw new PluginError("installation_inactive", `Turn on ${installation.manifest.name} first.`);
    if (options.allowed && !grant!.merchantHosts) throw new PluginError("merchant_host_not_asked", `${installation.manifest.name} is not approved to send to addresses you type.`);
    if (options.allowed && merchantHosts.length >= MERCHANT_HOSTS_MAX) {
      throw new PluginError("merchant_hosts_limit", `An app sends to at most ${MERCHANT_HOSTS_MAX} addresses you type. Take one away on its page under Apps first.`);
    }
    const others = merchantHosts.filter((entry) => entry.host !== options.host);
    const hosts = options.allowed ? [...others, { host: options.host, by: options.actorUserId, at: Math.floor(Date.now() / 1000) }] : others;
    try {
      await safeBatch(db, [
        revisionGuard(db, pluginId, installation.revision),
        db.update(pluginInstallations).set({
          ...grantColumns(grant, { continues: installation.checkoutContinues, agreed: installation.agreedAppObjects, hosts }),
          revision: sql`${pluginInstallations.revision} + 1`,
          updatedAt: sql`unixepoch()`,
        }).where(eq(pluginInstallations.pluginId, pluginId)),
        ...pluginLogStatements(db, pluginId, [{ level: "info", source: "host", message: options.audit }]).statements,
      ] as never);
      return requirePluginInstallation(db, pluginId);
    } catch (error) {
      if (!isBatchGuardError(error, REVISION_GUARD) || race >= 3) throw error;
    }
  }
}

// ── Settings ─────────────────────────────────────────────────────────────

/**
 * Validates a settings write against the manifest schema (full document for
 * plain fields; an omitted secret keeps its stored value, `null` clears it)
 * and seals secrets. Plaintext secrets never reach the database.
 */
export async function writePluginSettings(
  db: Database,
  pluginId: string,
  values: Record<string, unknown>,
  options: {
    expectedRevision: number;
    credentialEncryptionKey: string | null | undefined;
    /**
     * Translatable settings in the store's other languages (`<locale>` →
     * `<key>` → text), the whole set: it replaces the stored one. Left out,
     * the stored translations stay.
     */
    translations?: unknown;
    /** Looks at the app as this save would leave it, before anything is written; throwing refuses the save. */
    check?: (candidate: PluginInstallation, current: PluginInstallation) => Promise<void>;
  },
): Promise<PluginInstallation> {
  const installation = await requirePluginInstallation(db, pluginId);
  const schema = installation.manifest.settings;
  const translated = options.translations === undefined
    ? { ok: true as const, translations: storedPluginSettingTranslations(installation.declaredManifest.settings, installation.storedSettings) }
    : validatePluginSettingTranslations(schema, options.translations);
  if (!translated.ok) {
    throw new PluginError("settings_invalid", translated.errors[0] ? `${translated.errors[0].key}: ${translated.errors[0].message}` : "Invalid translations.", {
      errors: translated.errors,
    });
  }
  // A feature that is off has no settings to write: say which feature to turn on.
  const live = new Set(schema.map((field) => field.key));
  const dormant = Object.keys(values).find((key) => !live.has(key) && installation.declaredManifest.settings.some((field) => field.key === key));
  if (dormant) {
    const owner = pluginFeatureOwners(installation.declaredManifest).settings.get(dormant);
    const feature = installation.declaredManifest.features.find((entry) => entry.id === owner);
    const message = `Turn on ${feature?.name ?? "its feature"} first.`;
    throw new PluginError("settings_invalid", `${dormant}: ${message}`, { errors: [{ key: dormant, message }] });
  }
  const secretsSet = new Set(schema
    .filter((field) => field.type === "secret" && isSealedPluginSecret(installation.storedSettings[field.key]))
    .map((field) => field.key));
  const checked = validatePluginSettingValues(schema, values, secretsSet);
  if (!checked.ok) {
    throw new PluginError("settings_invalid", checked.errors[0] ? `${checked.errors[0].key}: ${checked.errors[0].message}` : "Invalid settings.", {
      errors: checked.errors,
    });
  }
  // A provider's own settings never take an obvious placeholder ("test", "your api key"):
  // the provider would read as not configured anyway, so the save says why now.
  const providerKeys = new Set(installation.manifest.providers.flatMap((provider) => provider.settings ?? []));
  const placeholder = schema.find((field) => providerKeys.has(field.key)
    && typeof checked.values[field.key] === "string"
    && looksLikePlaceholderCredential(checked.values[field.key] as string));
  if (placeholder) {
    const message = `${placeholder.label} looks like a placeholder. Save a real provider value.`;
    throw new PluginError("settings_invalid", `${placeholder.key}: ${message}`, { errors: [{ key: placeholder.key, message }] });
  }
  const writesSecret = schema.some((field) => field.type === "secret" && typeof checked.values[field.key] === "string");
  const key = writesSecret ? await derivePluginSettingsKey(options.credentialEncryptionKey) : null;
  // The settings of features that are off are not in this document: they stay as stored.
  const next: Record<string, unknown> = {};
  for (const field of installation.declaredManifest.settings) {
    const stored = installation.storedSettings[field.key];
    if (!live.has(field.key) && stored !== undefined && stored !== null) next[field.key] = stored;
  }
  for (const field of schema) {
    const value = checked.values[field.key];
    if (field.type === "secret") {
      if (typeof value === "string") next[field.key] = await sealPluginSecret(key!, pluginId, field.key, value);
      else if (value === undefined && secretsSet.has(field.key)) next[field.key] = installation.storedSettings[field.key];
      continue;
    }
    if (value !== undefined && value !== null) next[field.key] = value;
  }
  const storedSettings = withSettingTranslations(next, keepDormantTranslations(translated.translations, installation, live));
  if (options.check && installation.revision === options.expectedRevision) await options.check({ ...installation, storedSettings }, installation);
  const updated = await db.update(pluginInstallations).set({
    settingsJson: JSON.stringify(storedSettings),
    revision: sql`${pluginInstallations.revision} + 1`,
    updatedAt: sql`unixepoch()`,
  }).where(and(
    eq(pluginInstallations.pluginId, pluginId),
    eq(pluginInstallations.revision, options.expectedRevision),
  )).returning({ revision: pluginInstallations.revision });
  await requireRevision(db, pluginId, options.expectedRevision, updated);
  return requirePluginInstallation(db, pluginId);
}

/** What the dashboard may show: plain values and, for secrets, only whether one is set. */
export function describePluginSettings(installation: PluginInstallation): {
  values: PluginSettingValues;
  secrets: Record<string, boolean>;
  /** Translatable settings in the store's other languages, as stored. */
  translations: PluginSettingTranslations;
} {
  const values: PluginSettingValues = {};
  const secrets: Record<string, boolean> = {};
  const defaults = pluginSettingDefaults(installation.manifest.settings);
  for (const field of installation.manifest.settings) {
    const stored = installation.storedSettings[field.key];
    if (field.type === "secret") secrets[field.key] = isSealedPluginSecret(stored);
    else values[field.key] = (stored ?? defaults[field.key] ?? null) as PluginSettingValue;
  }
  return { values, secrets, translations: storedPluginSettingTranslations(installation.manifest.settings, installation.storedSettings) };
}

/**
 * The settings a handler receives: defaults, stored values and opened
 * secrets. A secret that cannot be opened (key missing or rotated) reads as
 * null and is reported so the host can log it; it never fails the call.
 */
export async function readPluginRuntimeSettings(
  installation: PluginInstallation,
  credentialEncryptionKey: string | null | undefined,
): Promise<{ values: PluginSettingValues; unreadableSecrets: string[] }> {
  const read = resolvePluginSettingValues(installation.manifest.settings, installation.storedSettings);
  const values: PluginSettingValues = Object.fromEntries(installation.manifest.settings.map((field) => [field.key, read[field.key] ?? null]));
  const unreadableSecrets: string[] = [];
  const sealed = installation.manifest.settings.filter((field) =>
    field.type === "secret" && isSealedPluginSecret(installation.storedSettings[field.key]));
  if (sealed.length === 0) return { values, unreadableSecrets };
  const key = await derivePluginSettingsKey(credentialEncryptionKey).catch(() => null);
  if (!key) return { values, unreadableSecrets: sealed.map((field) => field.key) };
  for (const field of sealed) {
    const opened = await openPluginSecret(key, installation.pluginId, field.key, installation.storedSettings[field.key] as string);
    if (opened === null) unreadableSecrets.push(field.key);
    else values[field.key] = opened;
  }
  return { values, unreadableSecrets };
}
