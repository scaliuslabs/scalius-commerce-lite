/**
 * The API's reads of the dependency-validated cache (DVC) change clock.
 * Each function is one statement, so
 * the clock and the dependency rows come from one snapshot on every provider
 * (D1 and Turso run one statement atomically; PostgreSQL gives a statement
 * one snapshot under READ COMMITTED). Every statement goes through Drizzle's
 * SQLite dialect, which the PostgreSQL adapter compiles (`json_each` included).
 *
 * - `readValidationSnapshot`: the batch's one read. The clock, the
 *   pruning floor, the Platform settings row, who may answer the store's
 *   search (when a part searches), and every key of the hit entries whose seq is above the entries' smallest s0. Key lists travel as
 *   one bound JSON value, never as one parameter per key (D1's 100-parameter
 *   limit).
 * - `readFrontierDelta`: the storefront frontier.
 * - `checkHashedDependencies`: the frontier slow path; the storefront holds
 *   only key hashes, so the API hashes the rows it scans.
 * - `readCommitSeq`: the clock after an admin write.
 *
 * The clock S is the larger of `cache_clock.seq` and the newest `cache_dep`
 * seq. On D1 and Turso the clock row is raised with every change, so both
 * agree. On PostgreSQL `cache_dep` is an insert-only change log (a key may
 * have several rows until the compaction drain removes the older ones) and
 * the clock row is not written: seqs commit in order, so the newest
 * committed seq is the clock. Every reader takes a key's largest seq.
 */
import { sql } from "drizzle-orm";
import type { Database } from "@scalius/database/client";
import { SEARCH_APPS_COLUMNS, type SearchAppsRow } from "@scalius/core/integrations/search-apps";
import {
  CACHE_FRONTIER_CHECK_MAX_DEPS,
  CACHE_FRONTIER_CHECK_PATH,
  CACHE_FRONTIER_KEPT_AT_PARAM,
  CACHE_FRONTIER_KEPT_PARAM,
  CACHE_FRONTIER_KEY_HEADER,
  CACHE_FRONTIER_MAX_CHANGES,
  CACHE_FRONTIER_PATH,
  CACHE_FRONTIER_SECRET_PURPOSE,
  hashCacheDep,
  isCacheDepHash,
  type CacheFrontierCheck,
  type CacheFrontierDelta,
} from "@scalius/shared/cache-frontier";
import { CheckRefusedError, type FrontierWatch } from "@scalius/shared/cache-frontier-check";
import { DATABASE_MIGRATION_CODE, isDatabaseMigrationFrozen } from "@scalius/shared/database-migration-freeze";
import { readWorkerVersion, type WorkerVersionMetadataEnv } from "@scalius/shared/cache-generation";
import { deriveRuntimeSecret, readMasterSecret } from "@scalius/shared/runtime-secrets";
import { constantTimeEqual } from "./utils/timing-safe";

/** The Platform settings row as stored (`settings` category `platform`, key `document`). */
interface PlatformSettingsRow {
  readonly value: string;
  readonly revision: number;
}

export interface ValidationSnapshot {
  /** The clock: every commit with seq <= S is visible to any read that starts after this one. */
  readonly S: number;
  readonly floor: number;
  /** Keys of the asked set with seq > since, and their seq. */
  readonly changed: ReadonlyMap<string, number>;
  readonly platform: PlatformSettingsRow | null;
  /** Who may answer the store's search, read with the clock when a part searches (`searches`). */
  readonly searchApps: SearchAppsRow | null;
}

const textOrNull = (value: unknown): string | null => (typeof value === "string" ? value : null);
const toNumber = (value: unknown): number => (value === null || value === undefined ? 0 : Number(value));

/** Zero is a valid initial clock; a missing authority row is not. */
function authoritativeClock(value: unknown): number {
  const clock = Number(value);
  if (value === null || value === undefined || !Number.isSafeInteger(clock) || clock < 0) {
    throw new CheckRefusedError("Cache clock unavailable");
  }
  return clock;
}

/**
 * Rows of a raw `db.all` read as objects: D1 returns objects, the Turso and
 * PostgreSQL proxies may return value arrays in select-list order.
 */
async function namedRows<T extends Record<string, unknown>>(
  rows: Promise<unknown[]>,
  columns: ReadonlyArray<keyof T & string>,
): Promise<T[]> {
  return (await rows).map((row) => (Array.isArray(row)
    ? Object.fromEntries(columns.map((column, index) => [column, row[index]])) as T
    : row as T));
}

/**
 * The clock row as one source `clock` (columns `s`, `floor`): S is null
 * without the row, so a missing authority row never mints a zero proof.
 * The newest seq is a scalar subquery: SQLite answers a scalar `MAX` with one
 * index seek, but a `MAX` in a joined derived table with a full index scan
 * (every render and admin write read all of `cache_dep`).
 */
const CLOCK = sql`(
  SELECT CASE WHEN k."m" > c."seq" THEN k."m" ELSE c."seq" END AS s, COALESCE(c."floor", 0) AS floor
  FROM (SELECT (SELECT MAX("seq") FROM "cache_dep") AS m) k
  LEFT JOIN "cache_clock" c ON c."id" = 1
) clock`;

/** Change rows as (dep, seq), each key once at its largest seq, ascending. */
function latestPerKey(rows: ReadonlyArray<{ dep: unknown; seq: unknown }>): Array<readonly [string, number]> {
  const latest = new Map<string, number>();
  for (const row of rows) {
    if (row.dep === null || row.dep === undefined) continue;
    const dep = String(row.dep);
    const seq = toNumber(row.seq);
    if ((latest.get(dep) ?? -Infinity) < seq) latest.set(dep, seq);
  }
  return [...latest].sort((a, b) => a[1] - b[1] || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
}

/**
 * One statement: the clock row, the Platform settings row, and the keys of
 * `deps` changed after `since`. With no keys it is the clock read a render
 * takes its s0 from.
 */
export async function readValidationSnapshot(
  db: Database,
  deps: readonly string[],
  since: number,
  /** Whether a part of the batch searches: its render needs to know the store's search app, without a read of its own. */
  searches = false,
): Promise<ValidationSnapshot> {
  const rows = await namedRows<{ s: unknown; floor: unknown; pv: unknown; pr: unknown; dep: unknown; seq: unknown; ss?: unknown; sa?: unknown }>(db.all(sql`
    SELECT clock.s AS s, clock.floor AS floor,
      (SELECT st."value" FROM "settings" st WHERE st."category" = 'platform' AND st."key" = 'document') AS pv,
      (SELECT st."revision" FROM "settings" st WHERE st."category" = 'platform' AND st."key" = 'document') AS pr,
      d."dep" AS dep, d."seq" AS seq${searches ? sql`,
      ${SEARCH_APPS_COLUMNS.searchSettings} AS ss, ${SEARCH_APPS_COLUMNS.searchApps} AS sa` : sql``}
    FROM ${CLOCK}
    LEFT JOIN "cache_dep" d
      ON d."seq" > ${since}
      AND d."dep" IN (SELECT CAST(value AS TEXT) FROM json_each(${JSON.stringify(deps)}))
  `), ["s", "floor", "pv", "pr", "dep", "seq", ...(searches ? ["ss", "sa"] as const : [])]);
  const changed = new Map(latestPerKey(rows));
  const first = rows[0]!;
  return {
    S: authoritativeClock(first?.s),
    floor: toNumber(first.floor),
    changed,
    platform: typeof first.pv === "string" ? { value: first.pv, revision: toNumber(first.pr) } : null,
    searchApps: searches ? { searchSettings: textOrNull(first.ss), searchApps: textOrNull(first.sa) } : null,
  };
}

/**
 * The frontier answer for `since` (null: a cold frontier): every key changed
 * after the horizon, at its latest seq, up to the clock. It reads the newest
 * `limit + 1` change rows after `since`; when there are more, the oldest row
 * read sets the horizon and only rows above it are listed, so an entry from
 * before the horizon takes the slow path. A key's row is its latest change,
 * so an answer capped at an older seq could miss a key that changed again
 * later; the horizon form never does, and it always reaches the clock.
 */
export async function readFrontierDelta(
  db: Database,
  since: number | null,
  limit: number = CACHE_FRONTIER_MAX_CHANGES,
): Promise<Omit<CacheFrontierDelta, "apiVersion">> {
  const bounded = Math.max(1, Math.min(CACHE_FRONTIER_MAX_CHANGES, Math.floor(limit)));
  const rows = await namedRows<{ s: unknown; floor: unknown; dep: unknown; seq: unknown }>(db.all(sql`
    SELECT clock.s AS s, clock.floor AS floor, d."dep" AS dep, d."seq" AS seq
    FROM ${CLOCK}
    LEFT JOIN (
      SELECT "dep", "seq" FROM "cache_dep" WHERE "seq" > ${since ?? -1} ORDER BY "seq" DESC LIMIT ${bounded + 1}
    ) d ON d."seq" <= clock.s
  `), ["s", "floor", "dep", "seq"]);
  const clock = authoritativeClock(rows[0]?.s);
  const floor = toNumber(rows[0]!.floor);
  const read = rows.filter((row) => row.dep !== null && row.dep !== undefined);
  const base = Math.max(since ?? floor, floor);
  // More rows than the limit: the oldest one read is the first left out.
  const horizon = read.length > bounded
    ? Math.max(base, Math.min(...read.map((row) => toNumber(row.seq))))
    : base;
  const changes = latestPerKey(read)
    .filter(([, seq]) => seq > horizon)
    .map(([dep, seq]) => [hashCacheDep(dep), seq] as const);
  return { S: clock, horizon, floor, clock, changes };
}

/**
 * Rows one slow-path check may scan: one frontier window. An entry older than
 * that many changes is re-rendered instead. The scan is a D1 read of every
 * change since the entry's s0, whatever the entry depends on (the storefront
 * holds only key hashes, so the rows cannot be looked up by key); a render
 * reads a few hundred rows once and gives the page a fresh proof, while a
 * 20,000-row scan per stale page after a bulk write would burn small capacity's
 * 5M-rows-read day on a handful of pages.
 */
export const FRONTIER_CHECK_MAX_ROWS = CACHE_FRONTIER_MAX_CHANGES;

/**
 * The slow path of a page hit whose s0 is below its frontier's horizon: did
 * any of these hashed keys change after `s0`? Scans the keys changed since
 * `s0` (bounded) and hashes them; beyond the bound the answer is "changed".
 */
export async function checkHashedDependencies(
  db: Database,
  s0: number,
  hashes: readonly string[],
): Promise<Omit<CacheFrontierCheck, "apiVersion">> {
  const rows = await namedRows<{ s: unknown; floor: unknown; dep: unknown }>(db.all(sql`
    SELECT clock.s AS s, clock.floor AS floor, d."dep" AS dep
    FROM ${CLOCK}
    LEFT JOIN (SELECT "dep", "seq" FROM "cache_dep" WHERE "seq" > ${s0} ORDER BY "seq" LIMIT ${FRONTIER_CHECK_MAX_ROWS + 1}) d
      ON d."seq" <= clock.s
  `), ["s", "floor", "dep"]);
  const S = authoritativeClock(rows[0]?.s);
  const floor = toNumber(rows[0]!.floor);
  const scanned = rows.filter((row) => row.dep !== null && row.dep !== undefined);
  if (s0 > S || s0 < floor || scanned.length > FRONTIER_CHECK_MAX_ROWS) return { S, floor, changed: true };
  const wanted = new Set(hashes);
  return { S, floor, changed: scanned.some((row) => wanted.has(hashCacheDep(String(row.dep)))) };
}

/**
 * The API's own frontier in this data center, for the public reads it answers directly (browsers, apps, agents): their
 * hits share one check at most a second old instead of a statement each. A storefront batch never uses it. Null
 * without the Cache API or a Worker version.
 */
export function directReadWatch(
  request: Request,
  env: WorkerVersionMetadataEnv,
  cache: FrontierWatch["cache"] | null,
  db: () => Database,
  waitUntil: (promise: Promise<unknown>) => void,
): FrontierWatch | null {
  const apiVersion = readWorkerVersion(env);
  if (!cache || !apiVersion) return null;
  return {
    cache,
    key: `${new URL(request.url).origin}/__scalius/frontier/api/${encodeURIComponent(apiVersion)}`,
    client: { delta: async (since) => ({ ...(await readFrontierDelta(db(), since)), apiVersion }) },
    waitUntil,
  };
}

/** The clock now; after a committed write it is at least that write's seq. */
export async function readCommitSeq(db: Database): Promise<number> {
  const rows = await namedRows<{ s: unknown }>(db.all(sql`SELECT clock.s AS s FROM ${CLOCK}`), ["s"]);
  return authoritativeClock(rows[0]?.s);
}

/**
 * Whether the request carries the storefront's frontier key (HKDF of the
 * master secret, purpose `cache-frontier`). Fails closed without a master
 * secret. Change times are not public.
 */
export async function hasFrontierKey(request: Request, env: { SCALIUS_SECRET?: unknown }): Promise<boolean> {
  const presented = request.headers.get(CACHE_FRONTIER_KEY_HEADER);
  const master = readMasterSecret(env);
  if (!presented || !master) return false;
  return constantTimeEqual(presented, await deriveRuntimeSecret(master, CACHE_FRONTIER_SECRET_PURPOSE));
}

// ─── The frontier endpoints ─────────────────────────────────────────────────
// GET /api/v1/storefront/frontier and POST /api/v1/storefront/frontier/check:
// internal, authenticated with the storefront's frontier
// key, never cached, not part of the public contract. The Worker entry
// answers them before the Platform settings, the route families and the
// middleware chain: a quiet store's page hit blocks on this call, so it costs
// one key check and one statement.

type FrontierEnv = { SCALIUS_SECRET?: unknown; DATABASE_MIGRATION_FREEZE?: unknown; CF_VERSION_METADATA?: { timestamp?: string } } & WorkerVersionMetadataEnv;

/** While the store closes, requests that began before still write; an answer from after this long is final. */
export const FREEZE_DRAIN_MS = 60_000;
/** A closed store's database may be copied or migrated, and D1's export makes every read wait: the page does not. */
const FROZEN_READ_TIMEOUT_MS = 1_000;

/** Whether the storefront holds an answer that this version gave after the last write: then the database is not asked. */
function heldAnswerIsFinal(url: URL, env: FrontierEnv, apiVersion: string): boolean {
  // Closing the store made this version, so its age is the close's.
  const closedAt = Date.parse(env.CF_VERSION_METADATA?.timestamp ?? "");
  return url.searchParams.get(CACHE_FRONTIER_KEPT_PARAM) === apiVersion
    && Number(url.searchParams.get(CACHE_FRONTIER_KEPT_AT_PARAM)) >= closedAt + FREEZE_DRAIN_MS;
}

/** A closed store's read, or null when its database does not answer in time. */
async function readWhileFrozen<T>(read: Promise<T>): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), FROZEN_READ_TIMEOUT_MS); });
  try {
    return await Promise.race([read.catch(() => null), late]);
  } finally {
    clearTimeout(timer);
  }
}

/** Nothing was written since `apiVersion` closed the store: 200 when that is known, 503 when only the database is silent. */
const stillFrozen = (apiVersion: string, status: 200 | 503) =>
  frontierJson({ success: status === 200, code: DATABASE_MIGRATION_CODE, data: { stillFrozen: apiVersion } }, status);

const FRONTIER_HEADERS = { "Cache-Control": "private, no-store" } as const;
const frontierJson = (body: unknown, status = 200) => Response.json(body, { status, headers: FRONTIER_HEADERS });
const nonNegativeInteger = (value: unknown): number | null =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;

/** Which frontier endpoint a request is (exact method and path), else null. */
export function cacheFrontierEndpoint(method: string, pathname: string): "delta" | "check" | null {
  if (method === "GET" && pathname === CACHE_FRONTIER_PATH) return "delta";
  if (method === "POST" && pathname === CACHE_FRONTIER_CHECK_PATH) return "check";
  return null;
}

/** `GET /storefront/frontier?since=<S>`: every key changed after `since`, up to the clock. */
export async function serveCacheFrontierDelta(request: Request, env: FrontierEnv, db: () => Database): Promise<Response> {
  if (!(await hasFrontierKey(request, env))) return frontierJson({ success: false, error: "Not found" }, 404);
  const apiVersion = readWorkerVersion(env);
  if (!apiVersion) return frontierJson({ success: false, error: "Cache proof unavailable" }, 503);
  const url = new URL(request.url);
  const since = url.searchParams.has("since") ? nonNegativeInteger(Number(url.searchParams.get("since"))) : null;
  if (url.searchParams.has("since") && since === null) {
    return frontierJson({ success: false, error: "since must be a clock value" }, 400);
  }
  const limit = nonNegativeInteger(Number(url.searchParams.get("limit") ?? CACHE_FRONTIER_MAX_CHANGES)) ?? CACHE_FRONTIER_MAX_CHANGES;
  if (!isDatabaseMigrationFrozen(env)) {
    const delta = await readFrontierDelta(db(), since, Math.max(1, limit));
    return frontierJson({ success: true, data: { ...delta, apiVersion } });
  }
  if (heldAnswerIsFinal(url, env, apiVersion)) return stillFrozen(apiVersion, 200);
  const delta = await readWhileFrozen(readFrontierDelta(db(), since, Math.max(1, limit)));
  return delta ? frontierJson({ success: true, data: { ...delta, apiVersion, frozen: true } }) : stillFrozen(apiVersion, 503);
}

/** `POST /storefront/frontier/check`: did any of these hashed keys change after `s0`? */
export async function serveCacheFrontierCheck(request: Request, env: FrontierEnv, db: () => Database): Promise<Response> {
  if (!(await hasFrontierKey(request, env))) return frontierJson({ success: false, error: "Not found" }, 404);
  const apiVersion = readWorkerVersion(env);
  if (!apiVersion) return frontierJson({ success: false, error: "Cache proof unavailable" }, 503);
  const input = await request.json().catch(() => null) as { s0?: unknown; deps?: unknown } | null;
  const s0 = nonNegativeInteger(input?.s0);
  const hashes = Array.isArray(input?.deps) ? input!.deps as unknown[] : null;
  if (s0 === null || !hashes || hashes.length > CACHE_FRONTIER_CHECK_MAX_DEPS || !hashes.every(isCacheDepHash)) {
    return frontierJson({ success: false, error: "Invalid frontier check" }, 400);
  }
  const check = checkHashedDependencies(db(), s0, hashes as string[]);
  const result = isDatabaseMigrationFrozen(env) ? await readWhileFrozen(check) : await check;
  if (!result) return stillFrozen(apiVersion, 503);
  return frontierJson({ success: true, data: { ...result, apiVersion } });
}
