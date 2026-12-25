// The most calls a scheduled job makes in one tick. Every drain and sweep states its own (`most`), and a tick starts a
// job only while that still fits in its run. maintenance-budget.test.ts runs the jobs with work due and fails when one
// makes more.
import { type RunCalls, limitCalls, storeLimits } from "@scalius/shared/capacity";

/**
 * `own` calls whatever the work, what the named limits cost at this store's values, and for a job whose batches follow
 * `maintenance.limitScale`, its calls and outside requests at the full scale.
 */
export function jobCalls(own: number, limits: readonly string[] = [], scaled: Partial<RunCalls> = {}): RunCalls {
  const spent = limitCalls(limits);
  const scale = storeLimits().maintenance.limitScale;
  return {
    database: own + spent.database + Math.ceil((scaled.database ?? 0) * scale),
    outside: spent.outside + Math.ceil((scaled.outside ?? 0) * scale),
  };
}
