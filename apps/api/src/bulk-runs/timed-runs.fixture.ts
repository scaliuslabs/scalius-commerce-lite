// What a timed run promises, on any database: a run with a set time
// (`lease_until`) waits for it, then runs once however late its drain, with
// two drains at once or after a drain that died. The claim and the drain are
// the real ones; a job's step is the test's.
import { eq, sql } from "drizzle-orm";
import { expect, it, vi } from "vitest";
import type { Database } from "@scalius/database/client";
import { APP_JOB_RUN_KIND, bulkRuns } from "@scalius/database/schema";
import type { AppJobRuntime } from "../plugins/jobs";
import { BULK_RUN_MAX_STALLS, dueBulkRunProbes } from "./due";
import { drainBulkRuns } from "./engine";

const step = vi.hoisted(() => ({ ran: [] as string[], dies: false }));
vi.mock("../plugins/jobs", () => ({
  advanceAppJob: async (db: Database, id: string) => {
    step.ran.push(id);
    if (step.dies) throw new Error("invocation killed");
    await db.update(bulkRuns).set({ status: "done", leaseUntil: null, stalls: 0 }).where(eq(bulkRuns.id, id));
    return db.select().from(bulkRuns).where(eq(bulkRuns.id, id)).get();
  },
}));

const HOUR = 3_600;
const now = () => Math.floor(Date.now() / 1000);

/** `open` answers a fresh store as `connections` clients of it: one a drain, as Worker invocations have. */
export function timedRunTests(open: (connections: number) => Promise<Database[]>): void {
  /** One job a call: `at` null is due since `madeAt`. */
  const job = (id: string, at: number | null, madeAt = now()) => ({
    id, kind: APP_JOB_RUN_KIND, operationKey: `app:acme.mail:remind:${id}`, requestHash: "h",
    input: JSON.stringify({ pluginId: "acme.mail", name: "remind", input: null }), leaseUntil: at, createdAt: new Date(madeAt * 1000),
  });
  const setup = async (...jobs: ReturnType<typeof job>[]) => (await clients(1, ...jobs))[0]!;
  const clients = async (connections: number, ...jobs: ReturnType<typeof job>[]) => {
    const all = await open(connections);
    const db = all[0]!;
    step.ran.length = 0;
    step.dies = false;
    await db.insert(bulkRuns).values(jobs as never);
    return all;
  };
  const drain = async (db: Database) => {
    const before = step.ran.length;
    await drainBulkRuns(db, 20, {} as AppJobRuntime);
    return step.ran.slice(before);
  };
  const due = async (db: Database) => (await Promise.all(dueBulkRunProbes(db).map(async (probe) => probe))).flat().length > 0;
  const setTime = (db: Database, id: string, at: number) => db.update(bulkRuns).set({ leaseUntil: at }).where(eq(bulkRuns.id, id));
  const row = (db: Database, id: string) => db.select({ status: bulkRuns.status, errorCode: bulkRuns.errorCode, leaseUntil: bulkRuns.leaseUntil }).from(bulkRuns).where(eq(bulkRuns.id, id)).get();

  it("waits for its time, then runs once however late", async () => {
    const db = await setup(job("bulk_later", now() + 3 * HOUR));
    expect(await due(db)).toBe(false);
    expect(await drain(db)).toEqual([]);
    await setTime(db, "bulk_later", now() - 5 * HOUR);
    expect(await due(db)).toBe(true);
    expect(await drain(db)).toEqual(["bulk_later"]);
    expect(await due(db)).toBe(false);
    expect(await drain(db)).toEqual([]);
  });

  it("runs once with several drains at the same moment", async () => {
    const drains = await clients(4, job("bulk_shared", now() - 1));
    // A busy database may refuse a drain; the next one finds what is left.
    await Promise.allSettled(drains.map((db) => drainBulkRuns(db, 20, {} as AppJobRuntime)));
    expect(step.ran.length).toBeLessThanOrEqual(1);
    await drain(drains[0]!);
    expect(step.ran).toEqual(["bulk_shared"]);
  });

  it("runs again after a drain that died, never beside it, and gives up on one that always dies", async () => {
    const db = await setup(job("bulk_dies", now() - HOUR), job("bulk_behind", now() - 1));
    step.dies = true;
    for (let death = 1; death <= BULK_RUN_MAX_STALLS; death += 1) {
      await expect(drainBulkRuns(db, 20, {} as AppJobRuntime)).rejects.toThrow("invocation killed");
      expect(step.ran.filter((id) => id === "bulk_dies")).toHaveLength(death);
      expect(Number((await row(db, "bulk_dies"))!.leaseUntil)).toBeGreaterThan(now());
      if (death === 1) {
        // Its lease holds: another drain takes the next run, not this one.
        step.dies = false;
        expect(await drain(db)).toEqual(["bulk_behind"]);
        step.dies = true;
      }
      await setTime(db, "bulk_dies", now() - 1);
    }
    step.dies = false;
    expect(await drain(db)).toEqual([]);
    expect(await row(db, "bulk_dies")).toMatchObject({ status: "failed", errorCode: "job_step_failed", leaseUntil: null });
  });

  it("takes the run that has been due longest, past any number that wait", async () => {
    const waiting = Array.from({ length: 90 }, (_, index) => job(`bulk_wait_${index}`, now() + HOUR + index, now() - 9 * HOUR));
    const db = await setup(job("bulk_new", null, now() - 10), job("bulk_waited", now() - 60, now() - 9 * HOUR), job("bulk_old", null, now() - 2 * HOUR));
    // Made long before the due ones, so an order by age alone would walk past them all.
    for (let start = 0; start < waiting.length; start += 5) await db.insert(bulkRuns).values(waiting.slice(start, start + 5) as never);
    expect(await drain(db)).toEqual(["bulk_old", "bulk_waited", "bulk_new"]);
    expect(Number((await db.select({ n: sql<number>`count(*)` }).from(bulkRuns).where(eq(bulkRuns.status, "running")).get())!.n)).toBe(waiting.length);
  });
}
