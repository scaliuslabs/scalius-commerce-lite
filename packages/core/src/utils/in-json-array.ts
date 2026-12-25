import { sql, type SQL, type SQLWrapper } from "drizzle-orm";
import type { SQLiteColumn } from "drizzle-orm/sqlite-core";

/**
 * A list membership predicate with one bound parameter on every provider.
 * Callers still bound the amount of work; encoding a list does not paginate it.
 */
export function inJsonArray(column: SQLWrapper, values: readonly (string | number)[]): SQL {
  return sql`${column} in (select value from json_each(${JSON.stringify(values)}))`;
}

/**
 * `column IS NULL` and `column = value` as filters only, for a flag column
 * (`deleted_at`, `status`, `is_active`) beside a condition that names the
 * rows: an id list, or a list joined to the table.
 *
 * SQLite plans without statistics: it takes a flag for about 10 rows and an
 * id list for 25, so it entered the table by the flag's index and read every
 * live row of it to find a few. The unary `+` keeps the column off its
 * indexes; the PostgreSQL compiler drops it. A keyset or list read that walks
 * a flag's index in order must not use these.
 */
export function filterNull(column: SQLWrapper): SQL {
  return sql`+${column} IS NULL`;
}

export function filterEquals(column: SQLiteColumn, value: string | number | boolean): SQL {
  return sql`+${column} = ${sql.param(value, column)}`;
}
