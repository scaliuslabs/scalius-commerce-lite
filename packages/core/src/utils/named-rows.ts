/**
 * Rows of a raw `db.all` read as objects: D1 and Turso return objects, the
 * PostgreSQL proxy value arrays in select-list order (`columns`).
 */
export async function namedRows<T extends Record<string, unknown>>(
    rows: Promise<unknown[]>,
    columns: ReadonlyArray<keyof T & string>,
): Promise<T[]> {
    return (await rows).map((row) => Array.isArray(row)
        ? Object.fromEntries(columns.map((column, index) => [column, row[index]])) as T
        : row as T);
}
