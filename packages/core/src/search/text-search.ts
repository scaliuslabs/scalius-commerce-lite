// Text search over each provider's index, with one result on every provider:
// D1 matches its FTS5 tables; Turso and PostgreSQL match the search index
// (`@scalius/database/search-index`), which stores FTS5's tokens and counts.
// A query word matches a token it starts, every word must match, and ranks
// are FTS5's bm25 on both (docs/DATABASE-PORTABILITY.md, Text search).
import {
  getDatabaseProviderCapabilities,
  getDatabaseProviderForClient,
  type Database,
} from "@scalius/database/client";
import {
  SEARCH_INDEX_TABLE,
  SEARCH_SOURCES,
  fts5ColumnNames,
  fts5OldThroughKey,
  searchTerms,
  type SearchSource,
} from "@scalius/database/search-index";
import { sql, type SQL } from "drizzle-orm";
import { prefixEnd, startsWithText } from "../utils/text-match";
import { searchQueryTokens } from "@scalius/shared/search-query";

export type { SearchSource };

/**
 * Splits buyer/admin input into bounded search tokens (NFC, FTS5 separators
 * and the Bangla danda removed): the shared definition, so the predictive
 * search minimum (`isSearchableQuery`) counts the tokens searched here. The
 * zero-width joiner and non-joiner are dropped, as the index drops them
 * (SEARCH_NORMALIZATION): a word typed with or without them is one word.
 */
export function sanitizeSearchTokens(input: string): string[] {
  return searchQueryTokens(input).map((token) => token.replace(/[\u200c\u200d]/g, "")).filter(Boolean);
}

/** One word of a MATCH expression, as a beginning. AND, OR and NOT in capitals are FTS5's own; the index holds every word in small letters. */
const ftsPrefix = (token: string) => `${/^(?:AND|OR|NOT)$/.test(token) ? token.toLowerCase() : token}*`;

/**
 * The FTS5 MATCH expression of the input: each token a prefix, all required
 * (implicit AND). Empty when the input has no token.
 */
export function sanitizeFtsQuery(input: string): string {
  const tokens = sanitizeSearchTokens(input).map(ftsPrefix);
  return tokens.length > 0 ? tokens.join(" ") : "";
}

/**
 * The MATCH expression the query read as before 0219: its tokens with the
 * zero-width joiner and non-joiner kept, which FTS5 then splits a word at,
 * as it split the raw-form entries the fill has not reached yet. Null when
 * it is the same expression.
 */
function rawFormFtsQuery(input: string, current: string): string | null {
  const tokens = searchQueryTokens(input).map(ftsPrefix);
  const raw = tokens.length > 0 ? tokens.join(" ") : "";
  return raw && raw !== current ? raw : null;
}

/** D1 searches its FTS5 tables; Turso and PostgreSQL the search index. */
export function isFts5SearchEnabled(db: Database): boolean {
  return getDatabaseProviderCapabilities(getDatabaseProviderForClient(db)).fts5;
}

/** The column a key set (`searchKeys`) selects: the FTS5 rowid, or the row id. */
export function searchKeyColumn(db: Database): "rowid" | "id" {
  return isFts5SearchEnabled(db) ? "rowid" : "id";
}

/** One index term: a whole token, or (`prefix`) every token it starts. */
interface IndexTerm {
  term: string;
  prefix: boolean;
}

/** The other forms a query word is searched under as well (a name's spellings, a phone's): each one a beginning. */
export type WordForms = (word: string) => readonly string[];

/** One word of a query, found by its phrase as typed or by any of its other forms. */
interface IndexWord {
  token: string;
  /**
   * The terms of the query token: one, or more when a separator splits it
   * (FTS5 reads them as a phrase; the index requires them in one column,
   * without their adjacency).
   */
  phrase: IndexTerm[];
  forms: string[];
}
/** The words of a query, all required (AND). */
type IndexQuery = IndexWord[];

/** A searchable column of a source, by its own name (D1's FTS5 table may declare it otherwise: `fts5ColumnNames`). */
export type SearchColumn<S extends SearchSource> = (typeof SEARCH_SOURCES)[S][number][1];

function columnIndex(source: SearchSource, column: string | undefined): number | undefined {
  if (column === undefined) return undefined;
  const index = SEARCH_SOURCES[source].findIndex(([, sourceColumn]) => sourceColumn === column);
  if (index < 0) throw new Error(`Invalid search column for ${source}: ${column}`);
  return index;
}

/**
 * The index terms of buyer/admin input, as FTS5 reads `token*`: each token's
 * words (a non-ASCII separator inside a token splits it, as FTS5 splits it
 * into a phrase), the last a prefix. A token without a word (a dash) asks
 * for nothing, as FTS5 leaves an empty phrase out of an implicit AND. Null
 * when the input has no token, and [] when no token has a word (FTS5 then
 * matches nothing).
 */
function indexQuery(input: string, formsOf?: WordForms, wordsOf: (token: string) => string[] = searchTerms): IndexQuery | null {
  const tokens = sanitizeSearchTokens(input);
  if (tokens.length === 0) return null;
  const query: IndexQuery = [];
  for (const token of tokens) {
    const words = wordsOf(token);
    if (words.length === 0) continue;
    const forms = [...new Set((formsOf?.(token) ?? []).flatMap(wordsOf))].filter((form) => form !== words[0]);
    query.push({ token, phrase: words.map((term, index) => ({ term, prefix: index === words.length - 1 })), forms });
  }
  return query;
}

function termCondition({ term, prefix }: IndexTerm): SQL {
  return prefix ? startsWithText(sql`term`, term) : sql`term = ${term}`;
}

const INDEX = sql.raw(SEARCH_INDEX_TABLE);
// SQLite reads a term range or a row's terms through the index named here: inside an IN or a
// UNION it would scan a whole source on the doc index for its doc id order. PostgreSQL drops the hint.
const BY_TERM = sql.raw(`${SEARCH_INDEX_TABLE} AS t INDEXED BY ${SEARCH_INDEX_TABLE}_term_idx`);
const BY_DOC = sql.raw(`${SEARCH_INDEX_TABLE} AS d INDEXED BY ${SEARCH_INDEX_TABLE}_doc_idx`);

/** The rows of the index in one term's range (one index range scan each). */
function termRows(columns: SQL, source: SearchSource, term: IndexTerm, col: number | undefined): SQL {
  return sql`SELECT ${columns} FROM ${BY_TERM} WHERE source = ${source}${col === undefined ? sql`` : sql` AND col = ${col}`} AND ${termCondition(term)}`;
}

/**
 * The doc ids that match every word (INTERSECT); a split word's terms meet
 * in one column (doc and column pairs INTERSECT). One SELECT per term range
 * keeps every planner on index ranges, where an OR of ranges may scan the
 * whole source.
 */
function indexKeys(source: SearchSource, query: IndexQuery, col: number | undefined): SQL {
  if (query.length === 0) return sql`SELECT doc_id FROM ${INDEX} WHERE 0 = 1`;
  return sql.join(query.map(({ phrase, forms }) => {
    const typed = phrase.length === 1
      ? termRows(sql`doc_id`, source, phrase[0]!, col)
      : sql`SELECT doc_id FROM (${sql.join(phrase.map((term) => termRows(sql`doc_id, col`, source, term, col)), sql` INTERSECT `)}) AS phrase`;
    // The word's other forms are one list, each entry its own index range: a SELECT per form passes D1's five and SQLite's compound limit.
    const others = forms.map((from) => ({ from, to: prefixEnd(from) }));
    return others.length === 0 ? typed : sql`SELECT doc_id FROM (${typed} UNION ALL SELECT t.doc_id FROM json_each(${JSON.stringify(others)}) AS form CROSS JOIN ${BY_TERM}
      WHERE t.source = ${source}${col === undefined ? sql`` : sql` AND t.col = ${col}`} AND t.term >= json_extract(form.value, '$.from') AND t.term < json_extract(form.value, '$.to')) AS alternatives`;
  }), sql` INTERSECT `);
}

/**
 * The keys (`searchKeyColumn`) of the rows of `source` whose text (or one
 * column) has every word of `query`, each in any of its `forms`. Undefined
 * when the query has no word.
 */
export function searchKeys<S extends SearchSource>(db: Database, source: S, query: string, options: { column?: SearchColumn<S>; forms?: WordForms } = {}): SQL | undefined {
  const col = columnIndex(source, options.column);
  if (isFts5SearchEnabled(db)) {
    const typed = sanitizeFtsQuery(query);
    if (!typed) return undefined;
    const words = options.forms ? indexQuery(query, options.forms) ?? [] : [];
    const sanitized = words.some(({ forms }) => forms.length > 0)
      ? words.map(({ token, forms }) => `(${[token, ...forms].map(ftsPrefix).join(" OR ")})`).join(" AND ")
      : typed;
    const scoped = (expression: string) => col !== undefined ? `${fts5ColumnNames(source)[col]} : (${expression})` : expression;
    const fts = sql.raw(`${source}_fts`);
    const keys = sql`SELECT rowid FROM ${fts} WHERE ${fts} MATCH ${scoped(sanitized)}`;
    // Rows the FTS5 fill has not reached keep their raw-form entries (a word split at a joiner):
    // there the query also reads as it did before 0219. The boundary's settings row drives the
    // join (CROSS JOIN keeps it outer), so without one (a small store, or the fill done) the raw
    // MATCH never runs.
    const raw = rawFormFtsQuery(query, typed);
    return raw === null ? keys : sql`${keys} UNION SELECT f.rowid FROM settings AS b CROSS JOIN ${fts} AS f WHERE b.key = ${fts5OldThroughKey(source)} AND b.category = 'maintenance' AND f.${fts} MATCH ${scoped(raw)} AND f.rowid <= CAST(b.value AS INTEGER)`;
  }
  const words = indexQuery(query, options.forms);
  return words ? indexKeys(source, words, col) : undefined;
}

/**
 * `searchKeys` in the parts it reads one by one, each the keys of the rows
 * that have it: a row is found when every part has it. FTS5 reads all words
 * in one MATCH and returns only the rows with every one; the search index
 * reads each word's rows, a common word's as well.
 */
export function searchKeyParts(db: Database, source: SearchSource, query: string, forms: WordForms): SQL[] {
  if (isFts5SearchEnabled(db)) {
    const keys = searchKeys(db, source, query, { forms });
    return keys ? [keys] : [];
  }
  const words = indexQuery(query, forms);
  if (!words) return [];
  return words.length === 0 ? [indexKeys(source, [], undefined)] : words.map((word) => indexKeys(source, [word], undefined));
}

/**
 * The rows of `source` that match `query`, best first (bm25 with `weights`, as
 * `searchRank`), for a read that stops after the best: D1's index hands its
 * matches over in that order and is not read past them. The FTS5 table is
 * `best_match`, its rowid the source's. Undefined where the matches must all
 * be read to be ranked (Turso, PostgreSQL), or the query is written in a form
 * the older rows of the index hold differently.
 */
export function searchBestFirst<S extends SearchSource>(
  db: Database,
  source: S,
  query: string,
  options: { weights: readonly number[]; column?: SearchColumn<S> },
): { from: SQL; where: SQL } | undefined {
  if (!isFts5SearchEnabled(db)) return undefined;
  const sanitized = sanitizeFtsQuery(query);
  if (!sanitized || rawFormFtsQuery(query, sanitized) !== null) return undefined;
  const col = columnIndex(source, options.column);
  const fts = sql.raw(`${source}_fts`);
  return {
    from: sql`${fts} AS best_match`,
    where: sql`best_match.${fts} MATCH ${col === undefined ? sanitized : `${fts5ColumnNames(source)[col]} : (${sanitized})`}
        AND best_match.rank MATCH ${`bm25(${options.weights.map((weight) => weight.toFixed(1)).join(", ")})`}`,
  };
}

/**
 * The rows of `source` whose text (or one column) has every word of `query`,
 * as a condition on `source`. Undefined when the query has no word.
 */
export function searchMatch<S extends SearchSource>(db: Database, source: S, query: string, options: { column?: SearchColumn<S> } = {}): SQL | undefined {
  const keys = searchKeys(db, source, query, options);
  return keys ? sql`${sql.raw(source)}.${sql.raw(searchKeyColumn(db))} IN (${keys})` : undefined;
}

/** The text of a row a list has already read, one value per searchable column. */
type RowText = ReadonlyArray<string | null>;

/** FTS5 splits a word at a character past the Basic Multilingual Plane that is no letter, digit or mark (an emoji); the search index keeps it in the word. */
const ASTRAL_SEPARATOR = /[^\0-\uFFFF\p{L}\p{N}\p{Co}\p{Mc}\p{Mn}]/gu;

/**
 * `searchKeys` asked of a row already read: whether its text has every word
 * of `query`. A search too common to read whole walks the list in its own
 * order and keeps the rows this finds (`utils/list-lead.ts`), so it answers
 * exactly as the provider's index does: a word a separator splits is a phrase
 * on FTS5, and terms of one column on the search index. Undefined when the
 * query has no word.
 */
export function searchMatcher(db: Database, query: string, forms?: WordForms): ((columns: RowText) => boolean) | undefined {
  const fts5 = isFts5SearchEnabled(db);
  const wordsOf = (text: string) => searchTerms(fts5 ? text.replace(ASTRAL_SEPARATOR, " ") : text);
  const words = indexQuery(query, forms, wordsOf);
  if (!words) return undefined;
  const has = (term: string | undefined, wanted: IndexTerm) =>
    term !== undefined && (wanted.prefix ? term.startsWith(wanted.term) : term === wanted.term);
  const hasPhrase = (terms: string[], phrase: IndexTerm[]) => fts5
    ? terms.some((_, start) => phrase.every((wanted, index) => has(terms[start + index], wanted)))
    : phrase.every((wanted) => terms.some((term) => has(term, wanted)));
  const hasWord = (terms: string[], { phrase, forms: others }: IndexWord) =>
    hasPhrase(terms, phrase) || terms.some((term) => others.some((form) => term.startsWith(form)));
  return (columns) => {
    if (words.length === 0) return false;
    const terms = columns.map((text) => text === null ? [] : wordsOf(text));
    return words.every((word) => terms.some((column) => hasWord(column, word)));
  };
}

/**
 * The FTS5 bm25 score (lower is better; `weights` per column, else 1 each)
 * of each row of `source` that matches every word of `query`, 0 for any
 * other row: `score`, an expression over the row. Undefined when the query
 * has no word.
 *
 * D1: FTS5's own bm25, as one derived table the caller LEFT JOINs (`join`;
 * `LIMIT -1` keeps SQLite from flattening it back into a per-row MATCH).
 *
 * Search index: the same formula over the same counts (k1 1.2, b 0.75; idf
 * from the rows each word matches, the row count and the average row
 * length). The per-query constants are one row the caller LEFT JOINs
 * (`join`, on 1 = 1); per row, one doc-index seek per word and for its
 * length. A derived table of every match's score left PostgreSQL to
 * estimate its rows (a prefix range over millions of terms), and a 1-row
 * estimate planned a quadratic nested loop (2.3 s).
 */
export function searchRank(
  db: Database,
  source: SearchSource,
  query: string,
  options: { alias: string; weights?: readonly number[] },
): { join?: { table: SQL; on: SQL }; score: SQL } | undefined {
  if (isFts5SearchEnabled(db)) {
    const sanitized = sanitizeFtsQuery(query);
    if (!sanitized) return undefined;
    const fts = sql.raw(`${source}_fts`);
    const bm25 = options.weights ? sql.raw(`bm25(${source}_fts, ${options.weights.map((weight) => weight.toFixed(1)).join(", ")})`) : sql.raw("rank");
    return {
      join: {
        table: sql`(SELECT rowid AS rank_key, ${bm25} AS rank_score FROM ${fts} WHERE ${fts} MATCH ${sanitized} LIMIT -1) AS ${sql.raw(options.alias)}`,
        on: sql.raw(`${options.alias}.rank_key = "${source}".rowid`),
      },
      score: sql.raw(`COALESCE(${options.alias}.rank_score, 0)`),
    };
  }
  const words = indexQuery(query);
  if (!words) return undefined;
  // Each term of a split word scores as its own phrase (FTS5 scores the phrase).
  const terms = words.flatMap(({ phrase }) => phrase);
  // No term (a word of separators only) matches nothing; a bare 0 would read as an ORDER BY position.
  if (terms.length === 0) return { score: sql`CAST(0 AS float)` };
  const row = sql.raw(`"${source}".id`);
  const weights = options.weights;
  const weighted = sql.raw(weights && weights.some((value) => value !== 1)
    ? `CASE col ${weights.map((value, column) => `WHEN ${column} THEN ${value.toFixed(1)}`).join(" ")} ELSE 1.0 END * tf`
    : "tf");
  const alias = sql.raw(options.alias);
  const constant = (name: string) => sql.raw(`${options.alias}.${name}`);
  const length = sql`(SELECT tf FROM ${BY_DOC} WHERE source = ${source} AND doc_id = ${row} AND term = '' AND col = -1)`;
  // FTS5: score = -sum(idf * (f * (k1 + 1)) / (f + k1 * (1 - b + b * D / avgdl))), idf = ln((N - n + 0.5) / (n + 0.5)) or 1e-6.
  // The per-query constants (each word's idf, the average row length) are one row, read once
  // (`LIMIT 1` keeps SQLite from inlining it, where a nested evaluation reran them per row).
  const matched = terms.map((term, position) => sql`(SELECT count(DISTINCT doc_id) FROM ${BY_TERM} WHERE source = ${source} AND ${termCondition(term)}) AS ${sql.raw(`h${position}`)}`);
  // One read of the length rows gives both the row count and the average length.
  const counts = sql`SELECT CAST(count(*) AS float) AS n, CAST(sum(tf) AS float) / count(*) AS avgdl, ${sql.join(matched, sql`, `)} FROM ${BY_TERM} WHERE source = ${source} AND term = '' AND col = -1`;
  const idfs = sql.raw(terms.map((_, position) => `max(ln((counts.n - counts.h${position} + 0.5) / (counts.h${position} + 0.5)), 0.000001) AS idf${position}`).join(", "));
  const constants = sql`(SELECT ${idfs}, counts.avgdl AS avgdl FROM (${counts} LIMIT 1) AS counts LIMIT 1) AS ${alias}`;
  // Per row, written (k1 + 1) / (1 + k1 * K / f) so each count is read once: one doc-index seek
  // per word and for the length. f 0 (a row that misses a word) makes the score NULL, then 0.
  const parts = terms.map((term, position) => {
    const frequency = sql`(SELECT nullif(CAST(sum(${weighted}) AS float), 0) FROM ${BY_DOC} WHERE source = ${source} AND doc_id = ${row} AND ${termCondition(term)})`;
    return sql`${constant(`idf${position}`)} * (1.2 + 1.0) / (1 + 1.2 * (1 - 0.75 + 0.75 * ${length} / ${constant("avgdl")}) / ${frequency})`;
  });
  return { join: { table: constants, on: sql`1 = 1` }, score: sql`COALESCE(-(${sql.join(parts, sql` + `)}), 0)` };
}
