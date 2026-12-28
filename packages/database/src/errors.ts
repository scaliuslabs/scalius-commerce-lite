/**
 * The one shape a database failure takes above the adapters.
 *
 * Each adapter (D1, Turso, PostgreSQL, and the node:sqlite test D1) maps its
 * engine's errors to a DatabaseError at its boundary, from that engine's codes
 * and messages; nothing above an adapter reads an engine's error text. Code
 * asks what kind of refusal it got (`isDatabaseError`), which guard refused
 * (`isBatchGuardError`), or which constraint (`constraints`).
 */

export type DatabaseErrorKind =
  /** A deliberate abort naming a marker: a batch guard (`buildBatchGuard`) or a trigger raising an UPPER_CASE marker. */
  | "guard"
  /** A unique index or primary key refused a duplicate. */
  | "unique"
  /** A foreign key refused a missing or still-referenced row. */
  | "foreign_key"
  /** A CHECK or NOT NULL constraint, or a trigger raising a prose message, refused the row. */
  | "check"
  /** The write lost a race (serialization failure, deadlock, busy or locked writer, a row held too long) and saved nothing: it may run again. */
  | "write_conflict"
  /** The database could not be reached, was restarted or is overloaded: worth trying again. Whether the statement ran is `ranNothing`. */
  | "unavailable"
  | "unknown";

export type DatabaseErrorProvider = "d1" | "turso" | "postgres";

/** A guard marker: what `buildBatchGuard` and marker-raising triggers name. */
const MARKER = /^[A-Z_][A-Z0-9_]*$/;

export class DatabaseError extends Error {
  readonly kind: DatabaseErrorKind;
  readonly provider: DatabaseErrorProvider;
  /** The guard's marker (kind `guard`). */
  readonly marker?: string;
  /**
   * What refused the row: PostgreSQL's constraint or index name; on SQLite
   * engines the columns of a unique or NOT NULL failure (`table.column[, table.column]`),
   * an expression index's name, a CHECK's name or expression, or a trigger's message.
   */
  readonly constraint?: string;
  /** The engine's own code (a SQLSTATE, a SQLite code), for diagnostics. */
  readonly code?: string;
  /** Kind `unavailable`: true when the statement never started. Otherwise a write may have been saved although no answer came. */
  readonly ranNothing?: true;

  constructor(init: {
    kind: DatabaseErrorKind;
    provider: DatabaseErrorProvider;
    message: string;
    marker?: string;
    constraint?: string;
    code?: string;
    ranNothing?: true;
    cause?: unknown;
  }) {
    super(init.message, { cause: init.cause });
    this.name = "DatabaseError";
    this.kind = init.kind;
    this.provider = init.provider;
    if (init.marker !== undefined) this.marker = init.marker;
    if (init.constraint !== undefined) this.constraint = init.constraint;
    if (init.code !== undefined) this.code = init.code;
    if (init.ranNothing) this.ranNothing = true;
  }
}

/**
 * The DatabaseError an adapter raised, found through the wrappers above it
 * (Drizzle's `DrizzleQueryError` around a single statement, a caller's
 * `new Error(..., { cause })`), or null.
 */
export function databaseError(error: unknown): DatabaseError | null {
  let current = error;
  for (let depth = 0; depth < 8 && current && typeof current === "object"; depth += 1) {
    if (current instanceof DatabaseError) return current;
    current = (current as { cause?: unknown }).cause;
  }
  return null;
}

/**
 * Whether `error` is a database refusal of one of `kinds`; with
 * `constraints`, one whose constraint is exactly one of them (list both
 * spellings: PostgreSQL's name and the SQLite engines' `table.column`).
 */
export function isDatabaseError(
  error: unknown,
  kinds: DatabaseErrorKind | readonly DatabaseErrorKind[],
  constraints?: readonly string[],
): boolean {
  const found = databaseError(error);
  if (!found) return false;
  if (typeof kinds === "string" ? found.kind !== kinds : !kinds.includes(found.kind)) return false;
  return constraints === undefined || (found.constraint !== undefined && constraints.includes(found.constraint));
}

/** Any refusal by an integrity rule: unique, foreign key, CHECK/NOT NULL or a trigger. */
export const CONSTRAINT_KINDS: readonly DatabaseErrorKind[] = ["unique", "foreign_key", "check"];

/** Whether the statement or batch that failed with `error` surely left nothing behind: refused, or never started. */
export function savedNothing(error: unknown): boolean {
  return isDatabaseError(error, ["guard", "write_conflict", ...CONSTRAINT_KINDS]) || databaseError(error)?.ranNothing === true;
}

/**
 * Whether `error` is the guard named `marker` refusing (a batch guard or a
 * marker-raising trigger). Markers are matched whole and case-blind as the
 * guard was named (`brand_revision_conflict` is `BRAND_REVISION_CONFLICT`),
 * so one batch's guards stay apart.
 */
export function isBatchGuardError(error: unknown, marker: string): boolean {
  const found = databaseError(error);
  return found?.kind === "guard" && found.marker === marker.toUpperCase();
}

/** The constraint of a refused text value with a NUL character: PostgreSQL stores none, so no provider does. */
export const NUL_CHARACTER = "nul_character";

// ---------------------------------------------------------------------------
// Engine mapping: used only by the adapters.
// ---------------------------------------------------------------------------

/** Refuses what PostgreSQL would (SQLSTATE 22021) on the engines that store it: a text value with a NUL character. */
export function refuseNulValues(values: readonly unknown[], provider: DatabaseErrorProvider): void {
  for (const value of values) {
    if (typeof value === "string" && value.includes("\0")) {
      throw new DatabaseError({ kind: "check", provider, message: "A text value has a NUL character", constraint: NUL_CHARACTER });
    }
  }
}

function own(error: unknown, key: string): unknown {
  return error && typeof error === "object" ? (error as Record<string, unknown>)[key] : undefined;
}

function ownString(error: unknown, key: string): string | undefined {
  const value = own(error, key);
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function messageOf(error: unknown): string {
  if (error instanceof Error) return error.message;
  return ownString(error, "message") ?? String(error);
}

/**
 * One SQLite message as the engine wrote it, without its transport's
 * wrapping: D1's `D1_ERROR: ...: SQLITE_CONSTRAINT (extended: ...)`, the Turso engine's
 * `step failed: ...` (before 0.8: `step failed: Runtime error: ... (19)`), the Turso server's
 * `SQLite error: ...`, the Turso client's `batch statement 2 failed: ...`.
 */
function sqliteCore(message: string): { text: string; suffixCode?: string; runtime: boolean } {
  let text = message.trim();
  let runtime = false;
  let suffixCode: string | undefined;
  text = text.replace(/^batch statement \d+ failed:\s*/i, "");
  text = text.replace(/^D1_[A-Z_]*ERROR:\s*/, "");
  // workerd's D1: `...: SQLITE_CONSTRAINT (extended: SQLITE_CONSTRAINT_TRIGGER)`.
  const suffix = /:\s*(SQLITE_[A-Z_]+)(?:\s*\(extended:\s*(SQLITE_[A-Z_]+)\))?$/.exec(text);
  if (suffix) {
    suffixCode = suffix[2] ?? suffix[1];
    text = text.slice(0, suffix.index);
  }
  // A libSQL-style `SQLITE_CONSTRAINT_TRIGGER: message`.
  const prefix = /^(SQLITE_[A-Z_]+):\s*/.exec(text);
  if (prefix) {
    suffixCode ??= prefix[1];
    text = text.slice(prefix[0].length);
  }
  // The Turso engine (0.8) reports a statement's own failure, a trigger's RAISE
  // among them, as `step failed: message`; one it could not plan says `Parse error:`.
  const stepFailed = /^step failed:\s*/i.test(text);
  text = text.replace(/^(?:step|prepare) failed:\s*/i, "");
  text = text.replace(/^SQLite error:\s*/i, "");
  if (/^Runtime error:\s*/i.test(text)) {
    runtime = true;
    text = text.replace(/^Runtime error:\s*/i, "");
  } else if (stepFailed && !/^Parse error:/i.test(text)) {
    runtime = true;
  }
  text = text.replace(/^Parse error:\s*/i, "");
  text = text.replace(/\s*\(\d+\)$/, "");
  return { text: text.trim(), suffixCode, runtime };
}

/** SQLITE_CONSTRAINT_TRIGGER: a trigger's RAISE(ABORT, ...) (node:sqlite's `errcode`). */
const SQLITE_CONSTRAINT_TRIGGER = 1811;
const SQLITE_BUSY = 5;
const SQLITE_LOCKED = 6;

/**
 * What a database that cannot be reached says, in Cloudflare's words for D1
 * (developers.cloudflare.com/d1/observability/debug-d1, read 2026-12-25) and
 * the runtime's for a lost connection. The first never started the statement.
 */
const NEVER_STARTED = /D1 DB is overloaded|Requests queued for too long|Too many requests queued|code: 7429|^Internal error while starting up D1 DB storage|^Cannot resolve D1 DB due to transient issue/i;
const LOST_ON_THE_WAY = /^(?:Network connection lost|Replica disconnected from primary|D1 DB reset because its code was updated|Internal error in D1 DB storage caused object to be reset|D1 DB storage operation exceeded timeout which caused object to be reset|internal error;\s*reference\s*=)/i;

function classifySqliteOne(error: unknown, provider: DatabaseErrorProvider): Omit<ConstructorParameters<typeof DatabaseError>[0], "provider" | "cause"> | null {
  const rawMessage = messageOf(error);
  const { text, suffixCode, runtime } = sqliteCore(rawMessage);
  const code = ownString(error, "code");
  const rawCode = ownString(error, "rawCode") ?? ownString(error, "extendedCode");
  const errcode = own(error, "errcode");
  const engineCode = [code, rawCode, suffixCode].find((value) => value?.startsWith("SQLITE_"));
  const base = { message: rawMessage, code: engineCode ?? (typeof errcode === "number" ? String(errcode) : code) };

  if (
    (typeof errcode === "number" && ((errcode & 0xff) === SQLITE_BUSY || (errcode & 0xff) === SQLITE_LOCKED))
    || (engineCode !== undefined && /^SQLITE_(?:BUSY|LOCKED)/.test(engineCode))
    || /^(?:database (?:table )?is (?:locked|busy)|write-write conflict|write conflict|transaction conflict)\b/i.test(text)
  ) {
    return { ...base, kind: "write_conflict" };
  }
  if (NEVER_STARTED.test(text) || /^HTTP error! status: 429\b/.test(text)) return { ...base, kind: "unavailable", ranNothing: true };
  if (LOST_ON_THE_WAY.test(text) || own(error, "name") === "TimeoutError" || /^HTTP error! status: 5\d\d\b/.test(text)) {
    return { ...base, kind: "unavailable" };
  }

  const guardPath = /^bad json path:\s*'?([^']*)'?$/i.exec(text);
  if (guardPath) {
    return MARKER.test(guardPath[1]!) ? { ...base, kind: "guard", marker: guardPath[1]! } : null;
  }
  const unique = /^UNIQUE constraint failed:\s*(.+)$/.exec(text);
  if (unique) {
    const index = /^index '([^']+)'$/.exec(unique[1]!);
    return { ...base, kind: "unique", constraint: index ? index[1]! : unique[1]! };
  }
  if (/^PRIMARY KEY must be unique/i.test(text)) return { ...base, kind: "unique" };
  if (/^FOREIGN KEY constraint failed/.test(text)) return { ...base, kind: "foreign_key" };
  const check = /^(?:CHECK|NOT NULL) constraint failed:\s*(.+)$/.exec(text);
  if (check) return { ...base, kind: "check", constraint: check[1]! };

  // A trigger's RAISE(ABORT, message): node:sqlite says so by its code, D1 by
  // its SQLITE_CONSTRAINT suffix, the Turso engine by a bare step failure.
  const raised = errcode === SQLITE_CONSTRAINT_TRIGGER
    || code === "SQLITE_CONSTRAINT_TRIGGER"
    || rawCode === "SQLITE_CONSTRAINT_TRIGGER"
    || suffixCode?.startsWith("SQLITE_CONSTRAINT")
    || runtime;
  // An engine code or transport name alone (`SQLITE_BUSY`, `D1_ERROR`) is no marker.
  if (MARKER.test(text) && !/^(?:SQLITE|D1)_/.test(text)) return { ...base, kind: "guard", marker: text };
  if (raised && text.length > 0) return { ...base, kind: "check", constraint: text };
  return null;
}

/** An error from a SQLite engine (D1, Turso, node:sqlite) as a DatabaseError; one already mapped is returned as it is. */
export function sqliteDatabaseError(error: unknown, provider: DatabaseErrorProvider): DatabaseError {
  const mapped = databaseError(error);
  if (mapped) return mapped;
  // A transport may put the engine's error on `cause` (workerd's D1, the Turso client).
  let current = error;
  for (let depth = 0; depth < 5 && current !== undefined && current !== null; depth += 1) {
    const found = classifySqliteOne(current, provider);
    if (found) return new DatabaseError({ ...found, message: messageOf(error), provider, cause: error });
    current = own(current, "cause");
  }
  return new DatabaseError({ kind: "unknown", provider, message: messageOf(error), code: ownString(error, "code"), cause: error });
}

/** An index's key as one comparable string: no whitespace, quotes or outer parentheses, lower case. */
function indexKey(text: string): string {
  let key = text.replace(/[\s"`'[\]]/g, "").toLowerCase();
  while (key.startsWith("(") && closingParen(key, 0) === key.length - 1) key = key.slice(1, -1);
  return key;
}

function closingParen(text: string, open: number): number {
  let depth = 0;
  for (let index = open; index < text.length; index += 1) {
    if (text[index] === "(") depth += 1;
    else if (text[index] === ")" && --depth === 0) return index;
  }
  return -1;
}

/**
 * The Turso engine names an expression index's failure by its table and key
 * (`places.(country_code, lower (trim ("name")))`), not by the index. The
 * table and key of such a unique failure, for the adapter to find the index
 * by (`indexNamed`); null when the constraint already names columns or an index.
 */
export function expressionIndexKey(error: DatabaseError): { table: string; key: string } | null {
  if (error.kind !== "unique" || !error.constraint) return null;
  const match = /^([A-Za-z_][A-Za-z0-9_]*)\.(.*\(.*)$/.exec(error.constraint);
  return match ? { table: match[1]!, key: indexKey(match[2]!) } : null;
}

/** The unique index of `indexes` (sqlite_schema rows of one table) whose key is `key`. */
export function indexNamed(key: string, indexes: ReadonlyArray<{ name: string; sql: string | null }>): string | undefined {
  const named = indexes.filter((index) => {
    if (!index.sql || !/^\s*CREATE\s+UNIQUE\s+INDEX/i.test(index.sql)) return false;
    const open = index.sql.search(/\(/);
    const close = closingParen(index.sql, open);
    return open >= 0 && close > open && indexKey(index.sql.slice(open, close + 1)) === key;
  });
  return named.length === 1 ? named[0]!.name : undefined;
}

/** The same failure, naming the constraint the adapter resolved. */
export function withConstraint(error: DatabaseError, constraint: string): DatabaseError {
  return new DatabaseError({
    kind: error.kind,
    provider: error.provider,
    message: error.message,
    constraint,
    ...(error.marker !== undefined ? { marker: error.marker } : {}),
    ...(error.code !== undefined ? { code: error.code } : {}),
    cause: error.cause,
  });
}

/** The server or the network refused the connection itself: no statement ran. */
const POSTGRES_NEVER_STARTED = new Set(["57P03", "53300", "53400", "08001", "08004", "ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN"]);
/** The server went away, or the connection broke with a statement under way. */
const POSTGRES_LOST_ON_THE_WAY = new Set(["57P01", "57P02", "ECONNRESET", "ETIMEDOUT", "EPIPE"]);
/** The same in the driver's or the runtime's words, which carry no code. */
const POSTGRES_LOST_TEXT = /^(?:Connection terminated|Network connection lost|Client has encountered a connection error)/i;

/** An error from PostgreSQL (pg or Neon) as a DatabaseError, by SQLSTATE; one already mapped is returned as it is. */
export function postgresDatabaseError(error: unknown): DatabaseError {
  const mapped = databaseError(error);
  if (mapped) return mapped;
  let source: unknown = error;
  let code: string | undefined;
  for (let current = error, depth = 0; depth < 5 && current && typeof current === "object"; depth += 1) {
    code = ownString(current, "code");
    if (code) {
      source = current;
      break;
    }
    current = own(current, "cause");
  }
  // PostgreSQL quotes the row's values here (`Key (email)=(...)`), and errors are logged whole.
  if (ownString(source, "detail")) delete (source as { detail?: string }).detail;
  const message = messageOf(error);
  const constraint = ownString(source, "constraint");
  const base = { provider: "postgres" as const, message, code, cause: error };
  if (code === "40001" || code === "40P01" || code === "55P03") return new DatabaseError({ ...base, kind: "write_conflict" });
  // The driver sends text as UTF-8, so the one sequence PostgreSQL refuses in it is a NUL character.
  if (code === "22021") return new DatabaseError({ ...base, kind: "check", constraint: NUL_CHARACTER });
  if (code === "23505") return new DatabaseError({ ...base, kind: "unique", constraint });
  if (code === "23503") return new DatabaseError({ ...base, kind: "foreign_key", constraint });
  if (code === "23514") {
    // `scalius_compat.fail_bigint` and compiled trigger raises use 23514 with their message.
    const raised = messageOf(source);
    if (!constraint && MARKER.test(raised)) return new DatabaseError({ ...base, kind: "guard", marker: raised });
    return new DatabaseError({ ...base, kind: "check", constraint: constraint ?? raised });
  }
  if (code === "23502") {
    const table = ownString(source, "table");
    const column = ownString(source, "column");
    return new DatabaseError({ ...base, kind: "check", constraint: table && column ? `${table}.${column}` : constraint });
  }
  if (code && POSTGRES_NEVER_STARTED.has(code)) return new DatabaseError({ ...base, kind: "unavailable", ranNothing: true });
  if (code ? code.startsWith("08") || POSTGRES_LOST_ON_THE_WAY.has(code) : POSTGRES_LOST_TEXT.test(messageOf(error)) || POSTGRES_LOST_TEXT.test(messageOf(own(error, "cause")))) {
    return new DatabaseError({ ...base, kind: "unavailable" });
  }
  return new DatabaseError({ ...base, kind: "unknown" });
}
