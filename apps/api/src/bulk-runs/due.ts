// Which bulk runs a drain may take: running, with no live lease. Apart from
// the engine so the every-minute cron can ask without loading it.
import { and, asc, eq, isNull, lte, or, sql, type SQL } from "drizzle-orm";
import { safeBatch, type Database } from "@scalius/database/client";
import { bulkRuns, type BulkRunStatus } from "@scalius/database/schema";

export function dueBulkRunCondition(nowSeconds: number) {
  return and(eq(bulkRuns.status, "running"), or(isNull(bulkRuns.leaseUntil), lte(bulkRuns.leaseUntil, nowSeconds)));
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

/** What a drain reads of a due run to choose it. */
interface DueRun {
  id: string;
  kind: string;
  stalls: number;
}

/**
 * The staff bulk changes, of one status or any: the list's condition
 * (`app.job` spelled out, as the partial index has it). The status is not an
 * equality, for which SQLite takes the due index and reads every job that waits.
 */
export const staffBulkRunCondition = (status?: BulkRunStatus): SQL =>
  sql`${bulkRuns.kind} <> 'app.job'${status ? sql` AND NOT (${bulkRuns.status} <> ${status})` : sql``}`;

/**
 * The due runs, one bounded index seek a lane; one `OR` would read every
 * waiting run to find the first due one.
 *
 * - Just started (no lease): somebody may be watching, so staff changes come
 *   first, then the oldest. App jobs here are few: an app's running ones are
 *   capped, and one that ran a step goes to the other lane.
 * - By time: a set time that came, a retry, a job's next step, a drain that died.
 */
function dueBulkRunSeeks(db: Database, nowSeconds: number, withAppJobs: boolean, limit: number) {
  const fields = { id: bulkRuns.id, kind: bulkRuns.kind, stalls: bulkRuns.stalls };
  const running = eq(bulkRuns.status, "running");
  const staff = staffBulkRunCondition();
  const started = (scope: SQL) => db.select(fields).from(bulkRuns)
    .where(and(running, isNull(bulkRuns.leaseUntil), scope)).orderBy(asc(bulkRuns.createdAt)).limit(1);
  const byTime = db.select(fields).from(bulkRuns)
    .where(and(running, lte(bulkRuns.leaseUntil, nowSeconds), withAppJobs ? undefined : staff)).orderBy(asc(bulkRuns.leaseUntil)).limit(limit);
  return { staff: started(staff), app: started(sql`${bulkRuns.kind} = 'app.job'`), byTime };
}

/** The next runs of each lane, in one call. */
export async function nextDueBulkRuns(db: Database, nowSeconds: number, withAppJobs: boolean, limit: number): Promise<{ started: DueRun[]; byTime: DueRun[] }> {
  const seeks = dueBulkRunSeeks(db, nowSeconds, withAppJobs, limit);
  const [byTime, staff, app = []] = await safeBatch(db, [seeks.byTime, seeks.staff, ...(withAppJobs ? [seeks.app] : [])] as never) as DueRun[][];
  return { started: [...staff!, ...app].slice(0, 1), byTime: byTime! };
}

/** Whether the drain would claim a run (the scheduled drain runs only then). */
export function dueBulkRunProbes(db: Database) {
  const { staff, app, byTime } = dueBulkRunSeeks(db, Math.floor(Date.now() / 1000), true, 1);
  return [staff, app, byTime];
}
