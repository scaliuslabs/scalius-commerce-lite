// A plugin's small key/value store (`ctx.kv`), in the relational database so
// it is consistent with the plugin's other state on every provider. Expired
// entries read as absent and are pruned a few at a time on writes. Every
// write advances the entry's revision; `compareAndSet` writes only while the
// live entry is still at the revision read (null: absent).
//
// A value written with `secret` is sealed at rest as the settings' secrets are
// (settings-crypto.ts), bound to its app and key, and opened on every read.
// Its row says so by a leading space: JSON allows one, and `JSON.stringify`
// never writes one, so no plain value is ever taken for a sealed one.
//
// A run may outlive its app (host.ts holds it to its end), so a write adds an
// entry only while the app is installed.

import type { Database } from "@scalius/database/client";
import { buildBatchGuard, isBatchGuardError, safeBatch } from "@scalius/database/client";
import { pluginInstallations, pluginKv } from "@scalius/database/schema";
import { and, asc, eq, gt, inArray, isNull, lte, or, sql } from "drizzle-orm";
import { kvStorageRules, PLUGIN_KV_LIST_LIMIT } from "@scalius/shared/plugins/app-storage";
import { startsWithText } from "../../utils/text-match";
import { PluginError } from "./errors";
import { derivePluginSettingsKey, openPluginSecret, sealPluginSecret } from "./settings-crypto";

const PRUNE_PER_WRITE = 20;
const { requireKvKey, requireKvPrefix, requireKvRevision, requireKvValue, requireKvTtl } = kvStorageRules((code, message) => {
  throw new PluginError(code, message);
});

export interface PluginKvWriteOptions {
  ttlSeconds?: number;
  /** Seal the value at rest; needs `credentialEncryptionKey`. */
  secret?: boolean;
  credentialEncryptionKey?: string | null;
}

const SEALED = " ";
/** What a sealed entry is bound to beside its app: never a setting's name, which holds no control character. */
const sealedField = (key: string) => `kv\u0000${key}`;

const live = () => or(isNull(pluginKv.expiresAt), gt(pluginKv.expiresAt, sql`unixepoch()`));

export async function getPluginKvVersion(
  db: Database,
  pluginId: string,
  key: string,
  credentialEncryptionKey?: string | null,
): Promise<{ value: unknown; revision: number } | null> {
  const row = await db.select({ valueJson: pluginKv.valueJson, revision: pluginKv.revision }).from(pluginKv)
    .where(and(eq(pluginKv.pluginId, pluginId), eq(pluginKv.key, requireKvKey(key)), live()))
    .get();
  if (!row) return null;
  const value = JSON.parse(row.valueJson) as unknown;
  if (!row.valueJson.startsWith(SEALED)) return { value, revision: row.revision };
  // As a secret setting does, one that no longer opens (a replaced key) reads as null; its revision still allows a new write.
  const opened = await openPluginSecret(await derivePluginSettingsKey(credentialEncryptionKey), pluginId, sealedField(key), String(value));
  return { value: opened === null ? null : JSON.parse(opened) as unknown, revision: row.revision };
}

export async function getPluginKv(db: Database, pluginId: string, key: string): Promise<unknown> {
  return (await getPluginKvVersion(db, pluginId, key))?.value ?? null;
}

const CONFLICT_MARKER = "plugin_kv_conflict";
const GONE_MARKER = "plugin_kv_app_gone";

export async function setPluginKv(
  db: Database,
  pluginId: string,
  key: string,
  value: unknown,
  options: PluginKvWriteOptions = {},
): Promise<{ revision: number }> {
  return writePluginKv(db, pluginId, key, value, options, undefined);
}

/**
 * Sets the entry only while it is still at `expectedRevision` (null: no live
 * entry); otherwise nothing changes and it fails `kv_conflict`.
 */
export async function compareAndSetPluginKv(
  db: Database,
  pluginId: string,
  key: string,
  expectedRevision: unknown,
  value: unknown,
  options: PluginKvWriteOptions = {},
): Promise<{ revision: number }> {
  return writePluginKv(db, pluginId, key, value, options, requireKvRevision(expectedRevision));
}

async function writePluginKv(
  db: Database,
  pluginId: string,
  key: string,
  value: unknown,
  options: PluginKvWriteOptions,
  expectedRevision: number | null | undefined,
): Promise<{ revision: number }> {
  const kvKey = requireKvKey(key);
  const plain = requireKvValue(value, options.secret === true);
  const json = options.secret === true
    ? SEALED + JSON.stringify(await sealPluginSecret(await derivePluginSettingsKey(options.credentialEncryptionKey), pluginId, sealedField(kvKey), plain))
    : plain;
  const ttl = requireKvTtl(options.ttlSeconds);
  const expiresAt = ttl === null ? null : sql`unixepoch() + ${ttl}`;
  const entry = and(eq(pluginKv.pluginId, pluginId), eq(pluginKv.key, kvKey));
  const guards = [];
  // An entry that is there needs no app: data kept from a removed app stays current.
  if (typeof expectedRevision !== "number") guards.push(buildBatchGuard(
    db,
    sql`EXISTS (SELECT 1 FROM ${pluginInstallations} WHERE ${pluginInstallations.pluginId} = ${pluginId}) OR EXISTS (SELECT 1 FROM ${pluginKv} WHERE ${entry})`,
    GONE_MARKER,
  ));
  if (expectedRevision !== undefined) guards.push(buildBatchGuard(
    db,
    expectedRevision === null
      ? sql`NOT EXISTS (SELECT 1 FROM ${pluginKv} WHERE ${entry} AND ${live()})`
      : sql`EXISTS (SELECT 1 FROM ${pluginKv} WHERE ${entry} AND ${live()} AND ${pluginKv.revision} = ${expectedRevision})`,
    CONFLICT_MARKER,
  ));
  let results: unknown[];
  try {
    results = await safeBatch(db, [
      ...guards,
      db.insert(pluginKv).values({ pluginId, key: kvKey, valueJson: json, revision: 1, expiresAt, updatedAt: sql`unixepoch()` })
        .onConflictDoUpdate({
          target: [pluginKv.pluginId, pluginKv.key],
          set: {
            valueJson: sql`excluded.value_json`,
            revision: sql`${pluginKv.revision} + 1`,
            expiresAt: sql`excluded.expires_at`,
            updatedAt: sql`excluded.updated_at`,
          },
        })
        .returning({ revision: pluginKv.revision }),
      db.delete(pluginKv).where(and(
        eq(pluginKv.pluginId, pluginId),
        inArray(pluginKv.key, db.select({ key: pluginKv.key }).from(pluginKv)
          .where(and(eq(pluginKv.pluginId, pluginId), lte(pluginKv.expiresAt, sql`unixepoch()`)))
          .limit(PRUNE_PER_WRITE)),
      )),
    ] as never) as unknown[];
  } catch (error) {
    if (isBatchGuardError(error, GONE_MARKER)) {
      throw new PluginError("installation_inactive", "The app is no longer installed, so nothing is kept for it.");
    }
    if (isBatchGuardError(error, CONFLICT_MARKER)) {
      throw new PluginError("kv_conflict", `${kvKey} changed since it was read: read it again and retry.`);
    }
    throw error;
  }
  const rows = results[guards.length];
  const revision = Array.isArray(rows) ? (rows[0] as { revision?: unknown } | undefined)?.revision : undefined;
  return { revision: typeof revision === "number" ? revision : 1 };
}

export async function deletePluginKv(db: Database, pluginId: string, key: string): Promise<void> {
  await db.delete(pluginKv).where(and(eq(pluginKv.pluginId, pluginId), eq(pluginKv.key, requireKvKey(key))));
}

/** Live keys with the prefix (all keys without one), in key order, at most 1000. */
export async function listPluginKv(db: Database, pluginId: string, prefix = ""): Promise<string[]> {
  requireKvPrefix(prefix);
  const rows = await db.select({ key: pluginKv.key }).from(pluginKv)
    .where(and(
      eq(pluginKv.pluginId, pluginId),
      live(),
      prefix ? startsWithText(pluginKv.key, prefix) : undefined,
    ))
    .orderBy(asc(pluginKv.key))
    .limit(PLUGIN_KV_LIST_LIMIT)
    .all();
  return rows.map((row) => row.key);
}
