/**
 * Test-only shadow engines (`SCALIUS_TEST_SHADOW=postgres|turso`): every
 * statement a node:sqlite test database runs, through the D1 binding, the
 * Turso harness or the test's own synchronous handle, is replayed in order on
 * a second engine and its outcome compared: the rows (in order only when the
 * statement orders them, otherwise as a multiset), the rows a write changed,
 * and the kind of a refusal (`DatabaseError.kind` and marker). The primary
 * runs synchronously; the replay is a promise chain behind it, settled after
 * each test (scripts/vitest-setup.mjs), which fails the test on a mismatch.
 *
 * A database whose state the second engine cannot follow (DDL on PostgreSQL,
 * foreign keys off, a test clock on the Turso engine, which registers no SQL
 * functions) stops replaying with a note naming the capability: notes never
 * fail a test, mismatches do. A shadow goes on after a mismatch, so a second
 * difference is not hidden behind the first; each statement is reported once,
 * and a database that differs in MISMATCHES_PER_DATABASE statements stops.
 *
 * Never import this from Worker code.
 */
import { createHash } from "node:crypto";
import { DatabaseSync, type StatementSync } from "node:sqlite";

import { readSqliteTimeFrom } from "./sqlite-time";
import { postgresDatabaseError, sqliteDatabaseError, type DatabaseError } from "../errors";
import { SQLITE_LIST_LEAD } from "./statement-census";

/** A database this far apart from its shadow has nothing more to say. */
const MISMATCHES_PER_DATABASE = 25;

type ShadowProvider = "postgres" | "turso";

type Method = "exec" | "run" | "all" | "get" | "iterate";

type Outcome =
  | { ok: true; rows?: unknown[][]; changes?: number }
  | { ok: false; kind: string; marker?: string; message: string };

interface Captured {
  /** `application`: through the D1 binding or the Turso harness; `fixture`: the test's own handle. */
  source: "application" | "fixture";
  sql: string;
  params: readonly unknown[];
  method: Method;
  outcome: Outcome;
  /** The time the primary's clock read when it ran (ms). */
  now: number;
  /** Where the primary's rows, read as objects, keep the last of two columns of one name: the places they keep. */
  kept?: readonly number[];
  /** The statement's number: with `now` it makes the ids its triggers write. */
  number: number;
  /** The second engine reads its own wall clock (Turso): times a moment apart match. */
  wallClock: boolean;
  inTransaction: boolean;
}

export interface ShadowMismatch {
  provider: ShadowProvider;
  origin: string;
  sql: string;
  params: readonly unknown[];
  primary: Outcome;
  shadow: Outcome;
  reason: string;
}

export interface ShadowNote {
  provider: ShadowProvider;
  origin: string;
  /** `stopped`: the shadow cannot follow this database any further; `review`: an order or LIMIT difference ties may explain. */
  kind: "stopped" | "review";
  reason: string;
  sql?: string;
}

interface Backend {
  execute(entry: Captured): Promise<Outcome>;
  close(): Promise<void>;
}

interface Registry {
  shadows: Set<Shadow>;
  mismatches: ShadowMismatch[];
  notes: ShadowNote[];
  replayed: number;
}

const REGISTRY = Symbol.for("scalius.testShadow");

function registry(): Registry {
  const global = globalThis as { [REGISTRY]?: Registry };
  return global[REGISTRY] ??= { shadows: new Set(), mismatches: [], notes: [], replayed: 0 };
}

/** The shadow engine the environment asks for, or undefined. */
function shadowProvider(): ShadowProvider | undefined {
  const value = process.env.SCALIUS_TEST_SHADOW?.trim();
  if (!value) return undefined;
  if (value !== "postgres" && value !== "turso") throw new Error(`SCALIUS_TEST_SHADOW must be "postgres" or "turso", got "${value}".`);
  return value;
}

function errorOutcome(error: DatabaseError): Outcome {
  return { ok: false, kind: error.kind, ...(error.marker ? { marker: error.marker } : {}), message: error.message.slice(0, 500) };
}

// ---------------------------------------------------------------------------
// What a second engine can replay.

type Step = { replay: true } | { replay: false; stop?: string; skip?: string };

const TRANSACTION_CONTROL = /^\s*(?:begin|commit|end|rollback|savepoint|release)\b/i;
const SQLITE_INTERNAL = /\b(?:sqlite_master|sqlite_schema|sqlite_sequence|sqlite_temp_master|total_changes\s*\(|last_insert_rowid\s*\(|sqlite_version\s*\(|sqlite_compileoption_used\s*\()/i;
const FTS = /\b\w*_fts\w*\b|\bfts5\b/i;

function step(sql: string, provider: ShadowProvider): Step {
  const text = sql.trim();
  if (!text) return { replay: false };
  if (/^pragma\s+foreign_keys\s*=\s*(?:off|0|false|no)\b/i.test(text)) {
    return provider === "turso" ? { replay: true } : { replay: false, stop: "foreign keys switched off (PostgreSQL always enforces them)" };
  }
  if (/^pragma\b/i.test(text)) return provider === "turso" && /^pragma\s+foreign_keys\b/i.test(text) ? { replay: true } : { replay: false, skip: "pragma" };
  if (/^(?:vacuum|analyze|reindex|explain)\b/i.test(text)) return { replay: false, skip: "maintenance" };
  if (/^(?:attach|detach)\b/i.test(text)) return { replay: false, stop: "attached database" };
  if (SQLITE_INTERNAL.test(text)) return { replay: false, skip: "sqlite-internal" };
  // The migration runner's own ledger, which the PostgreSQL test schema leaves empty.
  if (provider === "postgres" && /\bscalius_schema_migrations\b/i.test(text)) return { replay: false, skip: "migration ledger" };
  // FTS5 is a D1 capability (provider.ts): neither the Turso engine nor PostgreSQL has it.
  if (FTS.test(text)) return { replay: false, skip: "fts5" };
  // The application writes cache_dep its own way on PostgreSQL (a change log: cache-dep-writes.ts),
  // so the SQLite-shaped statement and the rows it reads have no PostgreSQL counterpart.
  if (provider === "postgres" && /\bcache_(?:dep|clock)\b/i.test(text)) return { replay: false, skip: "cache-dep layout" };
  // A SQLite access path (rowid lookups, FTS5 candidates) the application takes only off PostgreSQL.
  // A write by rowid moves the primary alone: nothing after it can be compared.
  if (provider === "postgres" && /\browid\b/i.test(text)) {
    return /^(?:insert|update|delete|replace)\b/i.test(text) ? { replay: false, stop: "a write by rowid" } : { replay: false, skip: "rowid access path" };
  }
  if (provider === "postgres" && SQLITE_LIST_LEAD.test(text)) return { replay: false, skip: "list lead" };
  if (/^(?:create|drop|alter)\b/i.test(text)) {
    return provider === "turso" ? { replay: true } : { replay: false, stop: "DDL (a SQLite schema change has no PostgreSQL replay)" };
  }
  return { replay: true };
}

/** A script's statements, split at semicolons outside quotes, comments and trigger bodies. */
function splitSqlScript(script: string): string[] {
  const statements: string[] = [];
  let start = 0;
  let depth = 0;
  let index = 0;
  const word = /[A-Za-z_]/;
  while (index < script.length) {
    const character = script[index]!;
    if (character === "'" || character === '"' || character === "`") {
      const end = script.indexOf(character, index + 1);
      index = end < 0 ? script.length : end + 1;
      continue;
    }
    if (character === "-" && script[index + 1] === "-") {
      const end = script.indexOf("\n", index);
      index = end < 0 ? script.length : end + 1;
      continue;
    }
    if (character === "/" && script[index + 1] === "*") {
      const end = script.indexOf("*/", index + 2);
      index = end < 0 ? script.length : end + 2;
      continue;
    }
    if (word.test(character) && (index === 0 || !/[A-Za-z0-9_]/.test(script[index - 1]!))) {
      let end = index;
      while (end < script.length && /[A-Za-z0-9_]/.test(script[end]!)) end += 1;
      const token = script.slice(index, end).toLowerCase();
      // A trigger body's BEGIN … END (or a CASE … END inside it) holds semicolons.
      if (token === "begin" && /^\s*create\b/i.test(script.slice(start, index))) depth += 1;
      else if (token === "case" && depth > 0) depth += 1;
      else if (token === "end" && depth > 0) depth -= 1;
      index = end;
      continue;
    }
    if (character === ";" && depth === 0) {
      const statement = script.slice(start, index).trim();
      if (statement) statements.push(statement);
      start = index + 1;
    }
    index += 1;
  }
  const last = script.slice(start).trim();
  if (last) statements.push(last);
  return statements;
}

/** SQLite named parameters (`:name`, `@name`, `$name`) as positional ones, for an engine that binds by position. */
function positional(sql: string, named: Record<string, unknown>): { sql: string; params: unknown[] } {
  const params: unknown[] = [];
  let output = "";
  let index = 0;
  while (index < sql.length) {
    const character = sql[index]!;
    if (character === "'" || character === '"') {
      const end = sql.indexOf(character, index + 1);
      const stop = end < 0 ? sql.length : end + 1;
      output += sql.slice(index, stop);
      index = stop;
      continue;
    }
    const match = /^[:@$]([A-Za-z_][A-Za-z0-9_]*)/.exec(sql.slice(index));
    if (match && !(character === ":" && sql[index + 1] === ":")) {
      const value = match[0] in named ? named[match[0]] : named[match[1]!];
      if (value === undefined && !(match[0] in named) && !(match[1]! in named)) throw new Error(`unbound named parameter ${match[0]}`);
      params.push(value);
      output += "?";
      index += match[0].length;
      continue;
    }
    output += character;
    index += 1;
  }
  return { sql: output, params };
}

// ---------------------------------------------------------------------------
// Comparing outcomes.

/** JSON text compared by value: PostgreSQL's jsonb prints its own spacing and key order. */
function canonicalJson(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalJson);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.keys(value).sort().map((key) => [key, canonicalJson((value as Record<string, unknown>)[key])]));
  }
  return value;
}

function normalValue(value: unknown): unknown {
  if (value === undefined) return null;
  if (typeof value === "string" && (value.startsWith("{") || value.startsWith("["))) {
    try {
      return `json:${JSON.stringify(canonicalJson(JSON.parse(value)))}`;
    } catch {
      return value;
    }
  }
  if (typeof value === "bigint") return Number.isSafeInteger(Number(value)) ? Number(value) : value.toString();
  if (typeof value === "boolean") return value ? 1 : 0;
  if (value instanceof Uint8Array) return `x'${Buffer.from(value).toString("hex")}'`;
  if (typeof value === "number" && !Number.isInteger(value)) return Number(value.toPrecision(12));
  return value;
}

function rowKey(row: readonly unknown[]): string {
  return JSON.stringify(row.map(normalValue));
}

const isTime = (value: unknown): value is number => typeof value === "number" && Number.isInteger(value) && value > 1e9 && value < 1e10;

/**
 * Whether two rows are one row read by two engines. Rows the migrations seed carry the time each engine's
 * image was built, before the test began. Turso reads its own wall clock, up to `lag` seconds after the primary.
 */
function sameRow(mine: readonly unknown[], theirs: readonly unknown[], openedAt: number, lag: number): boolean {
  return mine.length === theirs.length && mine.every((value, index) => {
    const other = theirs[index];
    if (isTime(value) && isTime(other)) {
      const apart = Math.abs(value - other);
      return apart === 0 || (lag > 0 && other > value && apart <= lag) || (apart <= 3_600 && value < openedAt && other < openedAt);
    }
    return rowKey([value]) === rowKey([other]);
  });
}

/** The same rows in any order: each of mine finds one of theirs. */
function sameRows(mine: readonly (readonly unknown[])[], theirs: readonly (readonly unknown[])[], same: (a: readonly unknown[], b: readonly unknown[]) => boolean): boolean {
  if (mine.length !== theirs.length) return false;
  const left = [...theirs];
  return mine.every((row, index) => {
    const at = same(row, left[Math.min(index, left.length - 1)]!) ? Math.min(index, left.length - 1) : left.findIndex((other) => same(row, other));
    if (at >= 0) left.splice(at, 1);
    return at >= 0;
  });
}

/** A trigger that writes one event for each of several rows gives them their ids in the order it reads the rows. */
const withoutEventIds = (value: unknown): unknown => typeof value === "string" ? value.replace(/\bevt_\d{13}[0-9a-f]{12}\b/g, "evt_") : value;

/** A value with the members of any list in it sorted: `group_concat` and `json_group_array` keep no order of their own. */
function unorderedLists(value: unknown): unknown {
  const sorted = (inner: unknown): unknown => typeof inner === "string" ? unorderedLists(inner) : Array.isArray(inner)
    ? inner.map(sorted).sort((a, b) => JSON.stringify(a) < JSON.stringify(b) ? -1 : 1)
    : inner && typeof inner === "object" ? Object.fromEntries(Object.entries(inner).map(([key, item]) => [key, sorted(item)])) : inner;
  if (typeof value !== "string") return value;
  if (value.startsWith("{") || value.startsWith("[")) {
    try { return JSON.stringify(sorted(canonicalJson(JSON.parse(value)))); } catch { return value; }
  }
  return value.includes(",") ? value.split(",").sort().join(",") : value;
}

/** Whether `ORDER BY` appears outside every parenthesis: the statement's own order. */
function ordersRows(sql: string): boolean {
  let depth = 0;
  let quote: string | null = null;
  for (let index = 0; index < sql.length; index += 1) {
    const character = sql[index]!;
    if (quote) {
      if (character === quote) quote = null;
      continue;
    }
    if (character === "'" || character === '"' || character === "`") quote = character;
    else if (character === "(") depth += 1;
    else if (character === ")") depth -= 1;
    else if (depth === 0 && (character === "o" || character === "O") && /^order\s+by\b/i.test(sql.slice(index)) && !/[A-Za-z0-9_]/.test(sql[index - 1] ?? " ")) return true;
  }
  return false;
}

function limitsRows(sql: string): boolean {
  return /\blimit\b/i.test(sql);
}

type Verdict = { same: true } | { same: false; review?: boolean; reason: string };

function compare(entry: Captured, shadow: Outcome, openedAt: number, lag: number): Verdict {
  const primary = entry.outcome;
  if (!primary.ok || !shadow.ok) {
    // PostgreSQL checks these foreign keys at COMMIT; the refused transaction never gets there.
    if (!primary.ok && primary.kind === "foreign_key" && shadow.ok && entry.inTransaction) return { same: true };
    if (primary.ok || shadow.ok) return { same: false, reason: primary.ok ? "the shadow engine refused a statement the primary ran" : "the shadow engine ran a statement the primary refused" };
    if (primary.kind !== shadow.kind) return { same: false, reason: `refusal kinds differ (${primary.kind} vs ${shadow.kind})` };
    if ((primary.marker ?? null) !== (shadow.marker ?? null)) return { same: false, reason: `guard markers differ (${primary.marker} vs ${shadow.marker})` };
    return { same: true };
  }
  if (entry.method === "run" || entry.method === "exec") {
    if (entry.method === "run" && primary.changes !== undefined && shadow.changes !== undefined && primary.changes !== shadow.changes) {
      return { same: false, reason: `changed-row counts differ (${primary.changes} vs ${shadow.changes})` };
    }
    return { same: true };
  }
  if (entry.method === "iterate") return { same: true };
  const mine = primary.rows ?? [];
  const theirs = entry.kept ? (shadow.rows ?? []).map((row) => entry.kept!.map((index) => row[index])) : shadow.rows ?? [];
  const ordered = ordersRows(entry.sql);
  if (entry.method === "get") {
    if (mine.length === 0) return theirs.length === 0 ? { same: true } : { same: false, reason: "the primary found no row; the shadow engine found one" };
    if (theirs.length === 0) return { same: false, reason: "the primary found a row; the shadow engine found none" };
    const same = (row: readonly unknown[]) => sameRow(mine[0]!, row, openedAt, lag);
    if (same(theirs[0]!)) return { same: true };
    // `get` reads the first row: without an order any row of the result is a first row.
    const found = theirs.some(same);
    if (found) return ordered ? { same: false, review: true, reason: "first rows differ in order (ties?)" } : { same: true };
    return { same: false, reason: "first rows differ" };
  }
  if (mine.length !== theirs.length && !(limitsRows(entry.sql) && !ordered)) {
    return { same: false, reason: `row counts differ (${mine.length} vs ${theirs.length})` };
  }
  const same = (one: readonly unknown[], other: readonly unknown[]) => sameRow(one, other, openedAt, lag);
  if (!sameRows(mine, theirs, same)) {
    if (limitsRows(entry.sql) && mine.length === theirs.length) return { same: false, review: true, reason: "LIMIT picked different rows (ties or no order?)" };
    if (sameRows(mine.map((row) => row.map(unorderedLists)), theirs.map((row) => row.map(unorderedLists)), same)) return { same: false, review: true, reason: "a list inside a value in another order" };
    if (sameRows(mine.map((row) => row.map(withoutEventIds)), theirs.map((row) => row.map(withoutEventIds)), same)) return { same: false, review: true, reason: "one trigger's events with their ids dealt in another order" };
    return { same: false, reason: "rows differ" };
  }
  if (!ordered) return { same: true };
  if (mine.every((row, index) => same(row, theirs[index]!))) return { same: true };
  return { same: false, review: true, reason: "same rows in another order (ties?)" };
}

function primaryRows(rows: readonly unknown[]): unknown[][] {
  return rows.map((row) => Array.isArray(row) ? row : Object.values(row as object));
}

// ---------------------------------------------------------------------------
// Engines.

/** PostgreSQL's "now" pinned to the primary's clock, statement by statement (scalius.shadow_now, ms). */
async function pinnedClockSql(): Promise<string> {
  const { POSTGRES_SQLITE_PROFILE_BOOTSTRAP_SQL } = await import("../postgres-sqlite-profile");
  const functions = [...POSTGRES_SQLITE_PROFILE_BOOTSTRAP_SQL.matchAll(/CREATE OR REPLACE FUNCTION[\s\S]*?\$function\$;/g)]
    .map((match) => match[0])
    .filter((text) => text.includes("statement_timestamp()"))
    .map((text) => text.replaceAll("statement_timestamp()", "scalius_compat.shadow_now()"));
  return [
    `CREATE OR REPLACE FUNCTION scalius_compat.shadow_now() RETURNS timestamptz LANGUAGE sql STABLE AS $function$
      SELECT coalesce(to_timestamp(nullif(current_setting('scalius.shadow_now', true), '')::double precision / 1000), statement_timestamp())
    $function$;`,
    `CREATE OR REPLACE FUNCTION scalius_compat.shadow_event_time() RETURNS text LANGUAGE sql STABLE AS $function$
      SELECT trunc((((extract(epoch FROM scalius_compat.shadow_now()) * 1000)::bigint + 210866760000000)::double precision / 86400000.0 - 2440587.5) * 86400000)::bigint::text
    $function$;`,
    `CREATE OR REPLACE FUNCTION scalius_compat.shadow_event_random() RETURNS text LANGUAGE plpgsql VOLATILE AS $function$
      DECLARE call int := coalesce(nullif(current_setting('scalius.shadow_call', true), ''), '0')::int;
      BEGIN
        PERFORM set_config('scalius.shadow_call', (call + 1)::text, false);
        RETURN substr(md5(current_setting('scalius.shadow_statement', true) || ':' || call), 1, 12);
      END
    $function$;`,
    // The ids triggers give events: the primary's time and `shadowRandom` in place of the engine's own.
    `DO $do$ DECLARE body text; BEGIN
      FOR body IN SELECT pg_get_functiondef(p.oid) FROM pg_proc p WHERE p.prosrc LIKE '%random()%' AND p.prosrc LIKE '%evt_%' LOOP
        body := replace(body, 'floor(extract(epoch FROM clock_timestamp()) * 1000)::bigint::text', 'scalius_compat.shadow_event_time()');
        EXECUTE replace(body, 'substr(md5(random()::text || clock_timestamp()::text), 1, 12)', 'scalius_compat.shadow_event_random()');
      END LOOP;
    END $do$;`,
    ...functions,
  ].join("\n");
}

/** The bytes SQLite's `randomblob` answers under a PostgreSQL shadow: `shadow_event_random` makes the same ones. */
function shadowRandom(statement: number, call: number, length: number): Uint8Array {
  const bytes = new Uint8Array(Math.max(1, length));
  for (let at = 0; at < bytes.length; at += 16) {
    const block = createHash("md5").update(`${statement}:${call}${at === 0 ? "" : `:${at}`}`).digest();
    bytes.set(block.subarray(0, bytes.length - at), at);
  }
  return bytes;
}

/**
 * What PostgreSQL answers where SQLite answers something else, refused instead of answered: a shadow then names
 * the statement on any rows, not only on those whose answers part. First on the search path, so an exact match
 * here is taken before PostgreSQL's own.
 *
 *  - A division of two whole `numeric`s. PostgreSQL's sum of integers is numeric, so its quotient keeps the
 *    fraction SQLite drops: cast the sum (`CAST(SUM(…) AS BIGINT)`).
 *  - `substr` from the end (`substr(x, -1)`): PostgreSQL counts the places before the text instead.
 */
const DIALECT_TRAPS_SQL = `
  CREATE SCHEMA scalius_shadow;
  CREATE FUNCTION scalius_shadow.divide(a numeric, b numeric) RETURNS numeric LANGUAGE plpgsql IMMUTABLE STRICT AS $function$
    BEGIN
      IF scale(a) = 0 AND scale(b) = 0 THEN RAISE EXCEPTION 'whole numerics divided (% / %): SQLite divides integers, cast the sum', a, b; END IF;
      RETURN a OPERATOR(pg_catalog./) b;
    END
  $function$;
  CREATE OPERATOR scalius_shadow./ (LEFTARG = numeric, RIGHTARG = numeric, FUNCTION = scalius_shadow.divide);
  CREATE FUNCTION scalius_shadow.substr(value text, first integer) RETURNS text LANGUAGE plpgsql IMMUTABLE STRICT AS $function$
    BEGIN
      IF first <= 0 THEN RAISE EXCEPTION 'substr from the end of a text'; END IF;
      RETURN pg_catalog.substr(value, first);
    END
  $function$;
  SET search_path = scalius_shadow, pg_catalog, public;
`;

const MUTATION_COMMANDS = new Set(["INSERT", "UPDATE", "DELETE", "MERGE"]);

async function postgresBackend(): Promise<Backend> {
  const { createNativePostgres } = await import("./postgres-native");
  const { compilePostgresStatement } = await import("../postgres-adapter");
  const { normalizePostgresParameters, normalizePostgresResultRows } = await import("../postgres-sqlite-profile");
  const store = await createNativePostgres({ label: "shadow", detached: true });
  const client = store.client;
  await client.query(await pinnedClockSql());
  await client.query(DIALECT_TRAPS_SQL);
  let pinned: string | undefined;
  let lastChanges = 0;
  return {
    async execute(entry) {
      const text = entry.sql.trim().replace(/;\s*$/, "");
      if (TRANSACTION_CONTROL.test(text)) {
        const sql = /^begin\b/i.test(text) ? "BEGIN" : /^(?:commit|end)\b/i.test(text) ? "COMMIT" : text;
        if (/^rollback\b/i.test(text)) pinned = undefined;
        try {
          await client.query(sql);
          return { ok: true };
        } catch (error) {
          return errorOutcome(postgresDatabaseError(error));
        }
      }
      const moment = `${entry.now}:${entry.number}`;
      if (pinned !== moment) {
        await client.query("SELECT set_config('scalius.shadow_now', $1, false), set_config('scalius.shadow_statement', $2, false), set_config('scalius.shadow_call', '0', false)", [String(entry.now), String(entry.number)]);
        pinned = moment;
      }
      if (/\bchanges\s*\(/i.test(text)) await client.query("SELECT set_config('scalius.changes', $1, false)", [String(lastChanges)]);
      let compiled: { sql: string };
      try {
        compiled = compilePostgresStatement(text, entry.params);
      } catch (error) {
        return { ok: false, kind: "compile", message: error instanceof Error ? error.message : String(error) };
      }
      // SQLite undoes a failed statement alone; PostgreSQL would abort the whole open transaction.
      if (entry.inTransaction) await client.query("SAVEPOINT scalius_shadow_statement");
      try {
        const result = await client.query({ text: compiled.sql, values: [...normalizePostgresParameters(entry.params)], rowMode: "array" });
        if (entry.inTransaction) await client.query("RELEASE scalius_shadow_statement");
        const mutation = MUTATION_COMMANDS.has(result.command);
        if (mutation) lastChanges = result.rowCount ?? 0;
        return {
          ok: true,
          rows: normalizePostgresResultRows(result.rows as unknown[][], result.fields),
          ...(mutation ? { changes: result.rowCount ?? 0 } : {}),
        };
      } catch (error) {
        if (entry.inTransaction) await client.query("ROLLBACK TO scalius_shadow_statement; RELEASE scalius_shadow_statement");
        return errorOutcome(postgresDatabaseError(error));
      }
    },
    close: () => store.close(),
  };
}

async function tursoBackend(): Promise<Backend> {
  const { freshTursoEngineStore, withStatement } = await import("./turso-engine");
  const engine = await freshTursoEngineStore();
  return {
    async execute(entry) {
      try {
        if (entry.method === "exec" && entry.params.length === 0) {
          await engine.exec(entry.sql);
          return { ok: true };
        }
        // The engine's own count includes rows it writes for itself while it reads (four a product for the
        // buyer-state upsert, changed or not): the rows a write returns are the ones it changed.
        const counted = entry.method === "run" && /^\s*(?:insert|update|delete|replace|with)\b/i.test(entry.sql) && !/\breturning\b/i.test(entry.sql);
        return await withStatement(engine, counted ? `${entry.sql.trim().replace(/;$/, "")} RETURNING 1` : entry.sql, async (prepared): Promise<Outcome> => {
          if (!prepared.reader) {
            const result = await prepared.run(...entry.params as never[]);
            return { ok: true, rows: [], changes: Number(result.changes) };
          }
          const rows = await prepared.raw(true).all(...entry.params as never[]) as unknown[][];
          return counted ? { ok: true, rows: [], changes: rows.length } : { ok: true, rows };
        });
      } catch (error) {
        // A refused statement already ended the transaction there; SQLite waits for the ROLLBACK.
        if (/^\s*rollback\b/i.test(entry.sql) && String(error).includes("no transaction is active")) return { ok: true };
        return errorOutcome(sqliteDatabaseError(error, "turso"));
      }
    },
    close: () => engine.close(),
  };
}

// ---------------------------------------------------------------------------
// One shadowed database.

class Shadow {
  private queue: Promise<void>;
  private readonly backend: Promise<Backend>;
  private stopped: string | undefined;
  private readonly differed = new Set<string>();
  private clock: (() => number) | undefined;

  /** When the test opened the database (seconds): what the migrations seeded is older. */
  readonly openedAt = Math.floor(wallClock() / 1000);
  /** The most seconds a replay has run behind its statement, where the shadow reads its own clock. */
  private lag = 0;
  /** The statement the primary runs now, its frozen time, and how many random ids it asked for. */
  statement = { number: 0, now: wallClock(), calls: 0 };

  constructor(readonly provider: ShadowProvider, readonly origin: string) {
    this.backend = provider === "postgres" ? postgresBackend() : tursoBackend();
    this.queue = this.backend.then(() => undefined, (error: unknown) => {
      this.stop(`the shadow engine did not start: ${error instanceof Error ? error.message : String(error)}`);
      registry().mismatches.push({ provider, origin, sql: "", params: [], primary: { ok: true }, shadow: { ok: false, kind: "unavailable", message: String(error) }, reason: "the shadow engine did not start" });
    });
    registry().shadows.add(this);
  }

  useClock(read: () => number): void {
    if (this.provider === "turso") {
      // @tursodatabase/database has no user functions (`function()` throws "not implemented").
      this.stop("a test clock (connection SQL functions; the Turso engine registers none)");
      return;
    }
    this.clock = read;
  }

  /**
   * `SCALIUS_TEST_SHADOW_WATCH=<select>` reads that select on both engines after every write, so the report
   * names the write that parted them, not the read that noticed.
   */
  watch(sqlite: DatabaseSync, write: string, inTransaction: boolean): void {
    const watched = process.env.SCALIUS_TEST_SHADOW_WATCH;
    if (!watched || !this.active) return;
    const sql = `/* after ${write.replace(/[^\w ,.="()]+/g, " ").slice(0, 300)} */ ${watched}`;
    this.record({ source: "application", sql, params: [], method: "all", outcome: { ok: true, rows: primaryRows(sqlite.prepare(watched).all()) }, ...this.begin(), inTransaction });
  }

  /** The next statement: PostgreSQL reads the time it starts at, and so does every clock call in it on the primary. */
  begin(): { now: number; number: number; wallClock: boolean } {
    this.statement = { number: this.statement.number + 1, now: this.clock ? this.clock() : wallClock(), calls: 0 };
    return { now: this.statement.now, number: this.statement.number, wallClock: this.provider === "turso" };
  }

  get active(): boolean {
    return this.stopped === undefined;
  }

  stop(reason: string, sql?: string): void {
    if (this.stopped !== undefined) return;
    this.stopped = reason;
    registry().notes.push({ provider: this.provider, origin: this.origin, kind: "stopped", reason, ...(sql ? { sql: sql.slice(0, 300) } : {}) });
  }

  record(entry: Captured): void {
    if (!this.active) return;
    const statements = entry.method === "exec" ? splitSqlScript(entry.sql) : [entry.sql];
    for (const [index, sql] of statements.entries()) {
      const decision = step(sql, this.provider);
      if (!decision.replay) {
        if (decision.stop) {
          this.stop(decision.stop, sql);
          return;
        }
        continue;
      }
      // A failed script failed at a statement we cannot name: compare its last one.
      const outcome: Outcome = entry.outcome.ok || index === statements.length - 1 ? entry.outcome : { ok: true };
      const one: Captured = { ...entry, sql, outcome };
      this.queue = this.queue.then(() => this.replay(one));
    }
  }

  private async replay(entry: Captured): Promise<void> {
    if (!this.active) return;
    const backend = await this.backend;
    let shadow: Outcome;
    try {
      shadow = await backend.execute(entry);
    } catch (error) {
      shadow = { ok: false, kind: "harness", message: error instanceof Error ? error.message : String(error) };
    }
    if (entry.wallClock) this.lag = Math.max(this.lag, Math.ceil((wallClock() - entry.now) / 1000) + 1);
    registry().replayed += 1;
    if (entry.source === "fixture" && entry.outcome.ok && !shadow.ok) {
      // Test-written SQL in SQLite's own dialect (printf, INSERT OR REPLACE …): not the application's.
      this.stop(`fixture SQL the shadow engine cannot run (${shadow.kind}: ${shadow.message.slice(0, 160)})`, entry.sql);
      return;
    }
    const verdict = compare(entry, shadow, this.openedAt, this.lag);
    if (verdict.same) return;
    if (verdict.review) {
      registry().notes.push({ provider: this.provider, origin: this.origin, kind: "review", reason: verdict.reason, sql: entry.sql.slice(0, 300) });
      return;
    }
    const statement = `${verdict.reason}\n${entry.sql}`;
    if (this.differed.has(statement)) return;
    this.differed.add(statement);
    registry().mismatches.push({ provider: this.provider, origin: this.origin, sql: entry.sql, params: entry.params, primary: entry.outcome, shadow, reason: verdict.reason });
    if (this.differed.size >= MISMATCHES_PER_DATABASE) this.stop(`after ${MISMATCHES_PER_DATABASE} statements that differ`);
  }

  async settle(): Promise<void> {
    // A replay may queue more (none today); loop until the chain is still.
    for (;;) {
      const current = this.queue;
      await current;
      if (current === this.queue) return;
    }
  }

  closing: Promise<void> | undefined;

  close(): Promise<void> {
    return this.closing ??= (async () => {
      await this.settle();
      this.stopped ??= "closed";
      try {
        await (await this.backend).close();
      } catch {
        // A shadow that never started has nothing to close.
      } finally {
        registry().shadows.delete(this);
      }
    })();
  }
}

const shadows = new WeakMap<object, Shadow>();

let wallClockStatement: StatementSync | undefined;

/** SQLite's own "now" (ms), unaffected by fake timers. */
function wallClock(): number {
  wallClockStatement ??= new DatabaseSync(":memory:").prepare("SELECT CAST(round((julianday('now') - 2440587.5) * 86400000) AS INTEGER) AS now");
  return Number((wallClockStatement.get() as { now: number }).now);
}

let applicationDepth = 0;

/** Runs `work` (the D1 binding's or Turso harness's statements) as the application's, not a fixture's. */
export function applicationStatements<T>(work: () => T): T {
  applicationDepth += 1;
  try {
    return work();
  } finally {
    applicationDepth -= 1;
  }
}

/** For rows read as objects: the column each value comes from, when two columns share a name (the last one wins). */
function keptColumns(statement: StatementSync, first: unknown): number[] | undefined {
  if (Array.isArray(first)) return undefined;
  const names = statement.columns().map((column) => column.name);
  const unique = [...new Set(names)];
  return unique.length === names.length ? undefined : unique.map((name) => names.lastIndexOf(name));
}

function wrapStatement(statement: StatementSync, sql: string, database: DatabaseSync, shadow: Shadow): StatementSync {
  const capture = (method: Exclude<Method, "exec">, run: (...args: unknown[]) => unknown) => (...args: unknown[]) => {
    const moment = shadow.begin();
    const inTransaction = database.isTransaction;
    const first = args[0];
    let text = sql;
    let params: readonly unknown[] = args;
    if (first !== null && typeof first === "object" && !ArrayBuffer.isView(first)) {
      try {
        ({ sql: text, params } = positional(sql, first as Record<string, unknown>));
        params = [...params, ...args.slice(1)];
      } catch (error) {
        shadow.stop(`named parameters: ${error instanceof Error ? error.message : String(error)}`, sql);
      }
    }
    params = params.map((value) => typeof value === "boolean" ? Number(value) : value);
    let result: unknown;
    try {
      result = run(...args);
    } catch (error) {
      shadow.record({ source: applicationDepth > 0 ? "application" : "fixture", sql: text, params, method, outcome: errorOutcome(sqliteDatabaseError(error, "d1")), ...moment, inTransaction });
      throw error;
    }
    const outcome: Outcome = method === "run"
      ? { ok: true, changes: Number((result as { changes: number | bigint }).changes) }
      : method === "all"
        ? { ok: true, rows: primaryRows(result as unknown[]) }
        : method === "get"
          ? { ok: true, rows: result === undefined ? [] : primaryRows([result]) }
          : { ok: true };
    const kept = outcome.ok && outcome.rows?.length ? keptColumns(statement, method === "get" ? result : (result as unknown[])[0]) : undefined;
    shadow.record({ source: applicationDepth > 0 ? "application" : "fixture", sql: text, params, method, outcome, ...(kept ? { kept } : {}), ...moment, inTransaction });
    if (!/^\s*(?:select|with)\b/i.test(text)) shadow.watch(database, text, inTransaction);
    return result;
  };
  return new Proxy(statement, {
    get(target, key) {
      const value = Reflect.get(target, key, target) as unknown;
      if (typeof value !== "function") return value;
      const bound = (value as (...args: unknown[]) => unknown).bind(target);
      return key === "run" || key === "all" || key === "get" || key === "iterate" ? capture(key, bound) : bound;
    },
  });
}

/**
 * The database with every statement shadowed on `provider` (see the module
 * comment). `origin` names it in a mismatch report.
 */
function shadowSqlite(sqlite: DatabaseSync, provider: ShadowProvider, origin: string): DatabaseSync {
  const shadow = new Shadow(provider, origin);
  // PostgreSQL can be told the time and the random ids, so both engines write the same rows. Turso registers no functions.
  const releaseTime = provider === "postgres" ? readSqliteTimeFrom(sqlite, () => shadow.statement.now) : () => undefined;
  if (provider === "postgres") sqlite.function("randomblob", (length) => shadowRandom(shadow.statement.number, shadow.statement.calls++, Number(length)));
  // A test that listens in puts its own `prepare` or `exec` on the connection, around the one it found here.
  const found = { exec: sqlite.exec, prepare: sqlite.prepare };
  const engine = { exec: sqlite.exec.bind(sqlite), prepare: sqlite.prepare.bind(sqlite) };
  const proxy = new Proxy(sqlite, {
    get(target, key) {
      if ((key === "exec" || key === "prepare") && target[key] !== found[key]) return target[key];
      if (key === "exec") {
        return (sql: string) => {
          const moment = shadow.begin();
          const inTransaction = target.isTransaction;
          try {
            engine.exec(sql);
          } catch (error) {
            shadow.record({ source: applicationDepth > 0 ? "application" : "fixture", sql, params: [], method: "exec", outcome: errorOutcome(sqliteDatabaseError(error, "d1")), ...moment, inTransaction });
            throw error;
          }
          shadow.record({ source: applicationDepth > 0 ? "application" : "fixture", sql, params: [], method: "exec", outcome: { ok: true }, ...moment, inTransaction });
          if (!TRANSACTION_CONTROL.test(sql.trim())) shadow.watch(target, sql, inTransaction);
        };
      }
      if (key === "prepare") {
        return (sql: string, ...rest: unknown[]) =>
          wrapStatement((engine.prepare as (...args: unknown[]) => StatementSync)(sql, ...rest), sql, target, shadow);
      }
      // A test's own random ids would leave PostgreSQL behind; the shadow's are as repeatable.
      if (key === "function" && provider === "postgres") {
        return (name: string, ...rest: unknown[]) => {
          if (name !== "randomblob") Reflect.apply(target.function, target, [name, ...rest]);
        };
      }
      if (key === "close") {
        // A test clock replaces `close` on the connection (and calls the one it found, this one).
        if (Object.hasOwn(target, "close")) return Reflect.get(target, "close", target) as () => void;
        return () => {
          try {
            DatabaseSync.prototype.close.call(target);
          } finally {
            releaseTime();
            void shadow.close();
          }
        };
      }
      const value = Reflect.get(target, key, target) as unknown;
      return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
    },
    set: (target, key, value) => Reflect.set(target, key, value, target),
  });
  shadows.set(proxy, shadow);
  return proxy;
}

/** The test file a database was made in, for the report. */
function testOrigin(): string {
  const worker = Reflect.get(globalThis, "__vitest_worker__") as { filepath?: string } | undefined;
  return worker?.filepath?.replace(`${process.cwd()}/`, "") ?? "unknown";
}

/** `sqlite` shadowed when the environment asks for it (see `shadowSqlite`). */
export function shadowFromEnvironment(sqlite: DatabaseSync): DatabaseSync {
  const provider = shadowProvider();
  return provider ? shadowSqlite(sqlite, provider, testOrigin()) : sqlite;
}

/** A shadowed database's test clock: PostgreSQL's "now" follows it. */
export function shadowClock(sqlite: DatabaseSync, read: () => number): void {
  shadows.get(sqlite)?.useClock(read);
}

/** Every open shadow's replay finished; what they found since the last call, which it clears. */
export async function settleShadows(): Promise<{ mismatches: ShadowMismatch[]; notes: ShadowNote[]; replayed: number }> {
  const state = registry();
  await Promise.all([...state.shadows].map((shadow) => shadow.settle()));
  const found = { mismatches: state.mismatches, notes: state.notes, replayed: state.replayed };
  state.mismatches = [];
  state.notes = [];
  state.replayed = 0;
  return found;
}

/** Closes every shadow still open (an `afterAll`). */
export async function closeShadows(): Promise<void> {
  await Promise.all([...registry().shadows].map((shadow) => shadow.close()));
}

function describe(outcome: Outcome): string {
  if (!outcome.ok) return `refused: ${outcome.kind}${outcome.marker ? ` ${outcome.marker}` : ""} (${outcome.message})`;
  const parts: string[] = [];
  if (outcome.changes !== undefined) parts.push(`changes ${outcome.changes}`);
  if (outcome.rows) parts.push(`${outcome.rows.length} rows ${JSON.stringify(outcome.rows.slice(0, 5).map((row) => row.map(normalValue)))}${outcome.rows.length > 5 ? " …" : ""}`);
  return parts.join(", ") || "ok";
}

/** A mismatch as the test failure reads it. */
export function formatShadowMismatch(mismatch: ShadowMismatch): string {
  return [
    `${mismatch.provider} shadow differs from SQLite (${mismatch.reason}) in ${mismatch.origin}`,
    `  statement: ${mismatch.sql.replace(/\s+/g, " ").trim().slice(0, 2000)}`,
    `  params:    ${JSON.stringify(mismatch.params.map(normalValue)).slice(0, 1000)}`,
    `  sqlite:    ${describe(mismatch.primary).slice(0, 2000)}`,
    `  ${mismatch.provider.padEnd(9)}: ${describe(mismatch.shadow).slice(0, 2000)}`,
  ].join("\n");
}
