// Whether a request has saved something by the moment it fails: a caller is
// told to simply try again only when it has not (api-response.ts), and a key's
// first run frees the key only then (routes/admin/idempotency.ts).
import type { Context, Next } from "hono";
import { runCountingDatabaseCalls, type DatabaseCalls } from "@scalius/database/read-observer";

/**
 * Counts the writes of what runs inside for this request, from here on: a
 * layer that writes rows of its own first (an audit row, a key's claim) starts
 * again after them, since they are no part of the change.
 */
export function countingWrites(c: Context, next: Next): { writes: () => number; run: () => Promise<void> } {
  const calls: DatabaseCalls = { made: 0 };
  c.set("databaseCalls", calls);
  return { writes: () => calls.wrote ?? 0, run: () => runCountingDatabaseCalls(calls, () => next()) };
}

/** Whether the request saved something so far, or may have. */
export function requestWrote(c: Context): boolean {
  return ((c.get("databaseCalls") as DatabaseCalls | undefined)?.wrote ?? 0) > 0;
}
