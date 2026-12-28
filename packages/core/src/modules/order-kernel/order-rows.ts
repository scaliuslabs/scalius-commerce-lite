// Who may change what an order owns.
//
// An order's payments, payment pages, refunds, returns, parcels, holds and
// invoices are rows of their own, and most commands decide on them all: a
// cancel asks that no payment page is open, a page that the order still owes
// the money. Two such commands that wrote only their own rows would each see
// the order as it was before the other. So whoever writes a row of an order
// writes the order in the same batch, or holds it, first; the test databases
// refuse a batch that does not (packages/database/src/testing/batch-rules.ts).
import { holdRows, safeBatch, type Database } from "@scalius/database/client";
import { orders } from "@scalius/database/schema";

/** One batch of rows these orders own, the orders held first; the statements' own results. */
export async function writeOrderRows(db: Database, orderIds: string | readonly string[], statements: readonly unknown[]): Promise<unknown[]> {
    const held = holdRows(db, orders, orderIds);
    return (await safeBatch(db, [...held, ...statements] as never) as unknown[]).slice(held.length);
}
