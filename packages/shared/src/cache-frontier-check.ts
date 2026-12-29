/**
 * The check behind every cached answer, for a Worker that keeps a change frontier per data center: the storefront for
 * its pages, the API for the public reads it answers directly. One Cache API object per data center holds the
 * frontier; it is read from the database at most once at a time per isolate.
 *
 * When the database is silent (no answer in time, no connection, a 5xx) the last frontier still says what was true at
 * its `sentAt`, every change known by then included. `freshFrontier` hands it back as `outage.last`, and the caller may
 * serve what `holdsUnchecked` allows. A second object per data center holds the silence itself, so that one request
 * every few seconds asks again and nobody else waits.
 */
import {
  DEPENDENCY_CACHE_RETENTION_SECONDS,
  decideCacheFrontierHit,
  isCacheDepHash,
  mergeCacheFrontier,
  type CacheFrontier,
  type CacheFrontierCheck,
  type CacheFrontierDelta,
  type CacheFrontierEntry,
  type CacheFrontierStill,
} from "./cache-frontier";

/**
 * Δ, the strict bound: a direct public API read, a page request carrying `_sv`
 * (its visitor's own write), a buyer shell, a joined render and a slow-path
 * check are fresh only within it. A frontier older than Δ/2 is refreshed in
 * the background.
 */
export const CACHE_FRONTIER_DELTA_MS = 1_000;
/** Nobody waits longer for a check: the database then counts as silent. */
export const CACHE_FRONTIER_TIMEOUT_MS = 1_500;
/** The check itself may take this long: a late answer ends the silence for whoever comes next. */
export const CACHE_FRONTIER_ABANDON_MS = 5_000;
/**
 * How long past the last check that was answered an answer may still be served while the database is silent. A repair
 * or a restart fits in it; a price nobody could confirm for longer is not shown.
 */
export const UNCHECKED_MAX_MS = 10 * 60_000;
/** While the database is silent, one location asks it again this often: soon after a first failure, then seldom. */
const RETRY_FIRST_MS = 1_000;
const RETRY_MS = 5_000;
/** A silence nobody asked about for this long may be over: the next visitor waits for the check again. */
const SILENCE_RECENT_MS = 15_000;
/** Delta pages one refresh reads before it gives up on catching up. */
const MAX_REFRESH_ROUNDS = 4;

/** The store is closed and nothing here proves a stored page: the closed page is the only true answer. */
export class StoreClosedError extends Error {}
/** The check was answered, and the answer proves nothing (a wrong key, a missing clock): no silence, so nothing is served on trust. */
export class CheckRefusedError extends Error {}

export interface CacheFrontierClient {
  /** `held`: a closed store's answer this data center has, and when its database was read. */
  delta(since: number | null, held?: { apiVersion: string; readAt: number } | null): Promise<CacheFrontierDelta | CacheFrontierStill>;
  check(s0: number, depHashes: readonly string[]): Promise<CacheFrontierCheck>;
}

export const isClock = (value: unknown): value is number =>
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

async function readStoredCacheFrontier(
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
  client: Pick<CacheFrontierClient, "delta">,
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

/** The stored frontier of a data center; a failed lookup is none. */
export async function storedFrontier(watch: Pick<FrontierWatch, "cache" | "key">): Promise<CacheFrontier | null> {
  try {
    return await readStoredCacheFrontier(watch.cache, watch.key);
  } catch {
    return null;
  }
}

/** The frontier of one data center and what asks for a newer one. */
export interface FrontierWatch {
  readonly cache: Pick<Cache, "match" | "put">;
  /** Cache API key of the frontier: one per store address and Worker version. */
  readonly key: string;
  readonly client: Pick<CacheFrontierClient, "delta">;
  waitUntil(promise: Promise<unknown>): void;
  readonly now?: () => number;
}

/** A database that does not answer: when the last check without an answer began, and how many failed in a row. */
interface Silence {
  readonly at: number;
  readonly failures: number;
  readonly since: number;
}

/** What this isolate knows of each silent database, and what it answered meanwhile. */
const silences = new Map<string, { silence: Silence; unchecked: number; refused: number }>();
const silenceKey = (key: string) => `${key}/silence`;

async function readStoredSilence(watch: FrontierWatch): Promise<Silence | undefined> {
  return (await (await watch.cache.match(silenceKey(watch.key)))?.json()) as Silence | undefined;
}

/** The silence that began after `frontier` was read, as this isolate or its data center knows it. */
async function readSilence(watch: FrontierWatch, frontier: CacheFrontier | null): Promise<Silence | null> {
  const own = silences.get(watch.key)?.silence ?? null;
  const stored = await readStoredSilence(watch).catch(() => undefined);
  // The data center's newer word counts here too, answers given meanwhile included.
  if (stored && isClock(stored.at) && isClock(stored.failures) && isClock(stored.since) && stored.at > (own?.at ?? -1)) remember(watch.key, stored);
  const latest = silences.get(watch.key)?.silence;
  return latest && latest.at > (frontier?.sentAt ?? -1) ? latest : null;
}

function remember(key: string, silence: Silence): void {
  silences.set(key, { unchecked: 0, refused: 0, ...silences.get(key), silence });
}

/** Test hook: a new isolate has no check in flight and knows of no silence. */
export function forgetChecks(): void {
  silences.clear();
  inFlight.clear();
}

function noteSilence(watch: FrontierWatch, silence: Silence): void {
  remember(watch.key, silence);
  const put = async () => watch.cache.put(silenceKey(watch.key), new Response(JSON.stringify(silence), {
    headers: { "Content-Type": "application/json", "Cache-Control": `public, max-age=${UNCHECKED_MAX_MS / 1000}` },
  }));
  watch.waitUntil(put().catch(() => undefined));
}

/** One log line for each failed check and one for the end: the counts say what buyers got. */
function logSilence(watch: FrontierWatch, what: string): void {
  const known = silences.get(watch.key);
  if (!known) return;
  const seconds = Math.round(((watch.now ?? Date.now)() - known.silence.since) / 1000);
  console.warn(`[CacheFrontier] ${what} seconds=${seconds} failed=${known.silence.failures} unchecked=${known.unchecked} refused=${known.refused}`);
}

/** Counts an answer given while the database was silent: served `unchecked`, or `refused` for want of one. */
export function countSilentAnswer(watch: Pick<FrontierWatch, "key">, kind: "unchecked" | "refused"): void {
  const known = silences.get(watch.key);
  if (known) known[kind] += 1;
}

const isDue = (silence: Silence, now: number) => now < silence.at || now - silence.at >= (silence.failures < 2 ? RETRY_FIRST_MS : RETRY_MS);

/**
 * One refresh of this data center's frontier per isolate at a time, stored once by the request that started it.
 * `known` is the silence it may end; its failure is noted when nobody would wait longer, whoever still waits.
 */
function refreshOnce(watch: FrontierWatch, stored: CacheFrontier | null, known: Silence | null): Flight<CacheFrontier | null> {
  const now = watch.now ?? Date.now;
  return singleFlight(`frontier:${watch.key}`, async () => {
    const at = now();
    // Taken at the start: the rest of the data center does not ask while this check runs.
    if (known) noteSilence(watch, { ...known, at });
    const failed = () => {
      noteSilence(watch, { at, failures: (known?.failures ?? 0) + 1, since: known?.since ?? at });
      logSilence(watch, "the database does not answer");
    };
    let late: ReturnType<typeof setTimeout> | undefined = setTimeout(() => { late = undefined; failed(); }, CACHE_FRONTIER_TIMEOUT_MS);
    try {
      const next = await refreshCacheFrontier(stored, watch.client, now);
      logSilence(watch, "the database answers again");
      silences.delete(watch.key);
      return next;
    } catch (error) {
      if (late !== undefined && isSilence(error)) failed();
      throw error;
    } finally {
      clearTimeout(late);
    }
  }, {
    now,
    waitUntil: (work) => watch.waitUntil(work),
    maxWaitMs: CACHE_FRONTIER_TIMEOUT_MS,
    onDone: (next) => next ? storeCacheFrontier(watch.cache, watch.key, next) : undefined,
  });
}

/** Whether a failed check means that the database is silent, rather than an answer that proves nothing. */
function isSilence(error: unknown): boolean {
  return !(error instanceof StoreClosedError) && !(error instanceof CheckRefusedError);
}

export interface FrontierState {
  /** Fresh enough to validate a hit now; null when the check proved nothing. */
  readonly frontier: CacheFrontier | null;
  /** How long this request waited for a check; null when it waited for none. */
  readonly waitedMs: number | null;
  readonly closed: boolean;
  /** The database is silent. `last`: what was true at `last.sentAt`, when this data center knows it. */
  readonly outage: { readonly last: CacheFrontier | null } | null;
}

/**
 * The data center's frontier, fresh enough to validate a hit now (stale-while-revalidate): refreshed (blocking) when
 * missing, older than `maxAgeMs`, or behind the request's `seenSeq`; refreshed ahead in the background once it is older
 * than Δ/2. At most one refresh runs per isolate; a request whose `seenSeq` is newer than the refresh it joined (the
 * write it saw may postdate that refresh's start) asks for one more.
 *
 * While the database is silent nobody waits for it, except the one request whose turn it is to ask again and that
 * could not be answered from `last` (`servable`), or that comes long after the last failure.
 */
export async function freshFrontier(watch: FrontierWatch, options: {
  readonly stored: Promise<CacheFrontier | null>;
  readonly maxAgeMs: number;
  readonly seenSeq?: number | null;
  servable?(last: CacheFrontier): boolean;
}): Promise<FrontierState> {
  const now = watch.now ?? Date.now;
  const { maxAgeMs, seenSeq = null } = options;
  const stored = await options.stored;
  const started = now();
  if (isCacheFrontierFresh(stored, started, seenSeq, stored?.frozen ? CACHE_FRONTIER_DELTA_MS : maxAgeMs)) {
    if (started - stored.sentAt > CACHE_FRONTIER_DELTA_MS / 2) {
      const known = silences.has(watch.key) ? await readSilence(watch, stored) : null;
      if (!known || isDue(known, started)) refreshOnce(watch, stored, known);
    }
    return { frontier: stored, waitedMs: null, closed: false, outage: null };
  }
  const known = await readSilence(watch, stored);
  if (known) {
    const due = isDue(known, started);
    const answered = started - known.at <= SILENCE_RECENT_MS && stored !== null && options.servable?.(stored) === true;
    if (due && answered) refreshOnce(watch, stored, known);
    if (!due || answered) return { frontier: null, waitedMs: null, closed: false, outage: { last: stored } };
  }
  try {
    let flight = refreshOnce(watch, stored, known);
    let next = await flight.wait();
    if (next && !flight.created && seenSeq !== null && next.S < seenSeq) {
      flight = refreshOnce(watch, next, null);
      next = await flight.wait();
    }
    const finished = now();
    // A `seenSeq` still ahead of a fresh frontier names no commit yet: ignore it.
    return { frontier: next && isCacheFrontierFresh(next, finished, null, maxAgeMs) ? next : null, waitedMs: finished - started, closed: false, outage: null };
  } catch (error) {
    return {
      frontier: null, waitedMs: now() - started, closed: error instanceof StoreClosedError,
      outage: isSilence(error) ? { last: stored } : null,
    };
  }
}

/**
 * Whether the database has answered a check that began at `since` or later. Asks it when nobody did, unless it was
 * silent a moment ago.
 */
export async function databaseAnswers(watch: FrontierWatch, since: number): Promise<boolean> {
  const stored = await storedFrontier(watch);
  if (stored && stored.sentAt >= since) return true;
  const known = await readSilence(watch, stored);
  if (known && !isDue(known, (watch.now ?? Date.now)())) return false;
  return refreshOnce(watch, stored, known).wait().then(() => true, (error: unknown) => !isSilence(error));
}

/** Whether more than one check in a row found the database silent, and it still is: then nothing new can be read. */
export async function databaseIsSilent(watch: FrontierWatch, stored: CacheFrontier | null): Promise<boolean> {
  const now = (watch.now ?? Date.now)();
  if (isCacheFrontierFresh(stored, now, null)) return false;
  const known = await readSilence(watch, stored);
  return known !== null && known.failures > 1 && !(await databaseAnswers(watch, now));
}

/**
 * Whether an answer may be served while the database is silent: the last check that was answered is at most
 * `UNCHECKED_MAX_MS` old, it proved this very answer, and no scheduled change has come due since. An order by
 * popularity past its age stands, as for a closed store: nothing can make a newer one.
 */
export function holdsUnchecked(entry: CacheFrontierEntry, last: CacheFrontier, now: number): boolean {
  return now >= last.sentAt && now - last.sentAt <= UNCHECKED_MAX_MS && decideCacheFrontierHit(entry, last, now, true) === "serve";
}

/** What the logs and we ourselves read in `X-Cache-Status` of an answer served unchecked. */
export function uncheckedStatus(last: CacheFrontier, now: number): string {
  return `STALE; checked=${Math.round((now - last.sentAt) / 1000)}s-ago`;
}

/** How long new work may take before its caller asks whether the database is there at all. */
export const SILENCE_PATIENCE_MS = 2_500;

/**
 * The result of work that reads the database, or null once it has taken `patienceMs` and the database answers no
 * check that began after it. A slow answer of a database that does answer is waited for.
 */
export async function unlessSilent<T>(work: Promise<T>, watch: FrontierWatch, patienceMs: number = SILENCE_PATIENCE_MS): Promise<T | null> {
  const now = watch.now ?? Date.now;
  const done = work.then((value) => ({ value }));
  for (let since = now(); ; since = now()) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const patience = new Promise<true>((resolve) => { timer = setTimeout(() => resolve(true), patienceMs); });
    const first = await Promise.race([done, patience]).finally(() => clearTimeout(timer));
    const answer = first === true ? await Promise.race([done, databaseAnswers(watch, since)]) : first;
    if (typeof answer === "object") return answer.value;
    if (!answer) {
      done.catch(() => undefined);
      return null;
    }
  }
}
