/**
 * Writes a Drizzle statement's text in one pass.
 *
 * Drizzle's own writer returns an object for every fragment and copies the bound values of each nesting level into the
 * one above, and it asks each fragment for its class about ten times, each a walk up the class chain. A checkout builds
 * some sixty statements, so that was the largest fixed part of its CPU. This one appends to a single string and list,
 * and remembers the answer for each class. The text and the values are Drizzle's: every test database writes each
 * statement both ways and refuses a difference (testing/statement-writers.ts).
 */
import { Column, is, isSQLWrapper, Name, Param, Placeholder, SQL, StringChunk, Subquery, Table, View, ViewBaseConfig } from "drizzle-orm";
import { npmVersion } from "drizzle-orm/version";

interface Config {
  casing: { getColumnCasing(column: Column): string };
  escapeName(name: string): string;
  escapeParam(index: number, value: unknown): string;
  escapeString(text: string): string;
  prepareTyping?: unknown;
  invokeSource?: "indexes";
  inlineParams?: boolean;
  paramStartIndex?: { value: number };
}

interface Text { sql: string; params: unknown[] }

type Chunk = "string" | "name" | "sql" | "table" | "column" | "view" | "param" | "placeholder" | "aliased" | "subquery" | "other";

/** In the order Drizzle asks. */
const CLASSES = [
  ["string", StringChunk], ["name", Name], ["sql", SQL], ["table", Table], ["column", Column], ["view", View], ["param", Param],
  ["placeholder", Placeholder], ["aliased", SQL.Aliased], ["subquery", Subquery],
] as const;

const chunkOfClass = new WeakMap<object, Chunk>();

/** A chunk's class decides what it is, as in Drizzle; the prototype stands for it. */
function chunkOf(value: object): Chunk {
  const prototype = Object.getPrototypeOf(value) as object | null;
  if (prototype === null) return "other";
  let chunk = chunkOfClass.get(prototype);
  if (chunk === undefined) {
    chunk = CLASSES.find(([, type]) => is(value, type as never))?.[0] ?? "other";
    chunkOfClass.set(prototype, chunk);
  }
  return chunk;
}

const IS_ALIAS = Symbol.for("drizzle:IsAlias");
const NAME = Symbol.for("drizzle:Name");
const SCHEMA = Symbol.for("drizzle:Schema");
type TableParts = { [IS_ALIAS]: boolean; [NAME]: string; [SCHEMA]: string | undefined };

type Inline = { shouldInlineParams: boolean; mapInlineParam(value: unknown, config: Config): string };

function write(text: Text, chunks: readonly unknown[], config: Config, inline: boolean, index: { value: number }, owner: Inline): void {
  const { escapeName } = config;
  const bind = (value: unknown) => {
    text.sql += config.escapeParam(index.value++, value);
    text.params.push(value);
  };
  for (const chunk of chunks) {
    if (chunk === undefined) continue;
    if (Array.isArray(chunk)) {
      text.sql += "(";
      for (let item = 0; item < chunk.length; item += 1) {
        if (item > 0) text.sql += ", ";
        write(text, [chunk[item]], config, inline, index, owner);
      }
      text.sql += ")";
      continue;
    }
    switch (typeof chunk === "object" && chunk !== null ? chunkOf(chunk) : "other") {
      case "string": {
        const { value } = chunk as StringChunk;
        text.sql += value.length === 1 ? value[0] : value.join("");
        continue;
      }
      case "name":
        text.sql += escapeName((chunk as Name).value);
        continue;
      case "sql": {
        const nested = chunk as unknown as { queryChunks: unknown[]; shouldInlineParams: boolean };
        write(text, nested.queryChunks, config, inline || nested.shouldInlineParams, index, owner);
        continue;
      }
      case "table": {
        const table = chunk as TableParts;
        const schema = table[SCHEMA];
        text.sql += schema === undefined || table[IS_ALIAS] ? escapeName(table[NAME]) : `${escapeName(schema)}.${escapeName(table[NAME])}`;
        continue;
      }
      case "column": {
        const column = chunk as Column;
        const name = escapeName(config.casing.getColumnCasing(column));
        if (config.invokeSource !== "indexes") {
          const table = column.table as unknown as TableParts;
          const schema = table[SCHEMA];
          if (!table[IS_ALIAS] && schema !== undefined) text.sql += `${escapeName(schema)}.`;
          text.sql += `${escapeName(table[NAME])}.`;
        }
        text.sql += name;
        continue;
      }
      case "view": {
        const view = (chunk as unknown as Record<typeof ViewBaseConfig, { schema?: string; name: string; isAlias: boolean }>)[ViewBaseConfig];
        text.sql += view.schema === undefined || view.isAlias ? escapeName(view.name) : `${escapeName(view.schema)}.${escapeName(view.name)}`;
        continue;
      }
      case "param": {
        const { value, encoder } = chunk as Param;
        if (typeof value === "object" && value !== null && chunkOf(value) === "placeholder") {
          bind(chunk);
          continue;
        }
        const mapped: unknown = value === null ? null : encoder.mapToDriverValue(value);
        if (typeof mapped === "object" && mapped !== null && chunkOf(mapped) === "sql") write(text, [mapped], config, inline, index, owner);
        else if (inline) text.sql += owner.mapInlineParam(mapped, config);
        else bind(mapped);
        continue;
      }
      case "placeholder":
        bind(chunk);
        continue;
      case "aliased": {
        const { fieldAlias } = chunk as SQL.Aliased;
        if (fieldAlias !== undefined) {
          text.sql += escapeName(fieldAlias);
          continue;
        }
        break;
      }
      case "subquery": {
        const { isWith, alias, sql } = (chunk as Subquery)._;
        if (!isWith) {
          text.sql += "(";
          write(text, [sql], config, inline, index, owner);
          text.sql += ") ";
        }
        text.sql += escapeName(alias);
        continue;
      }
      case "other":
    }
    if (isSQLWrapper(chunk)) {
      const bare = (chunk as { shouldOmitSQLParens?(): boolean }).shouldOmitSQLParens?.() === true;
      if (!bare) text.sql += "(";
      write(text, [chunk.getSQL()], config, inline, index, owner);
      if (!bare) text.sql += ")";
    } else if (inline) text.sql += owner.mapInlineParam(chunk, config);
    else bind(chunk);
  }
}

export type StatementWriter = (this: Inline, chunks: readonly unknown[], config: Config) => Text;

/** Kept on Drizzle's own class, so that a second copy of this module still finds Drizzle's writer and not the first copy's. */
const DRIZZLES = Symbol.for("scalius:drizzle-statement-writer");
const statements = SQL.prototype as unknown as { buildQueryFromSourceParams: StatementWriter; [DRIZZLES]?: StatementWriter };

/** Drizzle's own writer: the text every other writer must equal. */
export const drizzleWriter: StatementWriter = statements[DRIZZLES] ??= statements.buildQueryFromSourceParams;

export const onePassWriter: StatementWriter = function onePass(chunks, config) {
  // Only Drizzle's PostgreSQL drivers type their values, and the store uses none of them.
  if (config.prepareTyping) return drizzleWriter.call(this, chunks, config);
  const text: Text = { sql: "", params: [] };
  write(text, chunks, config, config.inlineParams === true || this.shouldInlineParams, config.paramStartIndex ?? { value: 0 }, this);
  return text;
};

/**
 * The Drizzle this writer was written against. Any other keeps its own writer: slower, never other SQL. The bundler
 * shortens the function's text, so a Worker compares the version, and drizzle-sql-text.test.ts the text itself.
 */
export const WRITTEN_FOR_DRIZZLE = "0.45.4";

/** The writer a store on this version of Drizzle uses. */
export const writerFor = (version: string): StatementWriter => version === WRITTEN_FOR_DRIZZLE ? onePassWriter : drizzleWriter;

/** Changes how every statement is written; returns the writer used until now. */
export function installStatementWriter(writer: StatementWriter): StatementWriter {
  const before = statements.buildQueryFromSourceParams;
  statements.buildQueryFromSourceParams = writer;
  return before;
}

installStatementWriter(writerFor(npmVersion));
