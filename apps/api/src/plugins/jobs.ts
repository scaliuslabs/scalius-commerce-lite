// App background jobs (`ctx.jobs`, @scalius/shared/plugins/jobs): long
// admin actions an app runs one step at a time on the bulk-run machinery
// (packages/database/src/schema/bulk-runs.ts, kind `app.job`). The row holds
// the job: `input` is `{ pluginId, name, input }`, `cursor` the state the
// last step returned, `chunks` the steps committed, `processed`/`total` the
// progress the app reports and `results.message` its last message.
//
// A step is one app invocation (`PluginHost.invokeJob`), bounded like any
// run. Its answer commits with a compare-and-set on the step counter it read,
// exactly like a staff chunk: a crash between steps repeats at most that
// step, never commits it twice, and a cancel in between wins. A step that
// throws, times out or answers something invalid is tried again on a later
// drain (the run's lease is held a minute), PLUGIN_JOB_STEP_ATTEMPTS times in
// all, then the job fails with `job_step_failed` or `job_invalid_step`. An
// app that is off, failed or uninstalled fails its jobs with `app_inactive`.
//
// A timed job (`at` on the start or in a step's answer) is the same row with
// its lease set to that time, which a drain takes only once it has passed;
// `results.dueAt` keeps the time until the step commits. Until then the job
// counts as waiting, not as running, and an app that is off keeps it
// (`holdTimedAppJobsStatement`) instead of failing it. An app that is on but
// cannot run here keeps it too, asked again every few minutes, all its jobs at
// once. A step can turn a running job into a waiting one, so the most an app
// may have waiting bounds the two together, at the start of either.
//
// Jobs run right after the request that started them (`ctx.jobs.start`
// schedules a drain after the response) and on the every-minute
// `bulk_run_drain`, which needs no probe of its own: an app job is a due
// bulk run. A drain without a Worker runtime (tests, scripts) skips them.
import type { Database } from "@scalius/database/client";
import { buildBatchGuard, isBatchGuardError, safeBatch } from "@scalius/database/client";
import { APP_JOB_RUN_KIND, bulkRuns, systemKv } from "@scalius/database/schema";
import { and, desc, eq, isNull, lte, sql, type SQL } from "drizzle-orm";
import { appJobDueAt, appJobKeyPrefix, appJobRowsCondition, getPluginInstallation, holdTimedAppJobsStatement, openAppJobsCondition, openAppJobsKey, postponeTimedAppJobsStatement, PLUGIN_STAFF_NOTICE_KEPT_MS, PluginError, type PluginInstallation } from "@scalius/core/modules/plugins";
import { storeLimits } from "@scalius/shared/capacity";
import {
  checkPluginJobTime,
  PLUGIN_JOB_ID_PATTERN,
  PLUGIN_JOB_INPUT_MAX_BYTES,
  PLUGIN_JOB_KEY_PATTERN,
  PLUGIN_JOB_LIST_MAX,
  PLUGIN_JOB_STEP_ATTEMPTS,
  pluginJsonBytes,
  type PluginJob,
  type PluginJobErrorCode,
} from "@scalius/shared/plugins/jobs";
import type { PluginHost, PluginHostOptions } from "./host";
import { handBack } from "../bulk-runs/due";

export type AppJobRow = typeof bulkRuns.$inferSelect;

/** What a drain needs to run app steps: the Worker env and execution context (and, in tests, the loader). */
export interface AppJobRuntime {
  env: Env;
  ctx: ExecutionContext;
  loaderFor?: PluginHostOptions["loaderFor"];
}

/** A step that failed waits this long before a drain takes the job again. */
const RETRY_AFTER_SECONDS = 60;
/** Timed jobs of an app that is on but cannot run here are looked at again after this long, together. */
const LOOK_AGAIN_SECONDS = 5 * 60;
/** Waits after a minute's limit stopped a step, each twice the last; stopped again after them (an hour), it is a failed attempt. */
const LIMITED_WAITS = 6;
/** The longest lease of a job without a set time: the last of those waits. */
const LONGEST_UNTIMED_LEASE_SECONDS = RETRY_AFTER_SECONDS * 2 ** (LIMITED_WAITS - 1);
const JOBS_RUNNING_LIMIT = "APP_JOBS_RUNNING_LIMIT";
const JOBS_OPEN_LIMIT = "APP_JOBS_OPEN_LIMIT";
const PLUGIN_JOB_NAME_PATTERN = /^[a-z][a-z0-9_]{0,47}$/u;

const nowSeconds = () => Math.floor(Date.now() / 1000);

interface StoredJobInput {
  pluginId: string;
  name: string;
  input: unknown;
}

interface StoredJobResults {
  sample: unknown[];
  failures: unknown[];
  /** The app's last step message. */
  message: string | null;
  /** Failed attempts of the next step so far. */
  attempts: number;
  /** Times on end the next step was stopped by a minute's limit. */
  limited: number;
  /** The time the next step was set for (unix seconds); null for one that runs as soon as it can. */
  dueAt: number | null;
}

function jobInputOf(row: AppJobRow): StoredJobInput {
  const parsed = JSON.parse(row.input) as Partial<StoredJobInput>;
  return { pluginId: String(parsed.pluginId ?? ""), name: String(parsed.name ?? ""), input: parsed.input ?? null };
}

function jobResultsOf(row: AppJobRow): StoredJobResults {
  try {
    const parsed = JSON.parse(row.results) as Partial<StoredJobResults>;
    return {
      sample: [],
      failures: [],
      message: typeof parsed.message === "string" ? parsed.message : null,
      attempts: typeof parsed.attempts === "number" ? parsed.attempts : 0,
      limited: typeof parsed.limited === "number" ? parsed.limited : 0,
      dueAt: typeof parsed.dueAt === "number" ? parsed.dueAt : null,
    };
  } catch {
    return { sample: [], failures: [], message: null, attempts: 0, limited: 0, dueAt: null };
  }
}

/** `created_by` of an app's job: its lists read one job's rows by it, newest first. */
const jobOwner = (pluginId: string, name: string) => `app:${pluginId}:${name}`;

const iso = (value: Date | null) => (value ? value.toISOString() : null);
const dueIso = (seconds: number | null) => (seconds === null ? null : new Date(seconds * 1000).toISOString());

/** A job as the app reads it. */
function presentPluginJob(row: AppJobRow): PluginJob {
  const { message, dueAt } = jobResultsOf(row);
  const waits = row.status === "running" && dueAt !== null;
  return {
    id: row.id,
    name: jobInputOf(row).name,
    status: waits ? "waiting" : row.status,
    progress: { done: row.processed, total: row.total },
    message,
    error: row.errorCode,
    steps: row.chunks,
    dueAt: waits ? dueIso(dueAt) : null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    finishedAt: iso(row.finishedAt),
  };
}

async function sha256(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function jobKeyOf(value: unknown): string {
  if (typeof value !== "string" || !PLUGIN_JOB_KEY_PATTERN.test(value)) throw new PluginError("jobs_invalid", "key is 8 to 200 printable characters.");
  return value;
}

/** The row key of a job started under the app's own `key`. */
const keyedOperation = (pluginId: string, name: string, key: string) => `${appJobKeyPrefix(pluginId, name)}k:${key}`;

function jobIdOf(value: unknown): string | null {
  return typeof value === "string" && PLUGIN_JOB_ID_PATTERN.test(value) ? value : null;
}

/**
 * Starts one of the app's declared jobs, or answers the job an earlier start
 * under the same `key` started (a different input under it is refused; its
 * time stands, so an event told twice moves nothing). Refuses an undeclared
 * job, an input over 16 KiB, a time over 60 days ahead and a start beyond
 * the jobs one app may have running, or in all with those that wait (counted
 * and inserted in one guarded batch).
 */
export async function startPluginJob(
  db: Database,
  pluginId: string,
  declared: readonly string[],
  nameInput: unknown,
  optionsInput: unknown,
): Promise<{ job: PluginJob; created: boolean }> {
  if (typeof nameInput !== "string" || !declared.includes(nameInput)) {
    throw new PluginError("jobs_undeclared", `Job ${String(nameInput).slice(0, 48)} is not declared in the manifest.`);
  }
  const name = nameInput;
  if (optionsInput !== undefined && optionsInput !== null && !isRecord(optionsInput)) throw new PluginError("jobs_invalid", "options is { input?, key?, at? }.");
  const options = (optionsInput ?? {}) as { input?: unknown; key?: unknown; at?: unknown };
  const extra = Object.keys(options).find((field) => field !== "input" && field !== "key" && field !== "at");
  if (extra) throw new PluginError("jobs_invalid", `Unknown option ${extra.slice(0, 32)}.`);
  const input = options.input === undefined ? null : options.input;
  const bytes = pluginJsonBytes(input);
  if (bytes === null) throw new PluginError("jobs_invalid", "input must be JSON.");
  if (bytes > PLUGIN_JOB_INPUT_MAX_BYTES) throw new PluginError("jobs_invalid", `input is at most ${PLUGIN_JOB_INPUT_MAX_BYTES / 1024} KiB of JSON.`);
  const key = options.key === undefined ? undefined : jobKeyOf(options.key);
  const time = options.at === undefined ? null : checkPluginJobTime(options.at, Date.now());
  if (time && !time.ok) throw new PluginError("jobs_invalid", time.message);
  const dueAt = time ? time.seconds : null;
  const stored: StoredJobInput = { pluginId, name, input: JSON.parse(JSON.stringify(input)) as unknown };
  const requestHash = await sha256(JSON.stringify(stored));
  const id = `job_${Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) => byte.toString(16).padStart(2, "0")).join("")}`;
  const operationKey = key !== undefined ? keyedOperation(pluginId, name, key) : `${appJobKeyPrefix(pluginId, name)}id:${id}`;

  const existing = async (): Promise<{ job: PluginJob; created: boolean } | null> => {
    const row = await db.select().from(bulkRuns).where(eq(bulkRuns.operationKey, operationKey)).get();
    if (!row) return null;
    if (row.kind !== APP_JOB_RUN_KIND || row.requestHash !== requestHash) {
      throw new PluginError("jobs_key_reused", "This key started the job with a different input.");
    }
    return { job: presentPluginJob(row), created: false };
  };
  if (key !== undefined) {
    const earlier = await existing();
    if (earlier) return earlier;
  }
  const { runningJobs, waitingJobs } = storeLimits().plugins;
  // A query brings its own brackets into `sql`; a second pair is a statement Turso refuses.
  const count = (limit: number, ...scope: SQL[]) => sql`(SELECT count(*) FROM ${
    db.select({ id: bulkRuns.id }).from(bulkRuns).where(and(openAppJobsCondition(pluginId), ...scope)).limit(limit)
  } AS open_jobs)`;
  // Only the leases a running job can have: neither read meets the jobs that wait longer, this app's or another's.
  const untimed = sql`${appJobDueAt} IS NULL`;
  const running = sql`${count(runningJobs, isNull(bulkRuns.leaseUntil), untimed)}
    + ${count(runningJobs, lte(bulkRuns.leaseUntil, nowSeconds() + LONGEST_UNTIMED_LEASE_SECONDS), untimed)}`;
  const openKey = openAppJobsKey(pluginId);
  const most = sql`CAST(${systemKv.value} AS INTEGER)`;
  const known = sql`EXISTS (SELECT 1 FROM ${systemKv} WHERE ${systemKv.key} = ${openKey})`;
  try {
    await safeBatch(db, [
      ...(dueAt === null ? [buildBatchGuard(db, sql`${running} < ${runningJobs}`, JOBS_RUNNING_LIMIT)] : []),
      // One more than it may have now (`openAppJobsKey`), counted when nothing is known or the limit is reached.
      db.insert(systemKv).values({ key: openKey, value: sql`CAST(CASE WHEN ${known} THEN 0 ELSE ${count(waitingJobs)} END + 1 AS TEXT)`, expiresAt: null })
        .onConflictDoUpdate({
          target: systemKv.key,
          set: { value: sql`CAST(CASE WHEN ${most} < ${waitingJobs} THEN ${most} ELSE ${count(waitingJobs)} END + 1 AS TEXT)` },
        }),
      buildBatchGuard(db, sql`(SELECT ${most} FROM ${systemKv} WHERE ${systemKv.key} = ${openKey}) <= ${waitingJobs}`, JOBS_OPEN_LIMIT),
      db.insert(bulkRuns).values({
        id,
        kind: APP_JOB_RUN_KIND,
        operationKey,
        requestHash,
        input: JSON.stringify(stored),
        total: 0,
        results: JSON.stringify({ sample: [], failures: [], message: null, attempts: 0, limited: 0, dueAt } satisfies StoredJobResults),
        leaseUntil: dueAt,
        createdBy: jobOwner(pluginId, name),
      }).onConflictDoNothing(),
    ] as never);
  } catch (error) {
    const tooManyRun = isBatchGuardError(error, JOBS_RUNNING_LIMIT);
    if (!tooManyRun && !isBatchGuardError(error, JOBS_OPEN_LIMIT)) throw error;
    // A start under a key that already ran answers that job, even at the limit.
    const earlier = key !== undefined ? await existing() : null;
    if (earlier) return earlier;
    throw new PluginError("jobs_limit", tooManyRun
      ? `An app runs at most ${runningJobs} jobs at once; wait for one to finish.`
      : `An app may have at most ${waitingJobs} jobs that have not ended, waiting ones (at) included; cancel one, or let one end first.`);
  }
  const row = await db.select().from(bulkRuns).where(eq(bulkRuns.operationKey, operationKey)).get();
  if (!row) throw new PluginError("internal_error", "The job could not be started.");
  if (row.id !== id) {
    // A concurrent start under the same key won the insert.
    if (row.requestHash !== requestHash) throw new PluginError("jobs_key_reused", "This key started the job with a different input.");
    return { job: presentPluginJob(row), created: false };
  }
  return { job: presentPluginJob(row), created: true };
}

/** One of the app's jobs; another app's id (or an unknown one) reads as null. */
export async function readPluginJob(db: Database, pluginId: string, idInput: unknown): Promise<PluginJob | null> {
  const id = jobIdOf(idInput);
  if (!id) return null;
  const row = await db.select().from(bulkRuns).where(and(eq(bulkRuns.id, id), appJobRowsCondition(pluginId))).get();
  return row ? presentPluginJob(row) : null;
}

/** The app's jobs (of one of its `declared` ones when `name` is given), newest first. */
export async function listPluginJobs(db: Database, pluginId: string, declared: readonly string[], optionsInput: unknown): Promise<PluginJob[]> {
  if (optionsInput !== undefined && optionsInput !== null && !isRecord(optionsInput)) throw new PluginError("jobs_invalid", "options is { name?, limit? }.");
  const options = (optionsInput ?? {}) as { name?: unknown; limit?: unknown };
  if (options.name !== undefined && (typeof options.name !== "string" || !PLUGIN_JOB_NAME_PATTERN.test(options.name))) {
    throw new PluginError("jobs_invalid", "name is a job name.");
  }
  const limit = options.limit ?? PLUGIN_JOB_LIST_MAX;
  if (typeof limit !== "number" || !Number.isInteger(limit) || limit < 1 || limit > PLUGIN_JOB_LIST_MAX) {
    throw new PluginError("jobs_invalid", `limit is 1 to ${PLUGIN_JOB_LIST_MAX}.`);
  }
  const names = options.name === undefined ? declared : [options.name as string];
  if (names.length === 0) return [];
  // The newest of each job: one index range each, never a sort of the app's whole history.
  const lists = await safeBatch(db, names.map((name) => db.select().from(bulkRuns)
    .where(and(sql`${bulkRuns.kind} = 'app.job'`, eq(bulkRuns.createdBy, jobOwner(pluginId, name))))
    .orderBy(desc(bulkRuns.createdAt), desc(bulkRuns.id))
    .limit(limit)) as never) as AppJobRow[][];
  return lists.flat()
    .sort((left, right) => right.createdAt.getTime() - left.createdAt.getTime() || (left.id < right.id ? 1 : -1))
    .slice(0, limit).map(presentPluginJob);
}

/**
 * Stops a waiting or running job (`cancelled`); a finished one is answered
 * as it is. By id, one that is not the app's is refused. By `{ name, key }`,
 * a key no job was started under answers null: nothing had to stop.
 */
export async function cancelPluginJob(db: Database, pluginId: string, which: unknown): Promise<PluginJob | null> {
  let where: SQL | undefined;
  if (isRecord(which)) {
    if (typeof which.name !== "string" || !PLUGIN_JOB_NAME_PATTERN.test(which.name)) throw new PluginError("jobs_invalid", "name is a job name.");
    where = and(eq(bulkRuns.operationKey, keyedOperation(pluginId, which.name, jobKeyOf(which.key))), eq(bulkRuns.kind, APP_JOB_RUN_KIND));
  } else {
    const id = jobIdOf(which);
    where = id ? and(eq(bulkRuns.id, id), appJobRowsCondition(pluginId)) : undefined;
    if (!where) throw new PluginError("jobs_not_found", "The job was not found.");
  }
  await db.update(bulkRuns).set({
    status: "failed",
    errorCode: "cancelled" satisfies PluginJobErrorCode,
    finishedAt: sql`unixepoch()`,
    leaseUntil: null,
    updatedAt: sql`unixepoch()`,
  }).where(and(where, eq(bulkRuns.status, "running")));
  const row = await db.select().from(bulkRuns).where(where).get();
  if (!row && isRecord(which)) return null;
  if (!row) throw new PluginError("jobs_not_found", "The job was not found.");
  return presentPluginJob(row);
}

// ─── Steps ──────────────────────────────────────────────────────────────────

async function readJob(db: Database, id: string): Promise<AppJobRow | undefined> {
  return db.select().from(bulkRuns).where(and(eq(bulkRuns.id, id), eq(bulkRuns.kind, APP_JOB_RUN_KIND))).get();
}

/** True while the job is still at the step it was read at. */
function atStep(row: AppJobRow) {
  return and(eq(bulkRuns.id, row.id), eq(bulkRuns.chunks, row.chunks), eq(bulkRuns.status, "running"));
}

async function failJob(db: Database, row: AppJobRow, code: PluginJobErrorCode): Promise<void> {
  await db.update(bulkRuns).set({
    status: "failed",
    errorCode: code,
    finishedAt: sql`unixepoch()`,
    leaseUntil: null,
    updatedAt: sql`unixepoch()`,
  }).where(and(eq(bulkRuns.id, row.id), eq(bulkRuns.status, "running")));
}

/**
 * The app cannot run the job now. A timed one waits for it with the app's
 * others: held while the app is off, else asked again in a few minutes. Any
 * other fails.
 */
async function appCannotRun(db: Database, row: AppJobRow, pluginId: string): Promise<void> {
  if (jobResultsOf(row).dueAt === null) return failJob(db, row, "app_inactive");
  await safeBatch(db, [
    postponeTimedAppJobsStatement(db, pluginId, nowSeconds() + LOOK_AGAIN_SECONDS),
    holdTimedAppJobsStatement(db, pluginId),
  ] as never);
}

/** A failed attempt of the next step: another one after a minute, or the job fails after the last. */
async function failedAttempt(db: Database, row: AppJobRow, code: PluginJobErrorCode): Promise<void> {
  const results = jobResultsOf(row);
  const attempts = results.attempts + 1;
  if (attempts >= PLUGIN_JOB_STEP_ATTEMPTS) {
    await failJob(db, row, code);
    return;
  }
  await db.update(bulkRuns).set({
    results: JSON.stringify({ ...results, attempts, limited: 0 }),
    ...handBack(nowSeconds() + RETRY_AFTER_SECONDS),
    updatedAt: sql`unixepoch()`,
  }).where(atStep(row));
}

/**
 * A minute's limit stopped the next step before it sent anything (the app's
 * runs, messages or requests a minute): the same step later, no attempt spent.
 */
async function limitedStep(db: Database, row: AppJobRow): Promise<void> {
  const results = jobResultsOf(row);
  if (results.limited >= LIMITED_WAITS) return failedAttempt(db, row, "job_step_failed");
  await db.update(bulkRuns).set({
    results: JSON.stringify({ ...results, limited: results.limited + 1 }),
    ...handBack(nowSeconds() + RETRY_AFTER_SECONDS * 2 ** results.limited),
    updatedAt: sql`unixepoch()`,
  }).where(atStep(row));
}

/** The installation that runs the job, or why none can. */
function jobRunner(installation: PluginInstallation | null, name: string): PluginInstallation | PluginJobErrorCode {
  if (!installation || installation.status !== "active") return "app_inactive";
  if (!(installation.manifest.jobs ?? []).some((job) => job.name === name)) return "job_undeclared";
  return installation;
}

/**
 * Runs up to `maxSteps` steps of one app job, those after the first while
 * there is `more` room (a drain holds its lease).
 * Returns the job as it stands; the lease is released while it still runs,
 * unless a failed step holds it for its retry.
 */
export async function advanceAppJob(db: Database, job: string | AppJobRow, maxSteps: number, runtime: AppJobRuntime, more: () => boolean = () => true): Promise<AppJobRow | undefined> {
  let row = typeof job === "string" ? await readJob(db, job) : job;
  let host: PluginHost | null = null;
  let deferred = false;
  for (let step = 0; row && row.status === "running" && step < maxSteps && (step === 0 || more()); step += 1) {
    const stored = jobInputOf(row);
    const runner = jobRunner(await getPluginInstallation(db, stored.pluginId).catch(() => null), stored.name);
    if (typeof runner === "string") {
      if (runner === "app_inactive") await appCannotRun(db, row, stored.pluginId);
      else await failJob(db, row, runner);
      deferred = true;
      row = await readJob(db, row.id);
      break;
    }
    if (!host) {
      const { PluginHost: Host } = await import("./host");
      host = new Host({ env: runtime.env, ctx: runtime.ctx, db, ...(runtime.loaderFor ? { loaderFor: runtime.loaderFor } : {}) });
    }
    let state: unknown = null;
    try {
      state = row.cursor === null ? null : JSON.parse(row.cursor) as unknown;
    } catch {
      state = null;
    }
    const outcome = await host.invokeJob(runner, { id: row.id, name: stored.name, input: stored.input, state, step: row.chunks + 1, dueAt: dueIso(jobResultsOf(row).dueAt) });
    if (!outcome.ok || !outcome.value) {
      switch (outcome.failure) {
        case "outdated":
          // Updated to the deployed build just now: the same step later, no attempt spent.
          await db.update(bulkRuns).set(handBack(nowSeconds() + RETRY_AFTER_SECONDS)).where(atStep(row));
          deferred = true;
          break;
        case "limited":
          await limitedStep(db, row);
          deferred = true;
          break;
        case "unavailable":
          if (jobResultsOf(row).dueAt !== null) {
            host.noticeStaff(runner, "jobs", {
              title: `${runner.manifest.name} is on but cannot run`,
              body: "Its reminders and other timed work wait. They go out by themselves once the store can run the app again. The app's page says why it cannot.",
              repeatMs: PLUGIN_STAFF_NOTICE_KEPT_MS,
            });
          }
          await appCannotRun(db, row, stored.pluginId);
          deferred = true;
          break;
        case "inactive":
        case "load_failed":
        case "migration_failed":
        case "settings_unreadable":
          await appCannotRun(db, row, stored.pluginId);
          deferred = true;
          break;
        case "invalid":
          await failedAttempt(db, row, "job_invalid_step");
          deferred = true;
          break;
        default:
          await failedAttempt(db, row, "job_step_failed");
          deferred = true;
      }
      row = await readJob(db, row.id);
      break;
    }
    const answer = outcome.value;
    const results = jobResultsOf(row);
    // Compare-and-set on the step read: a cancel, or another drain that
    // committed this step, leaves nothing to write (the job is read again).
    const [committed] = await db.update(bulkRuns).set({
      chunks: sql`${bulkRuns.chunks} + 1`,
      // A committed step is progress: it is no stall.
      stalls: 0,
      ...(answer.state.keep ? {} : { cursor: answer.state.value === null ? null : JSON.stringify(answer.state.value) }),
      ...(answer.progress ? { processed: answer.progress.done, total: answer.progress.total } : {}),
      results: JSON.stringify({ ...results, message: answer.message ?? results.message, attempts: 0, limited: 0, dueAt: answer.at } satisfies StoredJobResults),
      ...(answer.at === null ? {} : { leaseUntil: answer.at }),
      ...(answer.done ? { status: "done" as const, finishedAt: sql`unixepoch()`, leaseUntil: null } : {}),
      updatedAt: sql`unixepoch()`,
    }).where(atStep(row)).returning();
    row = committed ?? await readJob(db, row.id);
    if (answer.at !== null) {
      // Its lease is the next step's time: a drain takes it then.
      deferred = true;
      break;
    }
  }
  if (row?.status === "running" && !deferred) {
    // Due at once, behind the work that already is.
    await db.update(bulkRuns).set(handBack(nowSeconds())).where(and(eq(bulkRuns.id, row.id), eq(bulkRuns.status, "running")));
  }
  return row;
}

/**
 * After `ctx.jobs.start` (the bridge hands it to `waitUntil`): drains due
 * runs, so the job's first steps run at once (the minute drain continues
 * it). Never rejects.
 */
export async function drainAfterJobStart(db: Database, runtime: AppJobRuntime): Promise<void> {
  try {
    const { AFTER_RESPONSE_DRAIN_SECONDS, drainBulkRuns } = await import("../bulk-runs/engine");
    await drainBulkRuns(db, storeLimits().background.bulkRunCallsPerDrain, runtime, AFTER_RESPONSE_DRAIN_SECONDS);
  } catch (error) {
    console.warn("[plugins] job drain failed", { error: error instanceof Error ? error.name : typeof error });
  }
}
