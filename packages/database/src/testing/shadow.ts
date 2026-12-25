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
 * fail a test, mismatches do. After its first mismatch a shadow stops too:
 * everything after it would differ for the same reason.
 *
 * Never import this from Worker code.
 */
import { DatabaseSync, type StatementSync } from "node:sqlite";

import { postgresDatabaseError, sqliteDatabaseError, type DatabaseError } from "../errors";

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
  /** No test clock: the engines read the wall clock. */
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
const MIGRATION_LEDGER = /\bscalius_schema_migrations\b/i;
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
  // Which migrations ran: a shadow's schema comes as one finished image, so it recorded none.
  if (MIGRATION_LEDGER.test(text)) return { replay: false, skip: "migration ledger" };
  // FTS5 is a D1 capability (provider.ts): neither the Turso engine nor PostgreSQL has it.
  if (FTS.test(text)) return { replay: false, skip: "fts5" };
  // The application writes cache_dep its own way on PostgreSQL (a change log: cache-dep-writes.ts),
  // so the SQLite-shaped statement and the rows it reads have no PostgreSQL counterpart.
  if (provider === "postgres" && /\bcache_(?:dep|clock)\b/i.test(text)) return { replay: false, skip: "cache-dep layout" };
  // A SQLite access path (rowid lookups, FTS5 candidates) the application takes only off PostgreSQL.
  if (provider === "postgres" && /\browid\b/i.test(text)) return { replay: false, skip: "rowid access path" };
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

function multiset(rows: readonly (readonly unknown[])[]): string[] {
  return rows.map(rowKey).sort();
}

function compare(entry: Captured, shadow: Outcome, behindSeconds: number): Verdict {
  const primary = entry.outcome;
  if (!primary.ok || !shadow.ok) {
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
  const theirs = shadow.rows ?? [];
  const ordered = ordersRows(entry.sql);
  if (entry.method === "get") {
    if (mine.length === 0) return theirs.length === 0 ? { same: true } : { same: false, reason: "the primary found no row; the shadow engine found one" };
    if (theirs.length === 0) return { same: false, reason: "the primary found a row; the shadow engine found none" };
    if (rowKey(mine[0]!) === rowKey(theirs[0]!)) return { same: true };
    // `get` reads the first row: without an order any row of the result is a first row.
    const found = theirs.some((row) => rowKey(row) === rowKey(mine[0]!));
    if (found) return ordered ? { same: false, review: true, reason: "first rows differ in order (ties?)" } : { same: true };
    return { same: false, reason: "first rows differ" };
  }
  if (mine.length !== theirs.length && !(limitsRows(entry.sql) && !ordered)) {
    return { same: false, reason: `row counts differ (${mine.length} vs ${theirs.length})` };
  }
  const a = multiset(mine);
  const b = multiset(theirs);
  const sameSet = a.length === b.length && a.every((key, index) => key === b[index]);
  if (!sameSet && entry.wallClock && mine.length === theirs.length && mine.every((row, index) => sameRowWithin(1 + behindSeconds, row, theirs[index]!))) return { same: true };
  if (!sameSet) {
    if (limitsRows(entry.sql) && mine.length === theirs.length) return { same: false, review: true, reason: "LIMIT picked different rows (ties or no order?)" };
    return { same: false, reason: "rows differ" };
  }
  if (!ordered) return { same: true };
  if (mine.every((row, index) => rowKey(row) === rowKey(theirs[index]!))) return { same: true };
  return { same: false, review: true, reason: "same rows in another order (ties?)" };
}

/**
 * Without a test clock each engine reads the wall clock itself: a statement that ran across a second
 * boundary on one of them, or was replayed later, reads a later time. Integers in the epoch-seconds
 * range at most `seconds` apart match.
 */
function sameRowWithin(seconds: number, mine: readonly unknown[], theirs: readonly unknown[]): boolean {
  return mine.length === theirs.length && mine.every((value, index) => {
    const other = theirs[index];
    if (typeof value === "number" && typeof other === "number" && Number.isInteger(value) && value > 1e9 && value < 1e10) return Math.abs(value - other) <= seconds;
    return rowKey([value]) === rowKey([other]);
  });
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
    ...functions,
  ].join("\n");
}

const MUTATION_COMMANDS = new Set(["INSERT", "UPDATE", "DELETE", "MERGE"]);

async function postgresBackend(): Promise<Backend> {
  const { createNativePostgres } = await import("./postgres-native");
  const { compilePostgresStatement } = await import("../postgres-adapter");
  const { normalizePostgresParameters, normalizePostgresResultRows } = await import("../postgres-sqlite-profile");
  const store = await createNativePostgres({ label: "shadow", detached: true });
  const client = store.client;
  await client.query(await pinnedClockSql());
  let pinned: number | undefined;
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
      if (pinned !== entry.now) {
        await client.query("SELECT set_config('scalius.shadow_now', $1, false)", [String(entry.now)]);
        pinned = entry.now;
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
        return await withStatement(engine, entry.sql, async (prepared): Promise<Outcome> => {
          if (!prepared.reader) {
            const result = await prepared.run(...entry.params as never[]);
            return { ok: true, rows: [], changes: Number(result.changes) };
          }
          return { ok: true, rows: await prepared.raw(true).all(...entry.params as never[]) as unknown[][] };
        });
      } catch (error) {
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
  private clock: (() => number) | undefined;
  /** The longest a statement waited for its replay, in seconds: the Turso engine starts beside the test and reads its own clock. */
  private behindSeconds = 0;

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

  now(): number {
    // Without a test clock SQLite reads the wall clock (a faked Date does not reach it): pin
    // PostgreSQL to the same second.
    return this.clock ? this.clock() : wallClock();
  }

  get wallClock(): boolean {
    return this.clock === undefined;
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
    if (this.provider === "turso") this.behindSeconds = Math.max(this.behindSeconds, (wallClock() - entry.now) / 1_000);
    let shadow: Outcome;
    try {
      shadow = await backend.execute(entry);
    } catch (error) {
      shadow = { ok: false, kind: "harness", message: error instanceof Error ? error.message : String(error) };
    }
    registry().replayed += 1;
    if (entry.source === "fixture" && entry.outcome.ok && !shadow.ok) {
      // Test-written SQL in SQLite's own dialect (printf, INSERT OR REPLACE …): not the application's.
      this.stop(`fixture SQL the shadow engine cannot run (${shadow.kind}: ${shadow.message.slice(0, 160)})`, entry.sql);
      return;
    }
    const verdict = compare(entry, shadow, this.behindSeconds);
    if (verdict.same) return;
    if (verdict.review) {
      registry().notes.push({ provider: this.provider, origin: this.origin, kind: "review", reason: verdict.reason, sql: entry.sql.slice(0, 300) });
      return;
    }
    registry().mismatches.push({ provider: this.provider, origin: this.origin, sql: entry.sql, params: entry.params, primary: entry.outcome, shadow, reason: verdict.reason });
    this.stop("after its first mismatch");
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

/** SQLite's own "now" in whole seconds (as ms), unaffected by fake timers. */
function wallClock(): number {
  wallClockStatement ??= new DatabaseSync(":memory:").prepare("SELECT unixepoch() * 1000 AS now");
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

function wrapStatement(statement: StatementSync, sql: string, database: DatabaseSync, shadow: Shadow): StatementSync {
  const capture = (method: Exclude<Method, "exec">, run: (...args: unknown[]) => unknown) => (...args: unknown[]) => {
    const now = shadow.now();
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
      shadow.record({ source: applicationDepth > 0 ? "application" : "fixture", sql: text, params, method, outcome: errorOutcome(sqliteDatabaseError(error, "d1")), now, wallClock: shadow.wallClock, inTransaction });
      throw error;
    }
    const outcome: Outcome = method === "run"
      ? { ok: true, changes: Number((result as { changes: number | bigint }).changes) }
      : method === "all"
        ? { ok: true, rows: primaryRows(result as unknown[]) }
        : method === "get"
          ? { ok: true, rows: result === undefined ? [] : primaryRows([result]) }
          : { ok: true };
    shadow.record({ source: applicationDepth > 0 ? "application" : "fixture", sql: text, params, method, outcome, now, wallClock: shadow.wallClock, inTransaction });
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
  const proxy = new Proxy(sqlite, {
    get(target, key) {
      if (key === "exec") {
        return (sql: string) => {
          const now = shadow.now();
          const inTransaction = target.isTransaction;
          try {
            target.exec(sql);
          } catch (error) {
            shadow.record({ source: applicationDepth > 0 ? "application" : "fixture", sql, params: [], method: "exec", outcome: errorOutcome(sqliteDatabaseError(error, "d1")), now, wallClock: shadow.wallClock, inTransaction });
            throw error;
          }
          shadow.record({ source: applicationDepth > 0 ? "application" : "fixture", sql, params: [], method: "exec", outcome: { ok: true }, now, wallClock: shadow.wallClock, inTransaction });
        };
      }
      if (key === "prepare") {
        return (sql: string, ...rest: unknown[]) =>
          wrapStatement((target.prepare as (...args: unknown[]) => StatementSync)(sql, ...rest), sql, target, shadow);
      }
      if (key === "close") {
        // A test clock replaces `close` on the connection (and calls the one it found, this one).
        if (Object.hasOwn(target, "close")) return Reflect.get(target, "close", target) as () => void;
        return () => {
          try {
            DatabaseSync.prototype.close.call(target);
          } finally {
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
