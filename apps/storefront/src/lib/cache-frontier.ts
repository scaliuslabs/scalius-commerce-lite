import {
  CACHE_FRONTIER_CHECK_MAX_DEPS,
  DEPENDENCY_CACHE_RETENTION_SECONDS,
  CACHE_FRONTIER_CHECK_PATH,
  CACHE_FRONTIER_KEPT_AT_PARAM,
  CACHE_FRONTIER_KEPT_PARAM,
  CACHE_FRONTIER_KEY_HEADER,
  CACHE_FRONTIER_PATH,
  isCacheDepHash,
  mergeCacheFrontier,
  type CacheFrontier,
  type CacheFrontierCheck,
  type CacheFrontierDelta,
  type CacheFrontierStill,
} from "@scalius/shared/cache-frontier";

/**
 * The storefront's per-data-center change frontier (CACHE-DESIGN §6.7): the
 * dependency hashes changed recently. A page hit is validated against it
 * while it is at most `CACHE_FRONTIER_STALE_MS` old (Δ for a strict request);
 * one older than Δ/2 is refreshed in the background. One Cache API object per
 * data center, build and Worker version; refreshed from the API over the
 * service binding.
 */

/**
 * Δ, the strict bound: a request carrying `_sv` (its visitor's own write), a
 * buyer shell, a joined render and a slow-path check are fresh only within it.
 * A frontier older than Δ/2 is refreshed in the background.
 */
export const CACHE_FRONTIER_DELTA_MS = 1_000;
/**
 * The stale-while-revalidate bound (owner decision, 2026-12-14): any other
 * public page hit may be validated against a frontier up to this old while a
 * background refresh brings it current, so a quiet store's first view after a
 * pause does not wait on the API. A page served at t reflects every write
 * acknowledged before t - 15 s; older or missing, the refresh blocks.
 */
export const CACHE_FRONTIER_STALE_MS = 15_000;
/** A frontier call that takes longer fails the hit (the page renders live). */
export const CACHE_FRONTIER_TIMEOUT_MS = 1_500;
/** Delta pages one refresh reads before it gives up on catching up. */
const MAX_REFRESH_ROUNDS = 4;

/** The store is closed and nothing here proves a stored page: the closed page is the only true answer. */
export class StoreClosedError extends Error {}

export interface CacheFrontierClient {
  /** `held`: a closed store's answer this data center has, and when its database was read. */
  delta(since: number | null, held?: { apiVersion: string; readAt: number } | null): Promise<CacheFrontierDelta | CacheFrontierStill>;
  check(s0: number, depHashes: readonly string[]): Promise<CacheFrontierCheck>;
}

export function cacheFrontierKey(origin: string, buildId: string, workerVersion: string): string {
  return `${origin}/__scalius/frontier/${encodeURIComponent(buildId)}/${encodeURIComponent(workerVersion)}`;
}

const isClock = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

function parseChanges(value: unknown): Array<readonly [string, number]> | null {
  if (!Array.isArray(value)) return null;
  const changes: Array<readonly [string, number]> = [];
  for (const item of value) {
    if (!Array.isArray(item) || item.length !== 2 || !isCacheDepHash(item[0]) || !isClock(item[1])) return null;
    changes.push([item[0], item[1]]);
  }
  return changes;
}

export function parseCacheFrontierDelta(value: unknown): CacheFrontierDelta | null {
  const data = value as Partial<Record<keyof CacheFrontierDelta, unknown>> | null;
  if (!data || typeof data.apiVersion !== "string" || !data.apiVersion || !isClock(data.S) || !isClock(data.horizon) || !isClock(data.floor) || !isClock(data.clock)) return null;
  const changes = parseChanges(data.changes);
  return changes ? { apiVersion: data.apiVersion, S: data.S, horizon: data.horizon, floor: data.floor, clock: data.clock, changes, ...(data.frozen === true ? { frozen: true } : {}) } : null;
}

export function serializeCacheFrontier(frontier: CacheFrontier): string {
  return JSON.stringify({
    apiVersion: frontier.apiVersion,
    sentAt: frontier.sentAt,
    S: frontier.S,
    horizon: frontier.horizon,
    floor: frontier.floor,
    changes: [...frontier.changes],
    frozen: frontier.frozen,
  });
}

export function parseCacheFrontier(text: string): CacheFrontier | null {
  let data: Record<string, unknown>;
  try {
    data = JSON.parse(text) as Record<string, unknown>;
  } catch {
    return null;
  }
  if (!data || typeof data.apiVersion !== "string" || !data.apiVersion || !isClock(data.sentAt) || !isClock(data.S) || !isClock(data.horizon) || !isClock(data.floor)) return null;
  const changes = parseChanges(data.changes);
  if (!changes) return null;
  const frozen = data.frozen as { pages?: unknown; readAt?: unknown } | undefined;
  return {
    apiVersion: data.apiVersion, sentAt: data.sentAt, S: data.S, horizon: data.horizon, floor: data.floor, changes: new Map(changes),
    ...(frozen ? { frozen: { pages: typeof frozen.pages === "string" ? frozen.pages : null, readAt: isClock(frozen.readAt) ? frozen.readAt : 0 } } : {}),
  };
}

export async function readStoredCacheFrontier(
  cache: Pick<Cache, "match">,
  key: string,
): Promise<CacheFrontier | null> {
  const stored = await cache.match(key);
  return stored ? parseCacheFrontier(await stored.text()) : null;
}

export function storeCacheFrontier(
  cache: Pick<Cache, "put">,
  key: string,
  frontier: CacheFrontier,
): Promise<void> {
  return cache.put(key, new Response(serializeCacheFrontier(frontier), {
    headers: {
      "Content-Type": "application/json",
      "Cache-Control": `public, max-age=${DEPENDENCY_CACHE_RETENTION_SECONDS}`,
    },
  }));
}

/**
 * `old` brought up to the store clock. `sentAt` is taken before the first
 * call, so `S` covers every commit acknowledged before it; a refresh that
 * could not catch up (every page capped) fails closed: its `S` cannot prove
 * the merchant's observed write is included.
 */
export async function refreshCacheFrontier(
  old: CacheFrontier | null,
  client: CacheFrontierClient,
  now: () => number = Date.now,
): Promise<CacheFrontier | null> {
  const sentAt = now();
  let frontier = old;
  for (let round = 0; round < MAX_REFRESH_ROUNDS; round += 1) {
    const delta = await client.delta(frontier?.S ?? null, frontier?.frozen ? { apiVersion: frontier.apiVersion, readAt: frontier.frozen.readAt } : null);
    if ("stillFrozen" in delta) {
      if (!frontier?.frozen || frontier.apiVersion !== delta.stillFrozen) throw new StoreClosedError();
      return { ...frontier, sentAt };
    }
    frontier = mergeCacheFrontier(frontier, delta, sentAt);
    if (delta.S >= delta.clock) return frontier;
  }
  return null;
}

/**
 * Work in flight in this isolate, by key: one frontier refresh per frontier
 * and one slow-path check per stored entry, so N concurrent requests cost one
 * API call and one D1 read, not N.
 *
 * The work belongs to the request that started it, and Workers drops a
 * request's work when its visitor leaves: its promise then never settles.
 * So the work is always given to that request's `waitUntil`, no caller waits
 * past `maxWaitMs` from the work's start, and work older than that is
 * replaced, never joined.
 */
const inFlight = new Map<string, { promise: Promise<unknown>; startedAt: number }>();

export interface Flight<T> {
  /** The answer; rejects once the work is `maxWaitMs` old. The work itself goes on. */
  wait(): Promise<T>;
  /** False when the caller joined work another request started. */
  readonly created: boolean;
  /** When the work started (a joiner's proof is only as fresh as that). */
  readonly startedAt: number;
}

export interface FlightOptions<T> {
  /** The starting request's `waitUntil`: the work outlives its visitor. */
  waitUntil(promise: Promise<unknown>): void;
  maxWaitMs: number;
  now: () => number;
  /** Runs once with the answer, kept alive with the work; callers do not wait for it. */
  onDone?(value: T): Promise<unknown> | undefined;
}

export function singleFlight<T>(key: string, start: () => Promise<T>, options: FlightOptions<T>): Flight<T> {
  const { now, maxWaitMs } = options;
  let work = inFlight.get(key) as { promise: Promise<T>; startedAt: number } | undefined;
  const created = !work || now() - work.startedAt > maxWaitMs;
  if (!work || created) {
    const started = { startedAt: now(), promise: (async () => start())().finally(() => {
      if (inFlight.get(key) === started) inFlight.delete(key);
    }) };
    work = started;
    inFlight.set(key, started);
    options.waitUntil(started.promise.then((value) => options.onDone?.(value)).catch(() => undefined));
  }
  const { promise, startedAt } = work;
  return {
    created,
    startedAt,
    async wait() {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const deadline = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("shared work timed out")), maxWaitMs - (now() - startedAt));
      });
      try {
        return await Promise.race([promise, deadline]);
      } finally {
        clearTimeout(timer);
      }
    },
  };
}

/**
 * Whether a stored frontier may validate a hit at `now` for a request that
 * saw `seenSeq` and accepts a frontier up to `maxAgeMs` old.
 */
export function isCacheFrontierFresh(
  frontier: CacheFrontier | null,
  now: number,
  seenSeq: number | null,
  maxAgeMs: number = CACHE_FRONTIER_DELTA_MS,
): frontier is CacheFrontier {
  return frontier !== null
    && now >= frontier.sentAt
    && now - frontier.sentAt <= maxAgeMs
    && (seenSeq === null || frontier.S >= seenSeq);
}

/**
 * The frontier API over the storefront's service binding, authenticated with
 * the frontier key (HKDF of SCALIUS_SECRET). Any failure throws: the caller
 * renders instead of serving an entry it cannot prove fresh.
 */
export function createCacheFrontierClient(
  fetcher: (request: Request) => Promise<Response>,
  origin: string,
  frontierKey: () => Promise<string>,
): CacheFrontierClient {
  async function call(path: string, init: RequestInit): Promise<unknown> {
    const headers = new Headers(init.headers);
    headers.set(CACHE_FRONTIER_KEY_HEADER, await frontierKey());
    const response = await fetcher(new Request(`${origin}${path}`, {
      ...init,
      headers,
      signal: AbortSignal.timeout(CACHE_FRONTIER_TIMEOUT_MS),
    }));
    const answer = response.ok || response.status === 503 ? await response.json().catch(() => null) as { data?: Partial<CacheFrontierStill> } | null : null;
    if (!response.ok && typeof answer?.data?.stillFrozen !== "string") {
      if (!answer) await response.body?.cancel().catch(() => undefined);
      throw new Error(`frontier ${response.status}`);
    }
    return answer?.data;
  }
  return {
    async delta(since, held) {
      const query = since === null ? "" : `?since=${since}${held ? `&${CACHE_FRONTIER_KEPT_PARAM}=${encodeURIComponent(held.apiVersion)}&${CACHE_FRONTIER_KEPT_AT_PARAM}=${held.readAt}` : ""}`;
      const data = await call(`${CACHE_FRONTIER_PATH}${query}`, { method: "GET" }) as Partial<CacheFrontierStill> | null;
      if (typeof data?.stillFrozen === "string") return { stillFrozen: data.stillFrozen };
      const delta = parseCacheFrontierDelta(data);
      if (!delta) throw new Error("frontier answer malformed");
      return delta;
    },
    async check(s0, depHashes) {
      const chunks: string[][] = depHashes.length === 0 ? [[]] : [];
      for (let index = 0; index < depHashes.length; index += CACHE_FRONTIER_CHECK_MAX_DEPS) {
        chunks.push(depHashes.slice(index, index + CACHE_FRONTIER_CHECK_MAX_DEPS));
      }
      const answers = await Promise.all(chunks.map(async (deps) => {
        const data = await call(CACHE_FRONTIER_CHECK_PATH, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ s0, deps }),
        }) as Partial<CacheFrontierCheck> | null;
        if (!data || typeof data.apiVersion !== "string" || !data.apiVersion || !isClock(data.S) || !isClock(data.floor) || typeof data.changed !== "boolean") {
          throw new Error("frontier check malformed");
        }
        return data as CacheFrontierCheck;
      }));
      if (answers.some((answer) => answer.apiVersion !== answers[0]!.apiVersion)) {
        throw new Error("frontier check crossed API versions");
      }
      // Every chunk read its own clock: the smallest S holds for all of them.
      return {
        apiVersion: answers[0]!.apiVersion,
        S: Math.min(...answers.map((answer) => answer.S)),
        floor: Math.max(...answers.map((answer) => answer.floor)),
        changed: answers.some((answer) => answer.changed),
      };
    },
  };
}
