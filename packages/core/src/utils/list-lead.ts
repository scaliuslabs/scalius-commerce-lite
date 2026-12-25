// Which way a dashboard list reads a large table (SQLite: D1, Turso).
//
// A filter that names a set of rows (a search's matches, the orders with an
// open request, the customers with a tag) can be read two ways: walk the
// sort index and test each row, or read the set first and sort it. SQLite has
// no table statistics, so it cannot tell which is cheaper: a rare search
// walks a million index rows to find none, a common one sorts tens of
// thousands of matches. The first LIST_LEAD_LIMIT rows of each set decide, in
// the same statement that counts how many of them the list's other filters
// keep:
//
// - a set of at most that many rows is read first, and the count is the
//   list's exact total. The query then writes its base condition with a unary
//   `+`, so SQLite stays off the sort indexes;
// - a larger set is never read whole, for the page or for the total. The list
//   walks its sort order testing each row, a full page after a few rows
//   because the matches are many, and its total is a lower bound ("1,000+").
import { and, sql, type SQL } from "drizzle-orm";
import { getDatabaseProviderForClient, type Database } from "@scalius/database/client";

/** A named set of at most this many rows is read first. */
export const LIST_LEAD_LIMIT = 2_000;

/** A set of the list's rows that a filter names. */
export interface NamedSet {
    /** The row's column that `keys` selects. */
    key: SQL;
    /** A SELECT of the set's keys, from the set's own index. A key may repeat. */
    keys: SQL;
    /** The same filter asked of one row, from an index; a text search has none: its words are read from the row (`walkMatches`). */
    has?: SQL;
}

export interface ListLead {
    /** The set to read first, or null when every set is large. */
    first: NamedSet | null;
    /** The rows the list matches: all of them with `first`, else at least this many. */
    matching: number;
}

/** A text search of the list: its matches as a set, and the same asked of a row already read. */
export interface ListSearch<Row> {
    set: NamedSet;
    matches(row: Row): boolean;
    /** A search with several parts, each a set of its own that holds every match. */
    parts?: {
        /** The list's rows that `where` keeps, as `matches` reads them. */
        rows: (where: SQL) => Promise<Row[]>;
        /** The search's set read from the rarest part's rows; `among`, that part alone, when each names more than `LIST_LEAD_LIMIT` rows. */
        narrow: () => Promise<{ found: NamedSet } | { among: NamedSet }>;
    };
}

/** Whether a set (a SELECT) holds at most `LIST_LEAD_LIMIT` rows. */
export async function setIsSmall(db: Database, keys: SQL): Promise<boolean> {
    const [counted] = await db.select({ size: sql<number>`count(*)` })
        .from(sql`(SELECT 1 FROM (${keys}) AS named_set LIMIT ${LIST_LEAD_LIMIT + 1}) AS capped_set`);
    return Number(counted?.size ?? 0) <= LIST_LEAD_LIMIT;
}

/** A set as a condition that reads the whole set. */
export const inNamedSet = ({ key, keys }: NamedSet): SQL => sql`${key} IN (${keys})`;

/**
 * Whether to read one of `sets` first, and how many rows match. `filters` is
 * every condition of the list but the sets; `joins` what they read beside
 * `table`.
 */
async function readListLead(
    db: Database,
    list: { table: SQL; joins?: SQL; filters: readonly SQL[]; sets: readonly NamedSet[] },
): Promise<ListLead> {
    const counts = list.sets.map((set, position) => {
        const others = list.sets.filter((other) => other !== set).map((other) => other.has ?? inNamedSet(other));
        // CROSS JOIN keeps the set outer: one key seek a row, whatever the filters name.
        return sql`SELECT ${sql.raw(String(position))} AS position, count(*) AS named, COALESCE(SUM(CASE WHEN ${and(sql`1 = 1`, ...list.filters, ...others)} THEN 1 ELSE 0 END), 0) AS matching
            FROM (SELECT DISTINCT named_key FROM (SELECT NULL AS named_key WHERE 1 = 0 UNION ALL ${set.keys}) AS named LIMIT ${LIST_LEAD_LIMIT + 1}) AS lead_set
            CROSS JOIN ${list.table} ON ${set.key} = lead_set.named_key${list.joins ?? sql``}`;
    });
    const counted = await db
        .select({ position: sql<number>`position`, named: sql<number>`named`, matching: sql<number>`matching` })
        .from(sql`(${sql.join(counts, sql` UNION ALL `)}) AS counted_sets`);
    const smallest = counted.reduce((least, next) => Number(next.named) < Number(least.named) ? next : least);
    return Number(smallest.named) <= LIST_LEAD_LIMIT
        ? { first: list.sets[Number(smallest.position)]!, matching: Number(smallest.matching) }
        : { first: null, matching: Math.max(...counted.map(({ matching }) => Number(matching))) };
}

export interface ListRead<Row> {
    /** What the sets counted; null when nothing names one, or on PostgreSQL, whose planner has statistics. */
    lead: ListLead | null;
    /** The list's filter: all of it, or with `walk` all but the search. */
    where: SQL;
    /** A search too common to read whole: `walkMatches` over `where` finds a page, else read `where` here, its matches first. */
    walk: { matches(row: Row): boolean; where: SQL } | null;
}

/**
 * How a list reads its rows. `conditions(named)` is every condition but the
 * sets, `named` when a set is read first: it then writes the list indexes'
 * leading column with a unary `+`. `sets` leave the search out.
 */
export async function planListRead<Row>(db: Database, list: {
    table: SQL;
    joins?: SQL;
    conditions(named: boolean): SQL[];
    sets: readonly NamedSet[];
    search?: ListSearch<Row>;
    /** No index holds the list's order: with nothing to walk, a set is read first whatever its size. */
    unindexedOrder?: boolean;
}): Promise<ListRead<Row>> {
    const narrowed = await list.search?.parts?.narrow();
    const search = list.search && narrowed && "found" in narrowed ? { ...list.search, set: narrowed.found } : list.search;
    const sets = [...(search ? [search.set] : []), ...list.sets];
    if (sets.length === 0 || getDatabaseProviderForClient(db) === "postgres") {
        return { lead: null, where: and(...list.conditions(false), ...sets.map(inNamedSet))!, walk: null };
    }
    if (search && narrowed && "among" in narrowed && list.sets.length === 0 && !list.unindexedOrder) {
        // Reading the whole set would read each part's: the total is what the first of the rarest part's rows show.
        const { key, keys } = narrowed.among;
        const first = sql`SELECT DISTINCT named_key FROM (SELECT NULL AS named_key WHERE 1 = 0 UNION ALL ${keys}) AS named LIMIT ${LIST_LEAD_LIMIT + 1}`;
        const sample = await search.parts!.rows(and(...list.conditions(true), inNamedSet({ key, keys: first }))!);
        return {
            lead: { first: null, matching: sample.filter((row) => search.matches(row)).length },
            where: and(...list.conditions(false))!,
            walk: { matches: (row) => search.matches(row), where: and(...list.conditions(true), inNamedSet(search.set))! },
        };
    }
    const lead = await readListLead(db, { table: list.table, joins: list.joins, filters: list.conditions(true), sets });
    const setFirst = (set: NamedSet) =>
        and(...list.conditions(true), inNamedSet(set), ...sets.filter((other) => other !== set).map((other) => other.has ?? inNamedSet(other)))!;
    if (lead.first) return { lead, where: setFirst(lead.first), walk: null };
    if (list.unindexedOrder) return { lead, where: setFirst(sets.at(-1)!), walk: null };
    return {
        lead,
        where: and(...list.conditions(false), ...list.sets.map((set) => set.has ?? inNamedSet(set)))!,
        walk: search ? { matches: (row) => search.matches(row), where: setFirst(search.set) } : null,
    };
}

/** The rows a walk has read after each of its steps; a page not full after the last reads the matches instead. */
const WALK_STEPS = [250, 2_000] as const;

/**
 * The first `need` rows of the list's own order that `matches` keeps, read a
 * step at a time: `read` returns that window of the list, its other filters
 * applied. `ended` when the walk reached the list's end, so `rows` is every
 * match there is. Null when the walk's budget ends first (a word only old
 * rows hold).
 */
export async function walkMatches<Row>(
    need: number,
    read: (window: { limit: number; offset: number }) => Promise<Row[]>,
    matches: (row: Row) => boolean,
): Promise<{ rows: Row[]; ended: boolean } | null> {
    const rows: Row[] = [];
    let offset = 0;
    for (const end of WALK_STEPS) {
        const window = await read({ limit: end - offset, offset });
        rows.push(...window.filter(matches));
        const ended = window.length < end - offset;
        if (rows.length >= need || ended) return { rows, ended };
        offset = end;
    }
    return null;
}

/**
 * What the list says it has: `counted` when nothing named a set, else what
 * the lead counted. Past a large set it is a lower bound, at least the rows
 * the page shows, unless a walk from the list's start saw its end.
 */
export function listTotal(
    lead: ListLead | null,
    read: {
        counted: number | undefined;
        walked: { rows: readonly unknown[]; ended: boolean } | null;
        page: { start: number | null; rows: number; more: boolean };
    },
): { counted: number; atLeast?: boolean } {
    const { counted, walked, page } = read;
    // The page that ends the list says how long it is.
    if (lead && !lead.first && page.start !== null && !page.more && (page.rows > 0 || page.start === 0)) return { counted: page.start + page.rows };
    // An empty page lies past the end: the rows it skipped may not be there.
    const shown = page.rows === 0 ? 0 : (page.start ?? 0) + page.rows + (page.more ? 1 : 0);
    if (!lead) return counted === undefined ? { counted: shown, atLeast: true } : { counted };
    if (lead.first) return { counted: lead.matching };
    if (walked?.ended && page.start !== null) return { counted: walked.rows.length };
    return { counted: Math.max(lead.matching, shown), atLeast: true };
}
