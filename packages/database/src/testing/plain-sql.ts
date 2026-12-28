/**
 * Test-only: what of PostgreSQL the store keeps to four functions of its own (scripts/postgres-store-functions.ts,
 * the cache clock's in scripts/cache-dep-triggers.ts): sequences, locks taken by hand, the server's own catalogue and
 * sessions, where a row lies, and SQL made at run time. Everything else is tables, rows and rules, which can be
 * copied, moved and upgraded by a tool that knows nothing of the store.
 */
export const STORE_FUNCTIONS = ["next_order_number", "settled_before", "cache_dep_next_seq", "cache_dep_compact"] as const;

const SPECIAL = /\b(?:pg_(?!typeof\b)\w+|nextval|setval|currval|lastval|ctid|xmin|LOCK\s+TABLE|EXECUTE(?!\s+(?:FUNCTION|PROCEDURE)\b)|CREATE\s+SEQUENCE)\b/i;

/** The first such word in SQL, outside its literals and comments; null for plain SQL. */
export function specialSql(sql: string): string | null {
  return SPECIAL.exec(sql.replace(/'(?:[^']|'')*'|--[^\n]*|\/\*[\s\S]*?\*\//g, "''"))?.[0] ?? null;
}
