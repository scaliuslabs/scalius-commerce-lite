// src/settings-store/index.ts
// One typed store for every merchant settings document.
//
// A document is declared once with `defineSettingsDocument()` and owns:
//
//   * storage    - exactly one `settings` row: category = document key,
//                  key = "document", value = JSON, revision = optimistic
//                  concurrency counter (0 means "not stored yet").
//   * validation - one zod schema. Reads merge stored fields over the declared
//                  defaults; a stored value that does not parse reads as its own
//                  default, with a masked warning, and costs no other field.
//                  Writes throw `ValidationError`, and change only what they were
//                  given: every other stored field stays as it is in the row,
//                  the ones that do not parse or are not known here included.
//   * secrets    - declared fields are encrypted with CREDENTIAL_ENCRYPTION_KEY
//                  as v2 envelopes bound to (settings, document key, field), so
//                  a ciphertext copied to another document or field does not
//                  decrypt; a v1 value or another key's is rewritten as v2 by
//                  the next save. They are read back with the strict reader, so hot paths never call
//                  a provider with unreadable ciphertext. Obvious placeholders
//                  read as not configured when the document says so.
//   * writes     - always compare-and-swap on the revision that was read, so a
//                  concurrent save can never be silently overwritten. Editors
//                  send the revision they loaded (`expectedRevision`); a stale
//                  one is a 409 settings_revision_conflict. Several documents
//                  saved by one request commit all-or-nothing through
//                  `writeSettingsDocuments()`.
//   * cache      - an optional per-colo mirror (never for documents with secrets) for
//                  Worker-entry readers that must not open the database.
//
// Relational read failures propagate: checkout and payment readiness must fail
// closed instead of guessing from defaults. Public HTTP caches are not per
// document; route handlers bump the store cache generation after a save.

import { workerCacheHint, type WorkerCacheHint } from "@scalius/shared/worker-cache-hint";
import type { ZodType } from "zod";
import { and, eq, inArray, sql } from "drizzle-orm";
import type { BatchItem } from "drizzle-orm/batch";
import { settings as settingsTable } from "@scalius/database/schema";
import { buildBatchGuard, isBatchGuardError, safeBatch, type Database } from "@scalius/database/client";
import { AppError, ValidationError } from "@scalius/core/errors";
import {
  credentialEnvelopeKeyId,
  credentialKeyId,
  encryptCredential,
  readStoredCredentialStrict,
  type CredentialKeys,
  type CredentialOwner,
} from "@scalius/core/utils/credential-encryption";
import { deps } from "../cache-deps";
import { fixedSettingsOf } from "./fixed-settings";

export { parseFixedSettings, runWithFixedSettings } from "./fixed-settings";

type SQLiteBatchItem = BatchItem<"sqlite">;

/** The `settings.key` value every document row uses. */
export const SETTINGS_DOCUMENT_ROW_KEY = "document";

export const SETTINGS_REVISION_CONFLICT = "settings_revision_conflict";

/** A save based on a revision that is no longer current. Nothing was written. */
export class SettingsRevisionConflictError extends AppError {
  constructor(document: string, expectedRevision: number, currentRevision: number | null) {
    super(
      409,
      SETTINGS_REVISION_CONFLICT,
      "These settings changed in another session. Reload to see the latest, then save again.",
      { document, expectedRevision, currentRevision },
    );
    this.name = "SettingsRevisionConflictError";
  }
}

/** A save that would change what the store's host fixes (`SCALIUS_SETTINGS`). Nothing was written. */
export class SettingFixedByHostError extends AppError {
  constructor(document: string, field: string) {
    super(400, "settings_fixed_by_host", "Whoever hosts this store set this, so it can't be changed here.", { document, field });
    this.name = "SettingFixedByHostError";
  }
}

/** The per-colo mirror the store needs (a hint, never authority; the row is). */
export type SettingsStoreKv = WorkerCacheHint;

/**
 * A 60-second Cache API mirror keyed by the Worker version (a deploy starts
 * empty). Null without the Cache API or a version, so reads fall to the row.
 */
export function settingsMirror(
  env: { CF_VERSION_METADATA?: { id?: unknown } | null } | null | undefined,
): SettingsStoreKv | null {
  return workerCacheHint(env, "settings", 60);
}

/** Per-request capabilities. Both are optional so reads degrade, never crash. */
export interface SettingsDocumentContext {
  kv?: SettingsStoreKv | null;
  /** The installed CREDENTIAL_ENCRYPTION_KEY (a ring when a second is installed), never a JWT fallback. */
  encryptionKey?: CredentialKeys;
}

export interface SettingsDocumentDefinition<T extends object> {
  /** Stored as `settings.category`. */
  key: string;
  schema: ZodType<T>;
  defaults: T;
  /** Secret field -> label used in masked strict-read errors. */
  secretFields?: Partial<Record<keyof T & string, string>>;
  /** Obvious dummy credentials read as not configured. */
  isPlaceholderSecret?: (value: string) => boolean;
  /** Per-colo mirror key (60 s). Documents with secrets cannot declare one. */
  cacheKey?: string;
}

/** A stored document row as `selectSettingsDocuments()` returns it. */
export interface SettingsDocumentRow {
  category: string;
  value: string;
  revision: number;
}

export interface SettingsDocumentReadResult<T> {
  value: T;
  /** The stored revision; 0 when the document has never been saved. */
  revision: number;
  /** Whether a row exists (it may still have failed validation). */
  stored: boolean;
  /**
   * A stored row that is not JSON, or has a value that does not parse; `value`
   * then has the default in its place. Checkout authority readers must refuse
   * rather than guess.
   */
  invalid: boolean;
  /** The stored fields that do not parse: each stays in the row until a save gives it a value (`unreadable-settings.ts` tells staff). */
  unread: string[];
  /** Strict-read failures per secret field. Never contains secret material. */
  secretErrors: Partial<Record<keyof T & string, string>>;
  /** Whether each secret field resolved to a usable, non-placeholder value. */
  secretsConfigured: Partial<Record<keyof T & string, boolean>>;
}

export interface SettingsDocumentWriteOptions extends SettingsBatchOptions {
  /**
   * Compare-and-swap against this revision (0 = the document must not exist).
   * Without it a plain patch is re-applied on a newer document (internal
   * writers only; merchant editors always send the revision they loaded).
   */
  expectedRevision?: number;
  /** Replace the whole document (over the defaults) instead of patching it. */
  replace?: boolean;
}

export interface SettingsBatchOptions {
  /** Statements committed in the same batch before / after the document writes. */
  before?: SQLiteBatchItem[];
  after?: SQLiteBatchItem[];
}

/** One document's part of a `writeSettingsDocuments()` batch. */
export interface SettingsDocumentWriteRequest<T extends object = object> {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  document: SettingsDocument<any>;
  patch: Partial<T>;
  ctx?: SettingsDocumentContext;
  expectedRevision?: number;
  replace?: boolean;
}

/** A validated, encoded write that has not been committed yet. */
export interface PreparedSettingsWrite<T extends object> {
  key: string;
  /** The revision the write was built on; the batch fails if it moved. */
  baseRevision: number;
  value: T;
  guard: SQLiteBatchItem;
  statement: SQLiteBatchItem;
  /** Refreshes the mirror once the batch committed. */
  committed(): Promise<void>;
}

export interface SettingsDocumentWriteResult<T> {
  value: T;
  revision: number;
  /** What the batch's `after` statements answered, in order. */
  after?: unknown[];
}

export interface SettingsDocument<T extends object> {
  readonly key: string;
  readonly defaults: T;
  /** Resolves this document from rows read with `selectSettingsDocuments()`. */
  fromRows(
    rows: readonly SettingsDocumentRow[],
    ctx?: SettingsDocumentContext,
  ): Promise<SettingsDocumentReadResult<T>>;
  read(db: Database, ctx?: SettingsDocumentContext): Promise<T>;
  readDetailed(
    db: Database,
    ctx?: SettingsDocumentContext,
    options?: { skipCache?: boolean },
  ): Promise<SettingsDocumentReadResult<T>>;
  write(
    db: Database,
    patch: Partial<T>,
    ctx?: SettingsDocumentContext,
    options?: SettingsDocumentWriteOptions,
  ): Promise<SettingsDocumentWriteResult<T>>;
  /** Reads, merges, validates and encodes one write; see `writeSettingsDocuments()`. */
  prepareWrite(
    db: Database,
    patch: Partial<T>,
    ctx?: SettingsDocumentContext,
    options?: { expectedRevision?: number; replace?: boolean },
  ): Promise<PreparedSettingsWrite<T>>;
  /** Cache-only read, for Worker-entry paths that must not open the database. */
  readCached(ctx?: SettingsDocumentContext): Promise<T | null>;
  writeCached(ctx: SettingsDocumentContext | undefined, value: T): Promise<void>;
  invalidate(ctx?: SettingsDocumentContext): Promise<void>;
  /** The fields the store's host fixes here: a screen shows them, and no field for them. */
  fixedByHost(): Array<keyof T & string>;
}

/**
 * A read that must fail closed: `ok: false` when the relational read failed
 * or the stored row is not valid, never the defaults in disguise.
 */
export type StrictSettingsRead<T> =
  | { ok: true; value: T; revision: number }
  | { ok: false; reason: "unreadable" | "invalid" };

export async function readSettingsDocumentStrict<T extends object>(
  document: SettingsDocument<T>,
  db: Database,
  ctx?: SettingsDocumentContext,
): Promise<StrictSettingsRead<T>> {
  let result: SettingsDocumentReadResult<T>;
  try {
    result = await document.readDetailed(db, ctx);
  } catch (error) {
    console.warn(`[Settings] ${document.key} could not be read: ${maskedMessage(error)}`);
    return { ok: false, reason: "unreadable" };
  }
  if (result.invalid) return { ok: false, reason: "invalid" };
  return { ok: true, value: result.value, revision: result.revision };
}

/**
 * One batchable read of several documents' rows. Inside a public render's
 * dependency scope it declares `set:<document>:document` for each document
 * asked for (present or not), the key the settings triggers advance.
 */
export function selectSettingsDocuments(
  db: Database,
  documents: readonly { key: string }[],
) {
  return db
    .select({
      category: settingsTable.category,
      value: settingsTable.value,
      revision: settingsTable.revision,
    })
    .from(settingsTable)
    .where(settingsDocumentsJoin(documents));
}

/**
 * The condition that reads `documents` beside another source in a statement
 * the caller already runs (`.leftJoin(settings, settingsDocumentsJoin(docs))`
 * on a one-row source): a row per stored document, or one row with null
 * settings columns. It pins the document rows, so each read declares only its
 * own documents. Pass the joined `category`, `value` and `revision` to
 * `fromRows`.
 */
export function settingsDocumentsJoin(documents: readonly { key: string }[]) {
  for (const document of documents) deps.settings(document.key, SETTINGS_DOCUMENT_ROW_KEY);
  return and(
    eq(settingsTable.key, SETTINGS_DOCUMENT_ROW_KEY),
    inArray(settingsTable.category, documents.map((document) => document.key)),
  )!;
}

const SCOPED_READS = Symbol("scalius.scopedReads");

type ScopedReads = Map<string, Promise<unknown>>;

function scopedReadsOf(db: Database): ScopedReads | undefined {
  return (db as unknown as { [SCOPED_READS]?: ScopedReads })[SCOPED_READS];
}

/**
 * A handle for one unit of background work (one notification's dispatch) on
 * which each settings document, and each read passed to `readOnce`, is read
 * at most once. The memo lives on the returned handle, never in module state,
 * so it ends with the work that holds it. Document writes through the handle
 * and `forgetScopedRead` drop what they change. Request handlers do not use
 * one: their reads declare the cache dependencies.
 */
export function withScopedReads(db: Database): Database {
  if (scopedReadsOf(db)) return db;
  return Object.create(db, { [SCOPED_READS]: { value: new Map() } }) as Database;
}

/** `load` once per key on a `withScopedReads` handle (a failed load is not kept); every call loads on any other handle. */
export function readOnce<T>(db: Database, key: string, load: () => Promise<T>): Promise<T> {
  const reads = scopedReadsOf(db);
  if (!reads) return load();
  const known = reads.get(key) as Promise<T> | undefined;
  if (known) return known;
  const pending = load();
  reads.set(key, pending);
  pending.catch(() => {
    if (reads.get(key) === pending) reads.delete(key);
  });
  return pending;
}

/** Drops a `readOnce` result after a write through the same handle changed it. */
export function forgetScopedRead(db: Database, key: string): void {
  scopedReadsOf(db)?.delete(key);
}

const documentReadKey = (key: string) => `settings:${key}`;

/**
 * Several documents' rows in one statement. On a `withScopedReads` handle
 * only the documents it has not read yet are selected, and each is kept for
 * the handle's later reads.
 */
export async function readSettingsDocuments(
  db: Database,
  documents: readonly { key: string }[],
): Promise<SettingsDocumentRow[]> {
  const reads = scopedReadsOf(db);
  if (!reads) return selectSettingsDocuments(db, documents);
  const missing = documents.filter((document) => !reads.has(documentReadKey(document.key)));
  if (missing.length > 0) {
    const pending = selectSettingsDocuments(db, missing).then((rows) => rows as SettingsDocumentRow[]);
    for (const document of missing) {
      const row = pending.then((rows) => rows.find((candidate) => candidate.category === document.key));
      reads.set(documentReadKey(document.key), row);
      row.catch(() => {
        if (reads.get(documentReadKey(document.key)) === row) reads.delete(documentReadKey(document.key));
      });
    }
  }
  const rows = await Promise.all(documents.map((document) => reads.get(documentReadKey(document.key)) as Promise<SettingsDocumentRow | undefined>));
  return rows.filter((row): row is SettingsDocumentRow => row !== undefined);
}

/**
 * Keeps documents' rows a caller selected in its own batch
 * (`selectSettingsDocuments`) for a `withScopedReads` handle's later reads; a
 * document without a row is kept as not stored. No-op on any other handle.
 */
export function rememberSettingsDocuments(
  db: Database,
  documents: readonly { key: string }[],
  rows: readonly SettingsDocumentRow[],
): void {
  const reads = scopedReadsOf(db);
  if (!reads) return;
  for (const document of documents) {
    reads.set(documentReadKey(document.key), Promise.resolve(rows.find((row) => row.category === document.key)));
  }
}

function maskedMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function describeValidationFailure(error: unknown): string {
  const issues = (error as { issues?: Array<{ path?: PropertyKey[]; message?: string }> })?.issues;
  if (!Array.isArray(issues) || issues.length === 0) return "is not valid";
  return issues
    .slice(0, 5)
    .map((issue) => {
      const path = Array.isArray(issue.path) ? issue.path.join(".") : "";
      return path ? `${path}: ${issue.message ?? "invalid"}` : issue.message ?? "invalid";
    })
    .join("; ");
}

/** The fields a failed validation names. */
function failedFields(error: unknown): string[] {
  const issues = (error as { issues?: Array<{ path?: PropertyKey[] }> })?.issues ?? [];
  return [...new Set(issues.flatMap((issue) => typeof issue.path?.[0] === "string" ? [issue.path[0]] : []))];
}

function decodeRecord(raw: string): Record<string, unknown> | null {
  try {
    const decoded = JSON.parse(raw) as unknown;
    return decoded && typeof decoded === "object" && !Array.isArray(decoded)
      ? decoded as Record<string, unknown>
      : null;
  } catch {
    return null;
  }
}

const WRITE_ATTEMPTS = 3;
const REVISION_GUARD_MARKER = "settings_revision_conflict";

/** Fails the batch unless the document is still at `revision` (0 = absent). */
function revisionGuard(db: Database, key: string, revision: number): SQLiteBatchItem {
  const matching = sql`SELECT 1 FROM ${settingsTable} WHERE ${settingsTable.key} = ${SETTINGS_DOCUMENT_ROW_KEY} AND ${settingsTable.category} = ${key}`;
  return buildBatchGuard(
    db,
    revision === 0
      ? sql`NOT EXISTS (${matching})`
      : sql`EXISTS (${matching} AND ${settingsTable.revision} = ${revision})`,
    REVISION_GUARD_MARKER,
  );
}

/**
 * Commits one or more document writes in one batch, all-or-nothing: each
 * write is checked against the revision it was built on (and the
 * `expectedRevision` its editor loaded), so a stale write aborts the whole
 * batch, including `before`/`after`. Writes without an expected revision are
 * rebuilt on the newer documents and retried.
 */
export async function writeSettingsDocuments(
  db: Database,
  requests: readonly SettingsDocumentWriteRequest[],
  options: SettingsBatchOptions = {},
): Promise<Array<SettingsDocumentWriteResult<object>>> {
  const before = options.before ?? [];
  const after = options.after ?? [];
  const retryable = requests.every((request) => request.expectedRevision === undefined);
  for (const request of requests) forgetScopedRead(db, documentReadKey(request.document.key));
  for (let attempt = 1; ; attempt += 1) {
    const prepared: Array<PreparedSettingsWrite<object>> = [];
    for (const request of requests) {
      prepared.push(await request.document.prepareWrite(db, request.patch, request.ctx, request));
    }
    let results: unknown[] | null = null;
    let failure: unknown = null;
    try {
      results = await safeBatch(db, [
        ...prepared.map((write) => write.guard),
        ...before,
        ...prepared.map((write) => write.statement),
        ...after,
      ] as never) as unknown[];
    } catch (error) {
      failure = error;
    }
    const offset = prepared.length + before.length;
    const written = results
      ? prepared.map((_, index) => (results[offset + index] as Array<{ revision: number }> | undefined)?.[0])
      : [];
    if (results && written.every(Boolean)) {
      await Promise.all(prepared.map((write) => write.committed()));
      // A read through the handle while the batch ran may have kept the old row.
      for (const write of prepared) forgetScopedRead(db, documentReadKey(write.key));
      return prepared.map((write, index) => ({ value: write.value, revision: written[index]!.revision, ...(after.length > 0 ? { after: results.slice(offset + prepared.length) } : {}) }));
    }

    // Tell a moved revision apart from any other failure (e.g. a media guard).
    // A failed revision guard is a conflict whatever the re-read finds.
    const rows = await selectSettingsDocuments(db, prepared.map((write) => ({ key: write.key })));
    const current = (key: string) => rows.find((row) => row.category === key)?.revision ?? 0;
    const moved = prepared.find((write) => current(write.key) !== write.baseRevision);
    if (!moved && failure && !isBatchGuardError(failure, REVISION_GUARD_MARKER)) throw failure;
    const conflicted = moved ?? prepared[0]!;
    if (!retryable || attempt >= WRITE_ATTEMPTS) {
      throw new SettingsRevisionConflictError(
        conflicted.key,
        conflicted.baseRevision,
        current(conflicted.key),
      );
    }
  }
}

export function defineSettingsDocument<T extends object>(
  definition: SettingsDocumentDefinition<T>,
): SettingsDocument<T> {
  const label = definition.key;
  const secretFields = Object.keys(definition.secretFields ?? {}) as Array<keyof T & string>;

  if (secretFields.length > 0 && definition.cacheKey) {
    // Decrypted provider credentials are never mirrored.
    throw new Error(
      `Settings document ${label} declares secret fields and a mirror. Secrets must not be cached.`,
    );
  }

  /** A secret's owner: its ciphertext decrypts only in this document and field. */
  function ownerOf(field: string): CredentialOwner {
    return { table: "settings", row: definition.key, field };
  }

  function validate(candidate: unknown): { ok: true; value: T } | { ok: false; error: unknown } {
    const result = definition.schema.safeParse(candidate);
    return result.success ? { ok: true, value: result.data } : { ok: false, error: result.error };
  }

  /** The fields the store's host fixes here. A secret is never one: it is stored encrypted for its row. */
  function fixedFields(): Record<string, unknown> {
    const fixed = Object.entries(fixedSettingsOf(definition.key) ?? {})
      .filter(([field]) => Object.hasOwn(definition.defaults, field) && !secretFields.includes(field as keyof T & string));
    return Object.fromEntries(fixed);
  }

  /** The document where no row says otherwise: the defaults, under what the host fixes. */
  function withoutRow(fixed: Record<string, unknown>): T {
    const validated = Object.keys(fixed).length > 0 ? validate({ ...definition.defaults, ...fixed }) : null;
    return validated?.ok ? validated.value : { ...definition.defaults };
  }

  /** `plain` over the defaults. A field that does not parse has its default, and so has every field when none can be named. */
  function withDefaults(plain: Record<string, unknown>, fixed: Record<string, unknown>, where: string): { value: T; invalid: boolean; unread: string[] } {
    const candidate: Record<string, unknown> = { ...definition.defaults, ...plain, ...fixed };
    const unread = new Set<string>();
    for (let validated = validate(candidate); ; validated = validate(candidate)) {
      if (validated.ok) return { value: validated.value, invalid: unread.size > 0, unread: [...unread] };
      // Fail soft: a merchant never loses the storefront, or the rest of the document, to one bad value.
      console.warn(`[Settings] ${label} ${where} ${describeValidationFailure(validated.error)}; using defaults.`);
      const failed = failedFields(validated.error).filter((field) => Object.hasOwn(candidate, field) && !unread.has(field));
      if (failed.length === 0) return { value: withoutRow(fixed), invalid: true, unread: Object.keys(plain) };
      for (const field of failed) {
        unread.add(field);
        if (Object.hasOwn(definition.defaults, field)) candidate[field] = definition.defaults[field as keyof T];
        else delete candidate[field];
      }
    }
  }

  async function resolveRow(
    row: SettingsDocumentRow | undefined,
    ctx: SettingsDocumentContext,
    /** A save builds on the row alone, so what the host fixes is never written into it. */
    fixed: Record<string, unknown> = fixedFields(),
  ): Promise<SettingsDocumentReadResult<T>> {
    const secretErrors: Partial<Record<keyof T & string, string>> = {};
    const secretsConfigured: Partial<Record<keyof T & string, boolean>> = {};
    if (!row) {
      for (const field of secretFields) secretsConfigured[field] = false;
      return { value: withoutRow(fixed), revision: 0, stored: false, invalid: false, unread: [], secretErrors, secretsConfigured };
    }

    const plain = decodeRecord(row.value);
    if (!plain) {
      console.warn(`[Settings] ${label} stored value is not a JSON document; using defaults.`);
      for (const field of secretFields) secretsConfigured[field] = false;
      return {
        value: withoutRow(fixed),
        revision: row.revision,
        stored: true,
        invalid: true,
        unread: [],
        secretErrors,
        secretsConfigured,
      };
    }

    for (const field of secretFields) {
      const stored = plain[field];
      const result = await readStoredCredentialStrict(
        typeof stored === "string" ? stored : "",
        ctx.encryptionKey,
        definition.secretFields?.[field] ?? `${label} ${field}`,
        ownerOf(field),
      );
      if (result.error) {
        // Masked: the message never contains credential material.
        console.warn(`[Settings] ${label} ${field} is not readable:`, result.error);
        secretErrors[field] = result.error;
        plain[field] = definition.defaults[field];
        secretsConfigured[field] = false;
        continue;
      }
      const placeholder = Boolean(result.value)
        && Boolean(definition.isPlaceholderSecret?.(result.value));
      plain[field] = placeholder ? definition.defaults[field] : result.value;
      secretsConfigured[field] = Boolean(result.value) && !placeholder;
    }

    return {
      ...withDefaults(plain, fixed, "stored document"),
      revision: row.revision,
      stored: true,
      secretErrors,
      secretsConfigured,
    };
  }

  async function readRow(db: Database): Promise<SettingsDocumentRow | undefined> {
    const rows = await selectSettingsDocuments(db, [definition]);
    return rows[0];
  }

  /** The stored row, read once on a `withScopedReads` handle (a write always reads it fresh). */
  async function readRowOnce(db: Database): Promise<SettingsDocumentRow | undefined> {
    return (await readSettingsDocuments(db, [definition]))[0];
  }

  async function readCache(ctx: SettingsDocumentContext): Promise<T | null> {
    if (!definition.cacheKey || !ctx.kv) return null;
    // A public render never bakes the mirror in: it may lag the row the
    // entry's dependency key validates, so it
    // reads the tracked row instead.
    if (deps.active()) return null;
    let cached: string | null;
    try {
      cached = await ctx.kv.get(definition.cacheKey);
    } catch (error: unknown) {
      console.warn(`[Settings] mirror read failed for ${label}:`, maskedMessage(error));
      return null;
    }
    if (cached === null) return null;
    const plain = decodeRecord(cached);
    if (!plain) return null;
    const validated = validate({ ...definition.defaults, ...plain, ...fixedFields() });
    return validated.ok ? validated.value : null;
  }

  async function writeCache(ctx: SettingsDocumentContext, value: T): Promise<void> {
    if (!definition.cacheKey || !ctx.kv) return;
    try {
      await ctx.kv.put(definition.cacheKey, JSON.stringify(value));
    } catch (error: unknown) {
      console.warn(`[Settings] mirror write failed for ${label}:`, maskedMessage(error));
    }
  }

  async function forgetCache(ctx: SettingsDocumentContext): Promise<void> {
    if (!definition.cacheKey || !ctx.kv) return;
    try {
      await ctx.kv.delete(definition.cacheKey);
    } catch (error: unknown) {
      console.warn(`[Settings] mirror delete failed for ${label}:`, maskedMessage(error));
    }
  }

  /**
   * What a save leaves in the row: the values it was given, and every other
   * stored field as it stands there, so a value that does not parse, or that
   * another version of the store wrote, is still there to repair. A document
   * saved whole (`replace`) leaves out the known fields it was not given.
   */
  function keepStored(value: T, patched: ReadonlySet<string>, stored: Record<string, unknown> | null, current: SettingsDocumentReadResult<T>, whole: boolean): Record<string, unknown> {
    const next: Record<string, unknown> = { ...(value as Record<string, unknown>) };
    const saved = current.value as Record<string, unknown>;
    const kept = Object.entries(stored ?? {}).filter(([field]) => !patched.has(field) && !secretFields.includes(field as keyof T & string)
      && (!Object.hasOwn(saved, field) || current.unread.includes(field) || (!whole && JSON.stringify(next[field]) === JSON.stringify(saved[field]))));
    const row = { ...next, ...Object.fromEntries(kept) };
    // Where the fault is no one field's (or the whole document is read by one of them), what is kept would hide what is saved.
    const back = withDefaults({ ...row, ...Object.fromEntries(secretFields.map((field) => [field, next[field]])) }, {}, "document as saved");
    const same = (field: string) => JSON.stringify((back.value as Record<string, unknown>)[field]) === JSON.stringify(next[field]);
    return [...patched].every(same) ? row : { ...Object.fromEntries(kept.filter(([field]) => !Object.hasOwn(saved, field))), ...next };
  }

  /**
   * Encodes the stored row. A secret the caller did not patch is carried over
   * as the exact stored ciphertext when it is already a v2 envelope under the
   * writing key; any other stored form (v1, another installed key, legacy
   * plain text) is rewritten as one when this request can read it, and
   * otherwise carried over as it is: a save never wipes a credential this
   * request had no key to read.
   */
  async function encodeRow(
    plain: Record<string, unknown>,
    patched: ReadonlySet<string>,
    storedPlain: Record<string, unknown> | null,
    ctx: SettingsDocumentContext,
  ): Promise<string> {
    const writer = typeof ctx.encryptionKey === "string" ? ctx.encryptionKey : ctx.encryptionKey?.[0];
    const writerId = writer ? await credentialKeyId(writer) : null;
    for (const field of secretFields) {
      let secret: string;
      const stored = storedPlain?.[field];
      if (!patched.has(field) && typeof stored === "string") {
        if (!stored.trim() || (writerId && credentialEnvelopeKeyId(stored) === writerId)) {
          plain[field] = stored;
          continue;
        }
        const read = await readStoredCredentialStrict(stored, ctx.encryptionKey, field, ownerOf(field));
        if (read.error || !writerId) {
          plain[field] = stored;
          continue;
        }
        secret = read.value.trim();
      } else {
        secret = typeof plain[field] === "string" ? (plain[field] as string).trim() : "";
      }
      if (!secret) {
        plain[field] = "";
        continue;
      }
      if (!ctx.encryptionKey || !writer) {
        throw new ValidationError(
          "CREDENTIAL_ENCRYPTION_KEY is required to store provider credentials.",
        );
      }
      plain[field] = await encryptCredential(secret, ctx.encryptionKey, ownerOf(field));
    }
    return JSON.stringify(plain);
  }

  function writeStatement(db: Database, encoded: string, currentRevision: number) {
    if (currentRevision === 0) {
      return db
        .insert(settingsTable)
        .values({
          id: crypto.randomUUID(),
          key: SETTINGS_DOCUMENT_ROW_KEY,
          category: definition.key,
          value: encoded,
          type: "json",
          revision: 1,
        })
        .onConflictDoNothing({ target: [settingsTable.key, settingsTable.category] })
        .returning({ revision: settingsTable.revision });
    }
    return db
      .update(settingsTable)
      .set({
        value: encoded,
        type: "json",
        revision: sql`${settingsTable.revision} + 1`,
        updatedAt: sql`unixepoch()`,
      })
      .where(and(
        eq(settingsTable.key, SETTINGS_DOCUMENT_ROW_KEY),
        eq(settingsTable.category, definition.key),
        eq(settingsTable.revision, currentRevision),
      ))
      .returning({ revision: settingsTable.revision });
  }

  async function readDetailed(
    db: Database,
    ctx: SettingsDocumentContext = {},
    options: { skipCache?: boolean } = {},
  ): Promise<SettingsDocumentReadResult<T>> {
    if (!options.skipCache) {
      const cached = await readCache(ctx);
      if (cached) {
        return { value: cached, revision: 0, stored: true, invalid: false, unread: [], secretErrors: {}, secretsConfigured: {} };
      }
    }
    const row = await readRowOnce(db);
    const result = await resolveRow(row, ctx);
    if (definition.cacheKey && ctx.kv) {
      // The mirror holds the merchant's own values, and each read lays over them what its host fixes: the next one may fix nothing.
      const saved = Object.keys(fixedFields()).length > 0 ? await resolveRow(row, ctx, {}) : result;
      // Never cache the defaults that stand in for an unreadable row as if saved.
      if (!saved.invalid) await writeCache(ctx, saved.value);
    }
    return result;
  }

  async function prepareWrite(
    db: Database,
    patch: Partial<T>,
    ctx: SettingsDocumentContext = {},
    options: { expectedRevision?: number; replace?: boolean } = {},
  ): Promise<PreparedSettingsWrite<T>> {
    const fixed = fixedFields();
    const patched = new Set(
      Object.keys(patch).filter((field) => patch[field as keyof T] !== undefined),
    );
    // An editor sends the whole form back: what the host fixes is left out of the save, and refused where it differs.
    const effective = withoutRow(fixed);
    for (const field of Object.keys(fixed)) {
      if (!patched.delete(field)) continue;
      if (JSON.stringify(patch[field as keyof T]) === JSON.stringify(effective[field as keyof T])) continue;
      throw new SettingFixedByHostError(label, field);
    }
    const row = await readRow(db);
    const current = await resolveRow(row, ctx, {});
    if (options.expectedRevision !== undefined && options.expectedRevision !== current.revision) {
      throw new SettingsRevisionConflictError(label, options.expectedRevision, current.revision);
    }

    const merged: Record<string, unknown> = {
      ...((options.replace ? definition.defaults : current.value) as Record<string, unknown>),
    };
    // Left out of the save, so as saved: the merchant's own value stands again when the host takes its own away.
    for (const field of Object.keys(fixed)) merged[field] = current.value[field as keyof T];
    for (const field of patched) merged[field] = patch[field as keyof T];
    const validated = validate(merged);
    if (!validated.ok) {
      throw new ValidationError(
        `${label} settings ${describeValidationFailure(validated.error)}`,
      );
    }

    const stored = row ? decodeRecord(row.value) : null;
    const plain = keepStored(validated.value, patched, stored, current, options.replace === true);
    const encoded = await encodeRow(plain, patched, stored, ctx);
    // The mirror never has the default that stands in for a value nobody could read.
    const unread = current.unread.some((field) => !patched.has(field));
    const saved = Object.keys(fixed).length > 0
      ? withDefaults(validated.value as Record<string, unknown>, fixed, "document as saved").value
      : validated.value;
    return {
      key: label,
      baseRevision: current.revision,
      value: saved,
      guard: revisionGuard(db, label, current.revision),
      statement: writeStatement(db, encoded, current.revision),
      committed: () => unread ? forgetCache(ctx) : writeCache(ctx, validated.value),
    };
  }

  const document: SettingsDocument<T> = {
    key: definition.key,
    defaults: definition.defaults,
    fromRows(rows, ctx = {}) {
      return resolveRow(rows.find((row) => row.category === definition.key), ctx);
    },
    readDetailed,
    async read(db, ctx) {
      return (await readDetailed(db, ctx)).value;
    },
    async write(db, patch, ctx, options = {}) {
      const [written] = await writeSettingsDocuments(db, [{
        document,
        patch,
        ctx,
        expectedRevision: options.expectedRevision,
        replace: options.replace,
      }], options);
      return written as SettingsDocumentWriteResult<T>;
    },
    prepareWrite,
    readCached(ctx = {}) {
      return readCache(ctx);
    },
    async writeCached(ctx = {}, value) {
      await writeCache(ctx, value);
    },
    invalidate: (ctx = {}) => forgetCache(ctx),
    fixedByHost: () => Object.keys(fixedFields()) as Array<keyof T & string>,
  };
  return document;
}
