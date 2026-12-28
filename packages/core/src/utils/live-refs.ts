// A row that names another one which can be taken away: a product its tax class, a discount its customer segment.
//
// Whoever takes a row away asks who names it ("remove it if nothing uses it") and writes the row. So whoever names a row
// holds it and asks that it is still there, in the batch that names it: the two meet on the row, and the later one sees
// the other. A read before the batch only says no earlier; between it and the batch the row may go, on every database.
import { buildBatchGuard, holdRows, isBatchGuardError, safeBatch, type Database } from "@scalius/database/client";
import { brands, categories, customerSegments, navigationMenus, taxClasses } from "@scalius/database/schema";
import { ValidationError } from "@scalius/core/errors";
import type { BatchItem } from "drizzle-orm/batch";
import { sql, type SQL } from "drizzle-orm";
import { inJsonArray } from "./in-json-array";

const REFERENCES = {
    brand: { table: brands, gone: "That brand is unavailable or in trash. Choose another brand.", field: "brandId" },
    category: { table: categories, gone: "That category is unavailable or in trash. Choose another category.", field: "categoryId" },
    /** A category that a live rule collects products from: hiding it is refused as well. */
    collected_category: {
        table: categories, also: sql`${categories.status} = 'published'`,
        gone: "A category of this collection was hidden or moved to trash. Reload and choose again.", field: "config.categoryIds",
    },
    customer_segment: { table: customerSegments, gone: "That customer segment no longer exists. Choose another." },
    menu: { table: navigationMenus, gone: "That menu is in trash. Restore it or choose another.", field: "menuId" },
    tax_class: { table: taxClasses, gone: "That tax class was deleted. Choose another.", field: "taxClassId" },
} as const satisfies Record<string, { table: unknown; also?: SQL; gone: string; field?: string }>;
export type LiveReference = keyof typeof REFERENCES;

const markerOf = (kind: string) => `${kind.toUpperCase()}_IS_GONE`;

/** The first statements of a batch that names these rows: each held, and there. Leave out a name the row had already. */
export function namesLive(db: Database, kind: LiveReference, ids: ReadonlyArray<string | null | undefined>): BatchItem<"sqlite">[] {
    const named = [...new Set(ids.filter((id): id is string => Boolean(id)))];
    if (named.length === 0) return [];
    const reference = REFERENCES[kind];
    const { table } = reference;
    const there = sql`(SELECT count(*) FROM ${table} WHERE ${inJsonArray(table.id, named)} AND +${table.deletedAt} IS NULL${"also" in reference ? sql` AND ${reference.also}` : sql``})`;
    return [...holdRows(db, table, named), buildBatchGuard(db, sql`${there} = ${named.length}`, markerOf(kind))];
}

/** Rethrows a failed `namesLive` as what the merchant is to choose anew. */
export function rethrowGoneReference(error: unknown): void {
    for (const [kind, reference] of Object.entries(REFERENCES)) {
        if (isBatchGuardError(error, markerOf(kind))) throw new ValidationError(reference.gone, "field" in reference ? { field: reference.field } : undefined);
    }
}

/** One write whose row names these, behind them: its result. */
export async function writeNaming<S extends BatchItem<"sqlite">>(db: Database, names: BatchItem<"sqlite">[], statement: S): Promise<S["_"]["result"]> {
    try {
        return (await safeBatch(db, [...names, statement] as never) as unknown[]).at(-1) as S["_"]["result"];
    } catch (error) {
        rethrowGoneReference(error);
        throw error;
    }
}
