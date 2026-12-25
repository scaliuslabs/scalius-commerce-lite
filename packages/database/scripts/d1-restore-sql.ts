// Writes the SQL file that rebuilds a store's database on an empty D1.
//
// The schema is this checkout's D1 schema, the rows are the canonical file's
// (normalize-d1-export-core.ts). Remote D1 sets the shape: a statement holds
// at most 100,000 bytes, and its splitter cuts a trigger at an uppercase `END`
// followed by whitespace, so every statement is checked against that splitter.
import { closeSync, openSync, writeSync } from "node:fs";
import type { DatabaseSync } from "node:sqlite";

import { D1_MIGRATIONS_LEDGER_DDL, splitD1MigrationLikeRemote } from "../src/migration-plan";
import { loadCanonicalD1MigrationPlan } from "./print-migration-plan";
import { createProviderSchemaDatabase, readApplicationTableNames } from "./sqlite-provider-schema";

export const D1_MAX_STATEMENT_BYTES = 100_000;
/** Room for the statement around its values. */
const VALUES_BYTES = 90_000;
const CHUNK_TABLE = "_restore_chunks";

const quote = (name: string) => `"${name.replaceAll('"', '""')}"`;
const text = (value: string) => value.includes("\0")
  ? `CAST(X'${Buffer.from(value).toString("hex")}' AS TEXT)`
  : `'${value.replaceAll("'", "''")}'`;

function literal(value: unknown): string {
  if (value === null || value === undefined) return "NULL";
  if (typeof value === "bigint") return String(value);
  // node:sqlite reads integers as bigint here, so a number is a REAL: keep it one.
  if (typeof value === "number") return Number.isInteger(value) ? value.toFixed(1) : String(value).replace("Infinity", "9e999");
  if (value instanceof Uint8Array) return `X'${Buffer.from(value).toString("hex")}'`;
  return text(String(value));
}

/** `value` in pieces whose literals each fit one statement; never splits a character. */
function pieces(value: string): string[] {
  const parts: string[] = [];
  let part = "";
  let bytes = 0;
  for (const char of value) {
    const size = Buffer.byteLength(char) * 2;
    if (bytes + size > VALUES_BYTES) {
      parts.push(part);
      part = "";
      bytes = 0;
    }
    part += char;
    bytes += size;
  }
  return [...parts, part];
}

/** Parents before children, so no import order depends on deferred foreign keys except a cycle's. */
function parentsFirst(database: DatabaseSync, tables: readonly string[]): string[] {
  const done = new Set<string>();
  const ordered: string[] = [];
  const visit = (table: string, path: ReadonlySet<string>) => {
    if (done.has(table) || path.has(table)) return;
    const parents = database.prepare(`PRAGMA foreign_key_list(${quote(table)})`).all().map((row) => String(row.table));
    for (const parent of parents) if (tables.includes(parent)) visit(parent, new Set([...path, table]));
    if (done.has(table)) return;
    done.add(table);
    ordered.push(table);
  };
  // The search triggers read their settings while rows load.
  for (const table of ["settings", ...tables]) if (tables.includes(table)) visit(table, new Set());
  return ordered;
}

export async function writeD1RestoreSql(canonical: DatabaseSync, path: string): Promise<{ statements: number; rows: number }> {
  const schema = await createProviderSchemaDatabase("d1");
  const file = openSync(path, "wx", 0o600);
  let statements = 0;
  let rows = 0;
  const write = (sql: string) => {
    const statement = sql.trim().replace(/;$/, "");
    if (Buffer.byteLength(statement) > D1_MAX_STATEMENT_BYTES) {
      throw new Error(`A restore statement holds ${Buffer.byteLength(statement)} bytes; D1 takes ${D1_MAX_STATEMENT_BYTES}.`);
    }
    writeSync(file, `${statement};\n`);
    statements += 1;
  };
  const writeSchema = (sql: string) => {
    if (splitD1MigrationLikeRemote(`${sql.trim().replace(/;$/, "")};`).length !== 1) {
      throw new Error(`Remote D1 would cut this statement in two: ${sql.slice(0, 80)}`);
    }
    write(sql);
  };
  try {
    const objects = schema.prepare(`
      SELECT type, name, sql FROM sqlite_schema
      WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%' ORDER BY rowid
    `).all().map((row) => ({ type: String(row.type), name: String(row.name), sql: String(row.sql) }));
    const applicationTables = readApplicationTableNames(schema);
    const virtual = objects.filter(({ type, sql }) => type === "table" && /^CREATE\s+VIRTUAL\b/i.test(sql));
    // Rows load with only the search triggers on: they fill FTS5 in the form later updates and deletes expect.
    const fillsSearch = ({ type, name }: { type: string; name: string }) => type === "trigger" && /_fts_after_insert$/.test(name);

    write("PRAGMA defer_foreign_keys=TRUE");
    for (const { sql } of objects.filter(({ type, name }) => type === "table" && applicationTables.includes(name))) writeSchema(sql);
    for (const { sql } of virtual) writeSchema(sql);
    for (const { sql } of objects.filter(fillsSearch)) writeSchema(sql);
    write(`CREATE TABLE ${CHUNK_TABLE} (id INTEGER NOT NULL, part INTEGER NOT NULL, value TEXT NOT NULL, PRIMARY KEY (id, part))`);

    let chunkId = 0;
    for (const table of parentsFirst(schema, applicationTables)) {
      const columns = schema.prepare(`PRAGMA table_xinfo(${quote(table)})`).all()
        .filter((column) => Number(column.hidden) === 0).map((column) => String(column.name));
      const head = `INSERT INTO ${quote(table)} (${columns.map(quote).join(",")}) VALUES `;
      let batch: string[] = [];
      let batchBytes = 0;
      const flush = () => {
        if (batch.length) write(head + batch.join(","));
        batch = [];
        batchBytes = 0;
      };
      const select = canonical.prepare(`SELECT ${columns.map(quote).join(",")} FROM ${quote(table)}`);
      select.setReadBigInts(true);
      for (const row of select.iterate()) {
        let values = columns.map((column) => literal(row[column]));
        if (Buffer.byteLength(values.join(",")) > VALUES_BYTES) {
          values = columns.map((column, index) => {
            const value = row[column];
            if (typeof value !== "string" || Buffer.byteLength(values[index]!) < 1_000) return values[index]!;
            chunkId += 1;
            const parts = pieces(value);
            parts.forEach((part, at) => write(`INSERT INTO ${CHUNK_TABLE} VALUES (${chunkId},${at},${text(part)})`));
            return parts.map((_, at) => `(SELECT value FROM ${CHUNK_TABLE} WHERE id=${chunkId} AND part=${at})`).join("||");
          });
        }
        const tuple = `(${values.join(",")})`;
        const bytes = Buffer.byteLength(tuple) + 1;
        if (batchBytes + bytes > VALUES_BYTES) flush();
        batch.push(tuple);
        batchBytes += bytes;
        rows += 1;
      }
      flush();
    }
    write(`DROP TABLE ${CHUNK_TABLE}`);
    for (const { sql } of objects.filter(({ type }) => type === "index" || type === "view")) writeSchema(sql);
    for (const object of objects.filter(({ type }) => type === "trigger")) if (!fillsSearch(object)) writeSchema(object.sql);

    // Wrangler's ledger, so the next deploy sees the schema this file built.
    const plan = await loadCanonicalD1MigrationPlan();
    write(D1_MIGRATIONS_LEDGER_DDL);
    for (const { ledgerInsert } of plan.migrations) write(ledgerInsert);
    return { statements, rows };
  } finally {
    closeSync(file);
    schema.close();
  }
}
