// A finished app job is kept for its key (the same key answers the same job)
// and its result, then deleted: an app that sends reminders adds one a
// message. A staff bulk change is never deleted: for prices, tags, status and
// publishing its row is the only record of who changed what, and when.
import { and, asc, inArray, lt, sql } from "drizzle-orm";
import type { Database } from "@scalius/database/client";
import { bulkRuns } from "@scalius/database/schema";

/** Days a finished job stays: the promise to apps about a used key (packages/plugin-sdk/docs/apps.md). */
export const APP_JOB_RETENTION_DAYS = 90;
/** Rows one pass deletes at most. */
export const APP_JOB_RETENTION_LIMIT = 250;

/** Deletes the app jobs that ended longest ago, past their days. */
export async function pruneFinishedAppJobs(db: Database, options: { nowSeconds: number; limit: number }): Promise<number> {
  const expired = db.select({ id: bulkRuns.id }).from(bulkRuns)
    // The kind spelled out, as the partial index has it.
    .where(and(sql`${bulkRuns.kind} = 'app.job'`, lt(bulkRuns.finishedAt, new Date((options.nowSeconds - APP_JOB_RETENTION_DAYS * 86_400) * 1000))))
    .orderBy(asc(bulkRuns.finishedAt)).limit(options.limit);
  return (await db.delete(bulkRuns).where(inArray(bulkRuns.id, expired)).returning({ id: bulkRuns.id })).length;
}
