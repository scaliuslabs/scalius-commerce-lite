// A buyer searches in the language they read. The names a product, category or
// page has in the store's other languages are kept behind its own search text,
// in the same column, so a search finds them with the same index read on D1,
// Turso and PostgreSQL. Two spaces set them apart: a search text's words are
// joined by single ones (`richTextSearchText`), and no index reads an empty word.
//
// A write of the text keeps the stored names (`searchTextKeepingNames`); a
// save of a translation replaces them (`translatedNamesStatement`).
import { categories, pages, products, translations } from "@scalius/database/schema";
import type { Database } from "@scalius/database/client";
import { foldSearchText } from "@scalius/shared/search-text";
import { and, eq, isNotNull, isNull, or, sql, type SQL } from "drizzle-orm";
import type { SQLiteColumn } from "drizzle-orm/sqlite-core";

const APART = "  ";

const NAMED = {
  product: { table: products, id: products.id, raw: products.description, text: products.descriptionSearchText, revision: products.descriptionSearchRev, keys: { text: "descriptionSearchText", revision: "descriptionSearchRev" }, field: "name" },
  category: { table: categories, id: categories.id, raw: categories.description, text: categories.descriptionSearchText, revision: categories.descriptionSearchRev, keys: { text: "descriptionSearchText", revision: "descriptionSearchRev" }, field: "name" },
  page: { table: pages, id: pages.id, raw: pages.content, text: pages.contentSearchText, revision: pages.contentSearchRev, keys: { text: "contentSearchText", revision: "contentSearchRev" }, field: "title" },
} as const;

export type NamedResource = keyof typeof NAMED;

export function isNamedResource(type: string): type is NamedResource {
  return Object.hasOwn(NAMED, type);
}

/** What follows a search text: the names of translations (`fields` as stored), folded as the index reads them; empty without any. */
export function translatedNamesSuffix(type: NamedResource, fields: readonly string[]): string {
  const words = new Set(fields.flatMap((json) => {
    const name = (JSON.parse(json) as Record<string, unknown>)[NAMED[type].field];
    return typeof name === "string" ? foldSearchText(name).split(" ").filter(Boolean) : [];
  }));
  return words.size > 0 ? `${APART}${[...words].join(" ")}` : "";
}

/** The suffixes of several resources' stored translations, by id. */
export async function readTranslatedNames(db: Database, type: NamedResource, ids: readonly string[]): Promise<Map<string, string>> {
  if (ids.length === 0) return new Map();
  const rows = await db.select({ id: translations.resourceId, fields: translations.fields }).from(translations)
    .where(and(eq(translations.resourceType, type), sql`${translations.resourceId} IN (SELECT CAST(value AS TEXT) FROM json_each(${JSON.stringify(ids)}))`)).all();
  return new Map(ids.flatMap((id) => {
    const suffix = translatedNamesSuffix(type, rows.filter((row) => row.id === id).map((row) => row.fields));
    return suffix ? [[id, suffix] as const] : [];
  }));
}

/** Where a search text's names start (0 without any); an `int4` because PostgreSQL's `substr` takes no bigint, which `instr` answers there. */
const namesStart = (column: SQLiteColumn): SQL => sql`CAST(instr(${column}, ${APART}) AS int4)`;

/** The names stored in a search text column: its text from the two spaces on, or nothing. */
const storedNames = (column: SQLiteColumn): SQL => sql`CASE WHEN ${namesStart(column)} > 0 THEN substr(${column}, ${namesStart(column)}) ELSE '' END`;

/** The search text an update stores for a changed text: its own words, then the names the row already has. */
export function searchTextKeepingNames(column: SQLiteColumn, text: string | null | undefined): SQL | undefined {
  if (text === undefined) return undefined;
  if (text === null) return sql`CASE WHEN ${namesStart(column)} > 0 THEN ${storedNames(column)} ELSE NULL END`;
  return sql`${text} || ${storedNames(column)}`;
}

/**
 * Stores a resource's translated names (`suffix`) behind its own search text.
 * A row that has a text but no search text yet waits for the backfill, which
 * reads the names itself.
 */
export function translatedNamesStatement(db: Database, type: NamedResource, id: string, suffix: string) {
  const { table, id: key, raw, text, revision, keys } = NAMED[type];
  const own = sql`CASE WHEN ${namesStart(text)} > 0 THEN substr(${text}, 1, ${namesStart(text)} - 1) ELSE COALESCE(${text}, '') END`;
  const waits = and(isNull(text), isNotNull(raw))!;
  const changed = sql`NOT (${waits}) AND COALESCE(${text}, '') <> ${own} || ${suffix}`;
  return db.update(table)
    .set({
      [keys.text]: sql`CASE WHEN ${waits} THEN NULL ELSE ${own} || ${suffix} END`,
      [keys.revision]: sql`CASE WHEN ${waits} THEN 0 ELSE ${revision} + 1 END`,
    })
    .where(and(eq(key, id), suffix ? or(waits, changed) : changed));
}
