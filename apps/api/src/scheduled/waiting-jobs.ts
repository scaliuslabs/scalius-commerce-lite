// The scheduled jobs a full tick did not reach: kept with the minute whose turn they missed, and first on the next tick,
// so no job waits behind the same others every time.
import { eq } from "drizzle-orm";
import type { Database } from "@scalius/database/client";
import { systemKv } from "@scalius/database/schema";
import { putSystemKv } from "@scalius/core/utils/system-kv";

const KEY = "scheduled:waiting-jobs";

export interface WaitingJob {
  job: string;
  /** The tick (ms) whose turn it missed; null for a manual run. */
  at: number | null;
}

/** For the tick's one due-work statement, so a store where nothing waits pays no call. */
export const WAITING_JOBS = {
  name: "waiting_jobs",
  due: (db: Database) => [db.select({ key: systemKv.key }).from(systemKv).where(eq(systemKv.key, KEY)).limit(1)],
};

/**
 * Longest waiting first, and off the list: a job that ends the whole run (its CPU time) must not go first again on every
 * tick after. What cannot be read waits for its next turn.
 */
export async function takeWaitingJobs(db: Database): Promise<WaitingJob[]> {
  try {
    const [row] = await db.delete(systemKv).where(eq(systemKv.key, KEY)).returning({ value: systemKv.value });
    const jobs: unknown = row ? JSON.parse(row.value) : [];
    if (!Array.isArray(jobs)) return [];
    return jobs.flatMap(({ job, at }: Partial<WaitingJob>) => (typeof job === "string" ? [{ job, at: typeof at === "number" ? at : null }] : []));
  } catch (error) {
    console.warn("[scheduled] The waiting jobs could not be read:", error instanceof Error ? error.name : "error");
    return [];
  }
}

export const saveWaitingJobs = (db: Database, jobs: readonly WaitingJob[]): Promise<void> => putSystemKv(db, KEY, JSON.stringify(jobs));
