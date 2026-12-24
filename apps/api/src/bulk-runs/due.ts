// Which bulk runs a drain may take: running, with no live lease. Apart from
// the engine so the every-minute cron can ask without loading it.
import { and, asc, eq, isNull, lt, or, sql, type SQL } from "drizzle-orm";
import { safeBatch, type Database } from "@scalius/database/client";
import { bulkRuns } from "@scalius/database/schema";

export function dueBulkRunCondition(nowSeconds: number) {
  return and(eq(bulkRuns.status, "running"), or(isNull(bulkRuns.leaseUntil), lt(bulkRuns.leaseUntil, nowSeconds)));
}

/**
 * Claims in a row that made no progress (no chunk or step committed) and were
 * never handed back: the next claim fails the run instead of taking it again.
 * A committed chunk or step resets the count, and so does `handBack` (a live
 * drain releasing the run or holding it for a retry).
 */
export const BULK_RUN_MAX_STALLS = 3;

/** A live drain's lease write: the run is handed back (`leaseUntil` null) or held until then, and its stalls start over. */
export function handBack(leaseUntil: number | null): { leaseUntil: number | null; stalls: 0 } {
  return { leaseUntil, stalls: 0 };
}

/**
 * The due runs of `scope`, one bounded index seek a reason to be due: ready
 * since it was made, or its time came (a lapsed lease, a retry, a set time).
 * One `OR` would read every waiting run to find the first due one.
 */
function dueBulkRunSeeks(db: Database, nowSeconds: number, scope?: SQL) {
  const running = eq(bulkRuns.status, "running");
  return [
    db.select({ id: bulkRuns.id, readyAt: sql<number>`${bulkRuns.createdAt}`.as("ready_at") }).from(bulkRuns)
      .where(and(running, isNull(bulkRuns.leaseUntil), scope)).orderBy(asc(bulkRuns.createdAt)).limit(1),
    db.select({ id: bulkRuns.id, readyAt: sql<number>`${bulkRuns.leaseUntil}`.as("ready_at") }).from(bulkRuns)
      .where(and(running, lt(bulkRuns.leaseUntil, nowSeconds), scope)).orderBy(asc(bulkRuns.leaseUntil)).limit(1),
  ] as const;
}

/** The due run of `scope` that has been ready longest. */
export async function nextDueBulkRun(db: Database, nowSeconds: number, scope?: SQL): Promise<string | null> {
  const [ready, waited] = await safeBatch(db, dueBulkRunSeeks(db, nowSeconds, scope) as never) as Array<Array<{ id: string; readyAt: number }>>;
  const due = [...ready!, ...waited!].sort((left, right) => Number(left.readyAt) - Number(right.readyAt));
  return due[0]?.id ?? null;
}

/** Whether the drain would claim a run (the scheduled drain runs only then). */
export function dueBulkRunProbes(db: Database) {
  return dueBulkRunSeeks(db, Math.floor(Date.now() / 1000));
}
