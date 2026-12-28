// Reads the rows of a PostgreSQL data dump (its COPY blocks and setval lines, as
// `pg_dump` and a shop's export write them) into a SQLite database of the same
// release. From there every road the other copies take is open (store-import.ts).
//
// What differs between the two is the cache clock. PostgreSQL keeps it in a
// sequence and `cache_dep` as a log of changes; SQLite keeps one row a key and
// the clock in `cache_clock`. Order numbers need nothing: SQLite takes the
// next one from the orders themselves.
import { createReadStream } from "node:fs";
import { DatabaseSync } from "node:sqlite";

import { isProviderDerivedSourceTable } from "./normalize-d1-export-core";
import { createProviderSchemaDatabase, dropTriggers, readApplicationTableNames, readFinalTriggerDefinitions, restoreTriggers } from "./sqlite-provider-schema";

export interface LedgerRow { version: number; name: string; sourceSha256: string }

export interface DumpOutline {
  /** The public tables the dump holds rows for. */
  tables: string[];
  ledger: LedgerRow[];
  /** The next value each sequence would give, by `schema.name`. */
  sequences: Map<string, bigint>;
}

interface Block { table: string; columns: string[] }

const COPY = /^COPY (?:("(?:[^"]|"")+"|\w+)\.)?("(?:[^"]|"")+"|\w+) \((.*)\) FROM stdin;$/;
const SETVAL = /^SELECT (?:pg_catalog\.)?setval\('((?:[^']|'')+)', (\d+)(?:, (true|false))?\);$/;
const bare = (name: string) => (name.startsWith('"') ? name.slice(1, -1).replaceAll('""', '"') : name);
const quote = (name: string) => `"${name.replaceAll('"', '""')}"`;

/** Lines end at a line feed and nowhere else: a value may hold any other separator. */
async function* lines(path: string): AsyncGenerator<string> {
  let held = "";
  for await (const chunk of createReadStream(path, { encoding: "utf8" })) {
    held += chunk as string;
    let from = 0;
    for (let end = held.indexOf("\n"); end !== -1; end = held.indexOf("\n", from)) {
      yield held.slice(from, end);
      from = end + 1;
    }
    held = held.slice(from);
  }
  if (held) yield held;
}

const ESCAPES: Record<string, string> = { b: "\b", f: "\f", n: "\n", r: "\r", t: "\t", v: "\v" };

/** One field of COPY's text form. */
export function copyField(field: string): string | null {
  if (field === "\\N") return null;
  if (!field.includes("\\")) return field;
  return field.replace(/\\([0-7]{1,3}|x[0-9a-fA-F]{1,2}|.)/g, (_, code: string) => {
    if (/^[0-7]/.test(code)) return String.fromCharCode(Number.parseInt(code, 8));
    if (code.length > 1) return String.fromCharCode(Number.parseInt(code.slice(1), 16));
    return ESCAPES[code] ?? code;
  });
}

/** Walks the dump once: `row` is called for every row of a public table. Refuses a file that ends inside a table. */
async function walk(path: string, row: (block: Block, fields: string[]) => void): Promise<Pick<DumpOutline, "tables" | "sequences">> {
  const tables: string[] = [];
  const sequences = new Map<string, bigint>();
  let block: Block | null = null;
  let skipped = false;
  for await (const line of lines(path)) {
    if (block || skipped) {
      if (line === "\\.") {
        block = null;
        skipped = false;
      } else if (block) {
        row(block, line.split("\t"));
      }
      continue;
    }
    const copy = line.startsWith("COPY ") ? COPY.exec(line) : null;
    if (copy) {
      if (copy[1] && bare(copy[1]) !== "public") {
        skipped = true;
        continue;
      }
      block = { table: bare(copy[2]!), columns: copy[3]!.split(", ").map(bare) };
      tables.push(block.table);
      continue;
    }
    const set = line.startsWith("SELECT ") ? SETVAL.exec(line) : null;
    if (set) sequences.set(set[1]!.replaceAll("''", "'").replaceAll('"', ""), BigInt(set[2]!) + (set[3] === "false" ? 0n : 1n));
  }
  if (block || skipped) throw new Error("The dump ends in the middle of a table: the file is cut short. Download or make it again.");
  if (tables.length === 0) throw new Error("This file holds no PostgreSQL rows (no `COPY ... FROM stdin` block). A dump needs rows in COPY form: `pg_dump --data-only`.");
  return { tables, sequences };
}

/** The tables, the release's migration list and the counters, without keeping a row. */
export async function outlineDump(path: string): Promise<DumpOutline> {
  const ledger: LedgerRow[] = [];
  const found = await walk(path, ({ table, columns }, fields) => {
    if (table !== "scalius_schema_migrations") return;
    const value = (name: string) => copyField(fields[columns.indexOf(name)] ?? "\\N") ?? "";
    ledger.push({ version: Number(value("version")), name: value("name"), sourceSha256: value("source_sha256") });
  });
  return { ...found, ledger: ledger.sort((left, right) => left.version - right.version) };
}

type Kind = "integer" | "real" | "text";

function columnKinds(database: DatabaseSync, table: string): Map<string, Kind> {
  return new Map(database.prepare(`PRAGMA table_info(${quote(table)})`).all().map((column) => {
    const type = String(column.type).toUpperCase();
    return [String(column.name), type.includes("INT") ? "integer" : /REAL|FLOA|DOUB/.test(type) ? "real" : "text"] as const;
  }));
}

function typed(value: string | null, kind: Kind, table: string, column: string): string | number | bigint | null {
  if (value === null || kind === "text") return value;
  if (kind === "integer") {
    if (!/^-?\d+$/.test(value)) throw new Error(`${table}.${column} holds ${JSON.stringify(value.slice(0, 40))} where a whole number belongs.`);
    return BigInt(value);
  }
  const number = Number(value);
  // SQLite stores a NaN as NULL, which would change the row without a word.
  if (Number.isNaN(number)) throw new Error(`${table}.${column} holds a value that is not a number.`);
  return number;
}

export interface LoadedDump {
  /** Per table: rows the dump holds, and the sum of each whole-number column. */
  tables: Map<string, { rows: number; sums: Map<string, bigint> }>;
}

/**
 * A new SQLite file at `output` holding the dump's rows, in the schema that stood
 * before the migration `beforeMigration` (today's without it). Every table of that
 * schema must be in the dump.
 */
export async function loadDumpIntoSqlite(path: string, output: string, sequences: ReadonlyMap<string, bigint>, beforeMigration?: string): Promise<LoadedDump> {
  // The schema's own rows are deleted below, so the cached image serves: no migration has to run again.
  const database = await createProviderSchemaDatabase("turso", output, beforeMigration, { replay: false });
  const tables: LoadedDump["tables"] = new Map();
  try {
    const wanted = readApplicationTableNames(database);
    const triggers = readFinalTriggerDefinitions(database);
    // A scratch file, deleted if this fails.
    database.exec("PRAGMA foreign_keys=OFF; PRAGMA synchronous=OFF;");
    dropTriggers(database, triggers);
    database.exec("BEGIN");
    for (const table of wanted) database.exec(`DELETE FROM ${quote(table)}`);
    const inserts = new Map<string, { kinds: Kind[]; run: (values: (string | number | bigint | null)[]) => void }>();
    const insertFor = ({ table, columns }: Block) => {
      const found = inserts.get(table);
      if (found) return found;
      const kinds = columnKinds(database, table);
      const unknown = columns.filter((column) => !kinds.has(column));
      if (unknown.length > 0) throw new Error(`The dump's table ${table} has columns this release does not know: ${unknown.join(", ")}.`);
      // The log of changes holds a key several times; its newest number is the one that counts.
      const merge = table === "cache_dep" ? ` ON CONFLICT ("dep") DO UPDATE SET "seq" = max("seq", excluded."seq")` : "";
      const statement = database.prepare(`INSERT INTO ${quote(table)} (${columns.map(quote).join(", ")}) VALUES (${columns.map(() => "?").join(", ")})${merge}`);
      const made = { kinds: columns.map((column) => kinds.get(column)!), run: (values: (string | number | bigint | null)[]) => void statement.run(...values) };
      inserts.set(table, made);
      return made;
    };
    const known = new Set(wanted);
    const present = await walk(path, (block, fields) => {
      if (isProviderDerivedSourceTable(block.table)) return;
      if (!known.has(block.table)) throw new Error(`The dump holds a table this release does not know: ${block.table}.`);
      if (fields.length !== block.columns.length) throw new Error(`A row of ${block.table} has ${fields.length} fields for ${block.columns.length} columns: the file is damaged.`);
      const insert = insertFor(block);
      const values = fields.map((field, index) => typed(copyField(field), insert.kinds[index]!, block.table, block.columns[index]!));
      insert.run(values);
      const total = tables.get(block.table) ?? { rows: 0, sums: new Map<string, bigint>() };
      tables.set(block.table, total);
      total.rows += 1;
      values.forEach((value, index) => {
        if (typeof value === "bigint") total.sums.set(block.columns[index]!, (total.sums.get(block.columns[index]!) ?? 0n) + value);
      });
    });
    const missing = wanted.filter((table) => !present.tables.includes(table));
    if (missing.length > 0) throw new Error(`The dump lacks ${missing.length} of the shop's tables (${missing.slice(0, 5).join(", ")}): it is not a whole copy.`);
    for (const table of wanted) if (!tables.has(table)) tables.set(table, { rows: 0, sums: new Map() });

    // Every row read is in the database, and no number lost its value on the way. The change log is merged, so it is not compared.
    for (const [table, { rows, sums }] of tables) {
      if (table === "cache_dep") continue;
      const columns = [...sums.keys()];
      const statement = database.prepare(`SELECT count(*) AS "rows"${columns.map((column, index) => `, CAST(sum(${quote(column)}) AS TEXT) AS s${index}`).join("")} FROM ${quote(table)}`);
      const found = statement.get()!;
      if (Number(found.rows) !== rows || columns.some((column, index) => BigInt(String(found[`s${index}`] ?? 0)) !== sums.get(column))) {
        throw new Error(`The rows of ${table} changed while they were read.`);
      }
    }
    if (known.has("cache_clock")) {
      const clock = (sequences.get("scalius_compat.cache_dep_seq") ?? 1n) - 1n;
      database.prepare(`INSERT INTO "cache_clock" ("id", "seq") VALUES (1, max(?, coalesce((SELECT max("seq") FROM "cache_dep"), 0)))
        ON CONFLICT ("id") DO UPDATE SET "seq" = max("cache_clock"."seq", excluded."seq")`).run(clock);
    }
    // Inside the transaction: about nine hundred triggers would each wait for the disk otherwise.
    restoreTriggers(database, triggers);
    database.exec("COMMIT");
    return { tables };
  } finally {
    database.close();
  }
}
