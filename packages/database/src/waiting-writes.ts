// Which writes wait for each other instead of starting again.
//
// PostgreSQL runs every write at REPEATABLE READ: a batch whose row another
// writer changed meanwhile fails whole and runs again, so none goes on from an
// old answer. A row that strangers write at the same moment cannot be written
// so (each new try loses to the next buyer). A batch that writes one of the
// tables below runs at READ COMMITTED: it waits for the row, and every
// statement after that sees what was committed while it waited.
//
// The price: at READ COMMITTED a guard says what is true when it is asked, not
// at the commit. So a batch first writes, or holds (`holdRows`), each row it
// decides on, and then asks. The test databases read every batch and refuse one
// that does not (testing/batch-rules.ts).

import { RATE_COUNTER_TABLES, writtenTable } from "./read-observer";

/**
 * After the LIMIT of a claim's own row pick: rows another claim holds are
 * passed over instead of waited for. A comment to the databases that run one
 * write at a time.
 */
export const PASS_OVER_TAKEN_ROWS = "/* scalius:pass-over-taken-rows */";

/** After the ORDER BY of rows a write is about to hold: they are held in that order. A comment to the other databases, as above. */
export const HOLD_IN_THIS_ORDER = "/* scalius:hold-in-this-order */";

/** Rows that unrelated writers meet on. */
const WAITING_TABLES: ReadonlySet<string> = new Set([
  // Every order, cancel, hand-over, receipt and price of a SKU.
  "product_variants",
  // A code used by many orders: one row a code counts its uses.
  "promotion_redemptions",
  "promotion_usage",
  // What a sale leaves for the next drain to do, and the listing row it moves.
  "sellable_changes",
  "product_buyer_state",
  // One bell and one inbox for the whole staff.
  "staff_alert_state",
  "conversation_inbox_counts",
  ...RATE_COUNTER_TABLES,
]);

/** One kind of write of a table whose other writers have the row to themselves. */
const WAITING_WRITES = [
  // A place is archived once what was arriving there has arrived, and by what is true then (inventory/locations.ts).
  /^\s*update "inventory_locations" set "status" =/i,
  // A report day is sealed from its orders as they stand once whoever was changing one is done (analytics/rollup.ts).
  /^\s*insert into "?analytics_sealed_days\b/i,
  // Every delivery to one endpoint says how that endpoint does, and every claim of one to an app counts the app's others.
  /^\s*update "webhook_subscriptions" set "failure_streak" =/i,
  /^\s*update "plugin_event_deliveries" set[\s\S]*\bAS in_flight\b/i,
];

/**
 * Whether a write of these statements waits for the rows it meets. A new order does: its code, its app's records and
 * its customer are shared too. So does a claim that passes over the rows another one is taking: every order's drain
 * picks from the same due events, and one that a neighbour took since is no reason to start again.
 */
export function waitsForRows(statements: Iterable<string>): boolean {
  for (const sql of statements) {
    if (sql.includes(PASS_OVER_TAKEN_ROWS)) return true;
    const table = writtenTable(sql);
    if (table !== null && (WAITING_TABLES.has(table) || (table === "orders" && /^\s*insert/i.test(sql)) || WAITING_WRITES.some((write) => write.test(sql)))) return true;
  }
  return false;
}
