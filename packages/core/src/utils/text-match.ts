// Text matching in SQL without LIKE. Cloudflare D1 refuses a LIKE or GLOB
// pattern over 50 bytes ("LIKE or GLOB pattern too complex"), bound values
// included: a search term of 49 bytes (16 Bangla letters) or a derived handle
// longer than that would fail only on D1. These helpers have no length limit,
// take the value literally (`%` and `_` are plain characters) and run the
// same on D1, Turso and PostgreSQL (the PostgreSQL profile defines `instr`).
import { sql, type SQL, type SQLWrapper } from "drizzle-orm";

/** The column contains `term`, ignoring case as SQLite's LIKE does. */
export function containsText(column: SQLWrapper, term: string): SQL {
    return sql`instr(lower(${column}), lower(${term})) > 0`;
}

/** The smallest string after every string `prefix` starts (code point order: SQLite BINARY, PostgreSQL "C"). */
export function prefixEnd(prefix: string): string {
    const points = Array.from(prefix);
    const last = points.pop()!.codePointAt(0)!;
    return points.join("") + String.fromCodePoint(last === 0xd7ff ? 0xe000 : last + 1);
}

/**
 * The column starts with `prefix`, case as stored (handles and SKU keys are
 * lower-case). A range, so an index on the column answers it: a `substr`
 * comparison read every product of the store for each handle derived.
 */
export function startsWithText(column: SQLWrapper, prefix: string): SQL {
    return prefix ? sql`(${column} >= ${prefix} AND ${column} < ${prefixEnd(prefix)})` : sql`1 = 1`;
}

/** The column is `base` or `base-<anything>`: a handle and its numbered copies. */
export function handleOrNumberedCopy(column: SQLWrapper, base: string): SQL {
    return sql`(${column} = ${base} OR ${startsWithText(column, `${base}-`)})`;
}
