// What a search finds a product, category or page by besides its own name and
// text is kept behind its search text, in the same column, so a search finds it
// with the same index read on D1, Turso and PostgreSQL: the names it has in the
// store's other languages (a buyer searches in the language they read), and for
// a product the words a buyer picks it by (its option values, its filterable
// choice attributes' values and its brand's name: "black bag"). Two spaces set
// them apart: a search text's words are joined by single ones
// (`richTextSearchText`), and no index reads an empty word.
//
// All of it is read by the statement that stores it (`translatedNamesSql`, the
// one owner of everything behind the text), never carried over or computed
// beforehand, so two saves at once, an edit of the text, a removed language and
// a removed value all leave exactly the words that exist. Each translation keeps
// its own name as search reads it (`translations.search_name`, folded in
// TypeScript). A product's catalogue words are lower-cased, their Bengali
// letters normalised and split at punctuation in SQL: FTS5 folds them further,
// while Turso and PostgreSQL match a capital or accent beyond ASCII only as
// written.
import { categories, pages, products, translations } from "@scalius/database/schema";
import type { Database } from "@scalius/database/client";
import { foldSearchText, SEARCH_NORMALIZATION } from "@scalius/shared/search-text";
import { and, asc, eq, gt, inArray, isNotNull, isNull, ne, or, sql, type SQL, type SQLWrapper } from "drizzle-orm";
import type { SQLiteColumn } from "drizzle-orm/sqlite-core";

// Written into the statements, as is the resource type: a refresh reads the words three times over.
const APART = sql.raw("'  '");

const NAMED = {
  product: { table: products, id: products.id, raw: products.description, text: products.descriptionSearchText, revision: products.descriptionSearchRev, keys: { text: "descriptionSearchText", revision: "descriptionSearchRev" }, field: "name" },
  category: { table: categories, id: categories.id, raw: categories.description, text: categories.descriptionSearchText, revision: categories.descriptionSearchRev, keys: { text: "descriptionSearchText", revision: "descriptionSearchRev" }, field: "name" },
  page: { table: pages, id: pages.id, raw: pages.content, text: pages.contentSearchText, revision: pages.contentSearchRev, keys: { text: "contentSearchText", revision: "contentSearchRev" }, field: "title" },
} as const;

export type NamedResource = keyof typeof NAMED;

const NAMED_TYPES = Object.keys(NAMED) as NamedResource[];

export function isNamedResource(type: string): type is NamedResource {
  return Object.hasOwn(NAMED, type);
}

/** A translation's `search_name`: its name as the index reads it, empty without one; null for a resource search does not name. */
export function translationSearchName(type: string, fields: Readonly<Record<string, unknown>>): string | null {
  if (!isNamedResource(type)) return null;
  const name = fields[NAMED[type].field];
  return typeof name === "string" ? foldSearchText(name).split(" ").filter(Boolean).join(" ") : "";
}

/** The translations a removal is about to delete: a language's, or a market's. */
export type RemovedTranslations = { locale: string } | { marketId: string };

/** The characters of a product's catalogue words the index keeps, however many options it has. */
export const SEARCH_CATALOGUE_WORDS_MAX_LENGTH = 500;

/**
 * The index's Bengali normalisation, and the punctuation a value splits into
 * words at, for the indexes that split a search text at spaces alone. Written
 * into the statement: bound values would take most of D1's 100.
 */
const WORD_REPLACEMENTS: ReadonlyArray<readonly [string, string]> = [
  ...SEARCH_NORMALIZATION,
  ...["/", "-", ",", ".", "(", ")", "&", "+", "|", ":", ";", "_", "'", '"'].map((mark) => [mark, " "] as const),
];

/** A catalogue value as search reads it. */
function catalogueWords(text: SQL): SQL {
  const literal = (value: string) => sql.raw(`'${value.replaceAll("'", "''")}'`);
  return WORD_REPLACEMENTS.reduce((value, [from, to]) => sql`replace(${value}, ${literal(from)}, ${literal(to)})`, sql`lower(${text})`);
}

/**
 * A product's catalogue words, each value once: the option values its SKUs
 * sell and the values of its filterable choice attributes, as its facet rows
 * hold them (so after the facet refresh of the same batch), and the name of
 * its brand while the storefront shows it. Never free text.
 */
function catalogueWordsSql(id: SQLWrapper): SQL {
  return sql`COALESCE(${APART} || (SELECT NULLIF(substr(${catalogueWords(sql`group_concat(catalogue.value, ' ')`)}, 1, ${sql.raw(String(SEARCH_CATALOGUE_WORDS_MAX_LENGTH))}), '') FROM (
    SELECT DISTINCT picked.value FROM (
      SELECT facet.value_label AS value FROM product_facet_values AS facet
      WHERE facet.product_id = ${id} AND (facet.facet_kind = 'option' OR EXISTS (
        SELECT 1 FROM product_attributes AS choice
        WHERE choice.id = facet.facet_key AND choice.value_type = 'enum' AND choice.filterable = 1 AND choice.deleted_at IS NULL))
      UNION ALL
      SELECT brand.name FROM products AS branded INNER JOIN brands AS brand ON brand.id = branded.brand_id
      WHERE branded.id = ${id} AND brand.status = 'published' AND brand.deleted_at IS NULL
    ) AS picked
    ORDER BY picked.value
  ) AS catalogue), '')`;
}

/**
 * Everything behind a resource's own search text: its translated names, then a
 * product's catalogue words, both read as the statement runs; empty without
 * any.
 */
export function translatedNamesSql(type: NamedResource, id: SQLWrapper, removed?: RemovedTranslations): SQL<string> {
  const kept = !removed ? sql``
    : "locale" in removed ? sql` AND named_translation.locale <> ${removed.locale}`
    : sql` AND COALESCE(named_translation.market_id, '') <> ${removed.marketId}`;
  const names = sql<string>`COALESCE((SELECT ${APART} || group_concat(translated_name.search_name, ' ') FROM (
    SELECT named_translation.search_name FROM translations AS named_translation
    WHERE named_translation.resource_type = ${sql.raw(`'${type}'`)} AND named_translation.resource_id = ${id} AND named_translation.search_name <> ''${kept}
    ORDER BY named_translation.locale, named_translation.id
  ) AS translated_name), '')`;
  return type === "product" ? sql<string>`${names} || ${catalogueWordsSql(id)}` : names;
}

/** The search text an update stores for a changed text: its own words, then what follows them (`translatedNamesSql`). */
export function searchTextWithNames(type: NamedResource, text: string | null | undefined): SQL | undefined {
  if (text === undefined) return undefined;
  const names = translatedNamesSql(type, NAMED[type].id);
  return text === null ? sql`NULLIF(${names}, '')` : sql`${text} || ${names}`;
}

/** Where a search text's names start (0 without any); an `int4` because PostgreSQL's `substr` takes no bigint, which `instr` answers there. */
const namesStart = (column: SQLiteColumn): SQL => sql`CAST(instr(${column}, ${APART}) AS int4)`;

/** What follows a row's own search text, empty without any: the names (and words) a correction may suggest. */
export const searchTextSuffix = (column: SQLiteColumn): SQL<string> =>
  sql<string>`CASE WHEN ${namesStart(column)} > 0 THEN substr(${column}, ${namesStart(column)}) ELSE '' END`;

/**
 * Stores what follows the own search text of the resources `which` selects
 * (`translatedNamesSql`), writing only a row where that changed. A row that has
 * a text but no search text yet waits for the backfill, which reads it itself.
 */
export function translatedNamesStatement(db: Database, type: NamedResource, which: (id: SQLiteColumn) => SQL, removed?: RemovedTranslations) {
  const { table, id, raw, text, revision, keys } = NAMED[type];
  const names = translatedNamesSql(type, id, removed);
  const own = sql`CASE WHEN ${namesStart(text)} > 0 THEN substr(${text}, 1, ${namesStart(text)} - 1) ELSE COALESCE(${text}, '') END`;
  const waits = and(isNull(text), isNotNull(raw))!;
  return db.update(table)
    .set({
      [keys.text]: sql`CASE WHEN ${waits} THEN NULL ELSE ${own} || ${names} END`,
      [keys.revision]: sql`CASE WHEN ${waits} THEN 0 ELSE ${revision} + 1 END`,
    })
    .where(and(which(id), or(
      and(waits, sql`${revision} < 0 AND ${names} <> ''`),
      sql`NOT (${waits}) AND COALESCE(${text}, '') <> ${own} || ${names}`,
    )));
}

/** Products one of a brand's refresh statements covers. */
const BRAND_PRODUCTS_PER_STATEMENT = 90;

/**
 * A brand was renamed, shown or hidden: its products' catalogue words again,
 * 90 at a time. Every other change of those words comes with the product's own
 * facet refresh (`catalogProjectionRefreshStatements`).
 */
export async function refreshBrandSearchWords(db: Database, brandIds: readonly string[]): Promise<void> {
  const ofBrands = sql`${products.brandId} IN (SELECT CAST(value AS TEXT) FROM json_each(${JSON.stringify(brandIds)}))`;
  let after = "";
  for (;;) {
    const rows = await db.select({ id: products.id }).from(products)
      .where(and(ofBrands, gt(products.id, after))).orderBy(asc(products.id)).limit(BRAND_PRODUCTS_PER_STATEMENT).all();
    if (rows.length === 0) return;
    const ids = rows.map((row) => row.id);
    await translatedNamesStatement(db, "product", (id) => sql`${id} IN (SELECT CAST(value AS TEXT) FROM json_each(${JSON.stringify(ids)}))`);
    if (rows.length < BRAND_PRODUCTS_PER_STATEMENT) return;
    after = ids[ids.length - 1]!;
  }
}

/** The writes that take a language's or a market's names out of search: in the batch that deletes it, before the delete. */
export function removedNamesStatements(db: Database, removed: RemovedTranslations) {
  const gone = "locale" in removed ? eq(translations.locale, removed.locale) : eq(translations.marketId, removed.marketId);
  return NAMED_TYPES.map((type) => translatedNamesStatement(db, type, (id) => inArray(id,
    db.select({ id: translations.resourceId }).from(translations).where(and(gone, eq(translations.resourceType, type), ne(translations.searchName, "")))), removed));
}

/**
 * The translations saved before `search_name` existed, or by SQL outside the
 * save: the literal condition of their partial index (migration 0238).
 */
const unnamed = sql`${translations.searchName} IS NULL AND ${translations.resourceType} IN ('product', 'category', 'page')`;
// By name: SQLite else walks the unique index and reads every product, category and page translation to find none. PostgreSQL drops the hint.
// Drizzle knows no table in this form, so its reads name each column as SQL.
const translationsByPending = sql`${translations} AS translations INDEXED BY translations_search_name_pending_idx`;

/** One indexed probe: is any translation still without its search name? */
export function translationNamesDueProbe(db: Database) {
  return db.select({ id: sql<string>`${translations.id}` }).from(translationsByPending).where(unnamed).limit(1);
}

/**
 * Gives at most `rows` such translations their search name and stores the
 * names of their resources, in one batch of at most four statements. A
 * translation saved meanwhile has its name already and is left alone.
 */
export async function translationNamesBackfill(db: Database, rows: number) {
  const read = await db.select({
    id: sql<string>`${translations.id}`,
    type: sql<(typeof translations.$inferSelect)["resourceType"]>`${translations.resourceType}`,
    resourceId: sql<string>`${translations.resourceId}`,
    fields: sql<string>`${translations.fields}`,
  }).from(translationsByPending).where(unnamed).orderBy(asc(translations.id)).limit(rows + 1).all();
  const slice = read.slice(0, rows);
  if (slice.length === 0) return { rows: 0, more: false, statements: [] };
  const list = JSON.stringify(slice.map((row) => ({ id: row.id, name: translationSearchName(row.type, JSON.parse(row.fields) as Record<string, unknown>) })));
  return {
    rows: slice.length,
    more: read.length > rows,
    statements: [
      db.update(translations)
        .set({ searchName: sql`(SELECT CAST(json_extract(entry.value, '$.name') AS TEXT) FROM json_each(${list}) AS entry WHERE CAST(json_extract(entry.value, '$.id') AS TEXT) = ${translations.id})` })
        .where(and(isNull(translations.searchName), sql`${translations.id} IN (SELECT CAST(json_extract(value, '$.id') AS TEXT) FROM json_each(${list}))`)),
      ...NAMED_TYPES.flatMap((type) => {
        const ids = [...new Set(slice.filter((row) => row.type === type).map((row) => row.resourceId))];
        return ids.length === 0 ? [] : [translatedNamesStatement(db, type, (id) => sql`${id} IN (SELECT CAST(value AS TEXT) FROM json_each(${JSON.stringify(ids)}))`)];
      }),
    ],
  };
}
