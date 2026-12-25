// What a scheduled job costs, and how much of its work a tick gives it: every drain and sweep states its cost for one
// item, and a job works on as many items as the calls left in the run pay for. maintenance-budget.test.ts runs the jobs
// with work due and fails when one makes more calls than its share.
import { type RunCalls, fitsInRun, limitCost, storeLimits } from "@scalius/shared/capacity";

export interface JobCost {
  /** Calls whatever the work. */
  readonly own: number;
  /** The limits its batches follow; capacity.ts knows what an item of each costs. */
  readonly limits?: readonly string[];
  /** For batches that follow `maintenance.limitScale`: the calls at the full scale. */
  readonly scaled?: Partial<RunCalls>;
}

export interface JobShare {
  /** The most calls this share makes. */
  readonly calls: RunCalls;
  /** Items of one of the job's limits. */
  of(limit: string): number;
  /** A batch size at this share of the full one. */
  scaled(full: number): number;
}

const SCALE = "maintenance.limitScale";
const SCALE_STEP = 0.05;
/** Batches of a few rows: the costs at small capacity, where the tests measure them. */
const LEAST_SCALE = 0.2;
const hundredths = (value: number) => Math.round(value * 100) / 100;

/**
 * The share of a job in a run that has made `spent` calls: one item of each limit, then more while the run pays for them.
 * Null when not even that fits, unless the job is the run's `first`: one that never fits would wait forever.
 */
export function shareOfRun({ own, limits = [], scaled }: JobCost, spent: RunCalls, first = false): JobShare | null {
  const scale = storeLimits().maintenance.limitScale;
  const parts = limits.map((name) => {
    const { value, each } = limitCost(name);
    return { name, items: Math.min(1, value), most: value, step: 1, each };
  });
  if (scaled) parts.push({ name: SCALE, items: Math.min(LEAST_SCALE, scale), most: scale, step: SCALE_STEP, each: { database: 0, outside: 0, ...scaled } });
  const calls = (): RunCalls => parts.reduce((sum, { items, each }) => ({
    database: sum.database + Math.ceil(items * each.database),
    outside: sum.outside + Math.ceil(items * each.outside),
  }), { database: own, outside: 0 });
  const fits = () => {
    const { database, outside } = calls();
    return fitsInRun({ database: spent.database + database, outside: spent.outside + outside });
  };
  if (!fits() && !first) return null;
  for (const part of parts) {
    while (hundredths(part.items + part.step) <= part.most) {
      const before = part.items;
      part.items = hundredths(before + part.step);
      if (fits()) continue;
      part.items = before;
      break;
    }
  }
  return {
    calls: calls(),
    of(limit) {
      const part = parts.find(({ name }) => name === limit);
      if (!part) throw new Error(`The job does not state ${limit}.`);
      return part.items;
    },
    scaled: (full) => Math.max(1, Math.floor(full * (parts.find(({ name }) => name === SCALE)?.items ?? scale))),
  };
}
