// Which `bulk_runs` rows are one app's background jobs (`ctx.jobs`,
// apps/api/src/plugins/jobs.ts). Every app job's operation key starts with
// `app:<plugin id>:<job name>:`, so an app's jobs (or one job's) are a range
// of the operation-key unique index: listing, counting the running ones and
// deleting them on uninstall read that range, never a scan. Plugin ids and
// job names hold no `:`, and `;` sorts right after it, so the range ends at
// the same prefix with `;`.
//
// A timed job (`at`) keeps the time of its next step in `results.dueAt` (unix
// seconds) until that step commits, and its lease until then: the drains take
// a run whose lease has passed, so nothing else tells time. While its app is
// not running it is held, as its events are, and gets its own time back when
// the app runs again. While its app is on but cannot run here, all of them
// are put off together, a few minutes at a time.
import { and, eq, gte, lt, notExists, sql, type SQL } from "drizzle-orm";
import type { Database } from "@scalius/database/client";
import { APP_JOB_RUN_KIND, bulkRuns, pluginInstallations } from "@scalius/database/schema";
import { HELD_UNTIL } from "./held-deliveries";

/** The operation-key prefix of an app's jobs, or of one of its jobs. */
export function appJobKeyPrefix(pluginId: string, job?: string): string {
  return job === undefined ? `app:${pluginId}:` : `app:${pluginId}:${job}:`;
}

/**
 * The `system_kv` row that holds the most jobs the app may have open: each
 * start adds one, and the open ones are counted again only when it reaches the
 * limit. Jobs that end leave it too high, never too low.
 */
export const openAppJobsKey = (pluginId: string) => `app-jobs-open:${pluginId}`;

/** The app's job rows (of one job when `job` is given). */
export function appJobRowsCondition(pluginId: string, job?: string): SQL {
  const prefix = appJobKeyPrefix(pluginId, job);
  return and(
    eq(bulkRuns.kind, APP_JOB_RUN_KIND),
    gte(bulkRuns.operationKey, prefix),
    lt(bulkRuns.operationKey, `${prefix.slice(0, -1)};`),
  )!;
}

/** The app's jobs that have not ended, waiting ones included. */
export function openAppJobsCondition(pluginId: string): SQL {
  return and(appJobRowsCondition(pluginId), eq(bulkRuns.status, "running"))!;
}

/** The time a job's next step was set for (unix seconds), or null for a job that does not wait. */
export const appJobDueAt = sql<number | null>`CAST(json_extract(${bulkRuns.results}, '$.dueAt') AS INTEGER)`;

/** Puts every timed job of the app off until `until` (unix seconds), those due later kept: a backlog costs a drain the looks of the jobs it runs side by side, not one a job. */
export function postponeTimedAppJobsStatement(db: Database, pluginId: string, until: number) {
  return db.update(bulkRuns).set({ leaseUntil: until, stalls: 0 })
    .where(and(openAppJobsCondition(pluginId), sql`${appJobDueAt} IS NOT NULL`, lt(bulkRuns.leaseUntil, until)));
}

/**
 * Holds every timed job of an app that is not running until it runs again
 * (`HELD_UNTIL`), so a backlog costs a drain the looks of the jobs it runs side by side, not one a job. An
 * app that came back meanwhile holds nothing.
 */
export function holdTimedAppJobsStatement(db: Database, pluginId: string) {
  return db.update(bulkRuns).set({ leaseUntil: HELD_UNTIL, stalls: 0 }).where(and(
    openAppJobsCondition(pluginId),
    sql`${appJobDueAt} IS NOT NULL`,
    notExists(db.select({ one: sql`1` }).from(pluginInstallations).where(and(eq(pluginInstallations.pluginId, pluginId), eq(pluginInstallations.status, "active")))),
  ));
}

/** Gives an app's held jobs their own times back: beside `releaseHeldPluginDeliveriesStatement`, in every batch that makes the app run. */
export function releaseTimedAppJobsStatement(db: Database, pluginId: string) {
  return db.update(bulkRuns).set({ leaseUntil: appJobDueAt })
    .where(and(openAppJobsCondition(pluginId), gte(bulkRuns.leaseUntil, HELD_UNTIL)));
}
