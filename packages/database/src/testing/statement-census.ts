/**
 * Test-only: the statement census. With `SCALIUS_STATEMENT_CENSUS=<folder>`
 * set, every statement the suite's test databases execute (the D1 binding, the
 * Turso shim and the Turso engine harness; `sqlite-d1.ts`, `turso-engine.ts`)
 * is written once per test process to `<folder>/<pid>-<thread>.jsonl`, in its
 * census form (`censusStatement`). The census tests
 * (`__tests__/statement-census.*.test.ts`) then compile and plan every recorded
 * statement on PostgreSQL and prepare it on the Turso engine. `ci:local` records
 * its suite run and tests it in the step after. The census is not committed: the
 * suite runs about 20,000 distinct statements (200 MB), most of them listing
 * and facet statements built per filter mix.
 *
 * Never import this from Worker code.
 */
import { createHash } from "node:crypto";
import { appendFileSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { threadId } from "node:worker_threads";

export const STATEMENT_CENSUS_ENV = "SCALIUS_STATEMENT_CENSUS";

/**
 * Transaction control (the adapters own it, and every engine spells it its own
 * way), a test's own probes of SQLite (EXPLAIN, PRAGMA) and statements on the
 * tables a test makes for itself (named `fixture_*`): not statements the
 * application sends.
 */
const NOT_RECORDED = /^\s*(?:begin|commit|end|rollback|savepoint|release|explain|pragma)\b|\bfixture_\w/i;

const VALUE = String.raw`\s*(?:\?|null|default)\s*`;
const TUPLE = String.raw`\((?:${VALUE},)*${VALUE}\)`;
const VALUES_LIST = new RegExp(String.raw`\bvalues\s*${TUPLE}(?:\s*,\s*${TUPLE})*`, "gi");

/**
 * A statement's census form: comments dropped, whitespace outside literals
 * collapsed, an `IN (?, ?, …)` list as `IN (?)` and a `VALUES` list of
 * placeholders, NULLs and DEFAULTs as one tuple of placeholders, so a
 * statement that differs only in how many values it binds is one entry.
 * String literals are kept: a JSON path or a status constant decides how the
 * statement compiles and plans.
 */
export function censusStatement(sql: string): string {
  let output = "";
  let pendingSpace = false;
  for (let index = 0; index < sql.length;) {
    const char = sql[index]!;
    if (char === "'" || char === '"' || char === "`" || char === "[") {
      const close = char === "[" ? "]" : char;
      let end = index + 1;
      while (end < sql.length) {
        if (sql[end++] !== close) continue;
        if (close !== "]" && sql[end] === close) end += 1;
        else break;
      }
      if (pendingSpace && output) output += " ";
      pendingSpace = false;
      output += sql.slice(index, end);
      index = end;
    } else if (sql.startsWith("--", index)) {
      const end = sql.indexOf("\n", index);
      index = end === -1 ? sql.length : end;
      pendingSpace = true;
    } else if (sql.startsWith("/*", index)) {
      const end = sql.indexOf("*/", index + 2);
      index = end === -1 ? sql.length : end + 2;
      pendingSpace = true;
    } else if (/\s/.test(char)) {
      pendingSpace = true;
      index += 1;
    } else {
      if (pendingSpace && output) output += " ";
      pendingSpace = false;
      output += char;
      index += 1;
    }
  }
  return output
    .replace(/\(\s*\?(?:\s*,\s*\?)+\s*\)/g, (list, offset: number, text: string) =>
      /\bin\s*$/i.test(text.slice(Math.max(0, offset - 8), offset)) ? "(?)" : list)
    .replace(VALUES_LIST, (list) => `values (${list.slice(list.indexOf("(") + 1, list.indexOf(")")).split(",").map(() => "?").join(", ")})`)
    .replace(/\s*;\s*$/, "");
}

let recorded: { file: string; seen: Set<string> } | null | undefined;

/** Records `sql` when the census is on (`STATEMENT_CENSUS_ENV`); one environment read otherwise. */
export function recordCensusStatement(sql: string): void {
  if (recorded === undefined) {
    const folder = process.env[STATEMENT_CENSUS_ENV]?.trim();
    if (folder) mkdirSync(folder, { recursive: true });
    recorded = folder ? { file: join(folder, `${process.pid}-${threadId}.jsonl`), seen: new Set() } : null;
  }
  if (recorded === null || NOT_RECORDED.test(sql)) return;
  const statement = censusStatement(sql);
  if (recorded.seen.has(statement)) return;
  recorded.seen.add(statement);
  appendFileSync(recorded.file, `${JSON.stringify(statement)}\n`);
}

/**
 * The folder the census tests read (`ci:local` points it at its suite's
 * recording); unset, they skip.
 */
export const STATEMENT_CENSUS_INPUT_ENV = "SCALIUS_STATEMENT_CENSUS_INPUT";

/** The distinct statements recorded in `folder`, in today's census form, sorted. */
export function readStatementCensus(folder: string): string[] {
  const statements = new Set<string>();
  for (const name of readdirSync(folder)) {
    if (!name.endsWith(".jsonl")) continue;
    for (const line of readFileSync(join(folder, name), "utf8").split("\n")) {
      const statement = line ? JSON.parse(line) as string : "";
      if (statement && !NOT_RECORDED.test(statement)) statements.add(censusStatement(statement));
    }
  }
  return [...statements].sort();
}

/** A short stable name for a census statement, for allowlists: the first 12 hex digits of its SHA-256. */
export function censusId(statement: string): string {
  return createHash("sha256").update(statement).digest("hex").slice(0, 12);
}

/** What a provider must have to run a statement: the capabilities it uses (provider.ts), and SQLite's own catalogue. */
export function statementNeeds(statement: string): { fts5: boolean; recursiveCte: boolean; sqliteCatalog: boolean } {
  return {
    // The FTS5 search tables (`products_fts`, `orders_fts`, ...): the D1 search index; Turso and PostgreSQL search another way (search-index.ts).
    fts5: /\b\w+_fts\b/i.test(statement),
    recursiveCte: /\bwith\s+recursive\b/i.test(statement),
    sqliteCatalog: /\b(?:sqlite_master|sqlite_schema|sqlite_sequence|pragma_\w+)\b|^\s*pragma\b/i.test(statement),
  };
}
