import { getTableColumns, is, SQL, sql } from "drizzle-orm";
import type { SQLiteTable } from "drizzle-orm/sqlite-core";

/**
 * Every column of `table`, in its order, for an `INSERT … SELECT`: the given
 * expressions, else the column's own default (as an insert of values would
 * write it), else NULL.
 */
export function insertSelectColumns(table: SQLiteTable, given: Record<string, SQL>): SQL {
    const columns = getTableColumns(table) as Record<string, { default?: unknown; hasDefault?: boolean }>;
    return sql.join(Object.entries(columns).map(([key, column]) => {
        if (given[key]) return given[key]!;
        if (!column.hasDefault || column.default === undefined) return sql`NULL`;
        if (is(column.default, SQL)) return column.default;
        return sql`${typeof column.default === "boolean" ? (column.default ? 1 : 0) : column.default}`;
    }), sql`, `);
}

/**
 * A field of a JSON row set's row (`json_each(...) AS <alias>`), cast so
 * SQLite and PostgreSQL (whose `json_extract` is text) read it alike: one
 * bound JSON value carries every row, so a statement's parameters stay the
 * same whatever the row count (D1 binds at most 100 a statement).
 */
export function jsonRowInteger(alias: string, key: string): SQL {
    return sql.raw(`CAST(json_extract(${alias}.value, '$.${key}') AS INTEGER)`);
}

export function jsonRowText(alias: string, key: string): SQL {
    return sql.raw(`CAST(json_extract(${alias}.value, '$.${key}') AS TEXT)`);
}
