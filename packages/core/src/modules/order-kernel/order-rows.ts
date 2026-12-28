// Who may change what an order owns.
//
// An order's payments, payment pages, refunds, returns, parcels, holds and
// invoices are rows of their own, and most commands decide on them all: a
// cancel asks that no payment page is open, a page that the order still owes
// the money. Two such commands that wrote only their own rows would each see
// the order as it was before the other. So whoever writes a row of an order
// writes the order in the same batch, or holds it, first: one row as well, for
// a payment row slipped in beside a cancel is a payment the cancel never asked
// about. The test databases refuse a write that does not
// (packages/database/src/testing/batch-rules.ts).
import { holdRow, holdRows, safeBatch, type Database } from "@scalius/database/client";
import { orders } from "@scalius/database/schema";
import type { BatchItem } from "drizzle-orm/batch";
import { sql, type SQL } from "drizzle-orm";

/** One batch of rows these orders own, the orders held first; the statements' own results. */
export async function writeOrderRows(db: Database, orderIds: string | readonly string[], statements: readonly unknown[]): Promise<unknown[]> {
    const held = holdRows(db, orders, orderIds);
    return (await safeBatch(db, [...held, ...statements] as never) as unknown[]).slice(held.length);
}

/** One write of a row these orders own, the orders held first: its result. `order`: their ids, or a query that finds the one. */
export async function writeOrderRow<S extends BatchItem<"sqlite">>(db: Database, order: string | readonly string[] | SQL, statement: S): Promise<S["_"]["result"]> {
    const held = typeof order === "string" || Array.isArray(order) ? holdRows(db, orders, order as string | readonly string[]) : [holdRow(db, orders, sql`${orders.id} = (${order as SQL})`)];
    return (await safeBatch(db, [...held, statement] as never) as unknown[]).at(-1) as S["_"]["result"];
}
