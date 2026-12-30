import { ANSWER_CSP, applyBaselineSecurityHeaders } from "@scalius/shared/http-security";
import { readWorkerVersion, type WorkerVersionMetadataEnv } from "@scalius/shared/cache-generation";
import { DEPENDENCY_CACHE_RETENTION_SECONDS, decideCacheFrontierHit, hashCacheDep, type CacheFrontierEntry, type StorefrontBatchPartCache } from "@scalius/shared/cache-frontier";
import {
  CACHE_FRONTIER_DELTA_MS,
  countSilentAnswer,
  databaseAnswers,
  databaseIsSilent,
  freshFrontier,
  holdsUnchecked,
  storedFrontier,
  uncheckedStatus,
  unlessSilent,
  type FrontierWatch,
} from "@scalius/shared/cache-frontier-check";
import { cacheDepKind } from "@scalius/shared/cache-deps";
import type { PlatformConfig } from "@scalius/shared/platform-config";
import type { SearchAppsRow } from "@scalius/core/integrations/search-apps";
import type { Database } from "@scalius/database/client";
import { withDependencyScope, type CacheDependencies } from "@scalius/core/cache-deps";
import { platformSettingsFromRow } from "@scalius/core/modules/platform";
import { decoratePublicApiResponse, getPublicApiCachePolicy, withDvcIdentity } from "./public-cache-policy";
import { readValidationSnapshot, type ValidationSnapshot } from "./cache-frontier";
import { fetchRuntimeApiApp } from "./runtime/fetch-runtime-app";
import { runWithPublicRenderContext } from "./runtime/public-render-context";
import { isWithinRateLimit } from "./utils/rate-limit";
import { RateLimitError } from "./utils/api-error";
import { clientAddressHeaders, withoutClientAddress } from "./utils/client-ip";

/** The ids the logs name a request by: with its address (the limiter's), all a render may know of it beside its URL. */
const REQUEST_ID_HEADERS = ["cf-ray", "x-request-id"] as const;

/**
 * One anonymous public read, rendered the same way wherever it is served:
 * the runtime app (routing, validation, error mapping), then the baseline
 * security headers, then the public cache headers. Direct reads and storefront
 * batches both render through this. `runtimeEnv` is the invocation's composed env
 * (`composeApiRuntimeEnv`).
 *
 * The answer is stored for every reader, so the render sees only the URL and
 * what identifies the caller to the limiter and the logs: no website
 * (`Origin`), language or browser can shape it.
 */
export async function renderPublicRead(
  request: Request,
  runtimeEnv: Env,
  ctx: ExecutionContext,
): Promise<Response> {
  const headers = new Headers(clientAddressHeaders(request));
  for (const name of REQUEST_ID_HEADERS) {
    const value = request.headers.get(name);
    if (value !== null) headers.set(name, value);
  }
  const response = await fetchRuntimeApiApp(new Request(request.url, { method: request.method, headers }), runtimeEnv, ctx);
  const decorated = decoratePublicApiResponse(
    applyBaselineSecurityHeaders(request, response, { frameProtection: "deny", contentSecurityPolicy: ANSWER_CSP }),
  );
  return decorated;
}

/**
 * The dependency-validated key of a public read: canonical path, sorted
 * query and `__cv=<Worker version>` (the entry carries its own dependency
 * proof). The version (`CF_VERSION_METADATA`) changes on every deploy and
 * every `wrangler dev` start or reload, so an entry never outlives the code
 * that rendered it. Null when the read is not publicly cacheable or the
 * version is unknown (then nothing is cached).
 */
export function dvcReadCacheKey(request: Request, env: WorkerVersionMetadataEnv): string | null {
  const version = readWorkerVersion(env);
  if (!version) return null;
  const policy = getPublicApiCachePolicy(request);
  return policy ? withDvcIdentity(policy.canonicalUrl, version) : null;
}

/** Headers `decoratePublicApiResponse` gives every cacheable public read. */
const PUBLIC_READ_CACHE_CONTROL = "public, max-age=0, no-cache, must-revalidate";

/**
 * Only a 200 that this Worker produced (it carries the baseline security
 * headers), that the app marked cacheable and that sets no cookie is stored.
 */
export function isStorablePublicRead(response: Response): boolean {
  return response.status === 200 && isPublicReadAnswer(response);
}

/**
 * A "not found" the dependency-validated reader stores like a 200: random
 * product, category, page or article URLs then stop forcing a render each.
 * Its entry carries the keys its lookup read (a product created with that
 * slug advances them), so it is invalidated exactly as a 200 would be.
 */
export function isStorableNotFoundRead(response: Response): boolean {
  return response.status === 404 && isPublicReadAnswer(response);
}

function isPublicReadAnswer(response: Response): boolean {
  return (
    response.headers.has("X-Content-Type-Options") &&
    !response.headers.has("Set-Cookie") &&
    (response.headers.get("Cache-Control") ?? "") === PUBLIC_READ_CACHE_CONTROL
  );
}

/**
 * A stored "not found" lives at most this long: random URLs cannot pile up
 * entries that push real ones out of the data center's cache.
 */
export const NOT_FOUND_RETENTION_SECONDS = 5 * 60;
/**
 * New "not found" entries one data center stores a minute (the standard
 * limiter, per Worker version). With the retention
 * it bounds the live ones at about 600; past it a 404 is answered unstored.
 */
export const NOT_FOUND_ENTRIES_PER_MINUTE = 120;

/** Whether one more "not found" may be stored now; false without a limiter or a version (nothing then grows unbounded). */
function notFoundAdmission(env: WorkerVersionMetadataEnv): () => Promise<boolean> {
  const version = readWorkerVersion(env);
  if (!version) return async () => false;
  return () => isWithinRateLimit(env as Env, "RL_STANDARD", "not-found-entries", version, NOT_FOUND_ENTRIES_PER_MINUTE).catch(() => false);
}

/** A stored entry, answered with the headers the read was rendered with. */
function fromStoredEntry(stored: Response): Response {
  const headers = new Headers(stored.headers);
  headers.set("Cache-Control", PUBLIC_READ_CACHE_CONTROL);
  for (const name of DVC_ENTRY_HEADERS) headers.delete(name);
  return new Response(stored.body, { status: stored.status, headers });
}

/**
 * Releases a body nobody reads. Never awaited: cancelling one branch of a
 * cloned (teed) body settles only when every branch is done.
 */
function discardBody(response: Response): void {
  response.body?.cancel().catch(() => undefined);
}

/** Reads rendered at once; the rest wait (D1 allows six open connections). */
function renderSlots(maxConcurrentRenders: number) {
  let rendering = 0;
  const waiting: Array<() => void> = [];
  return async <T>(work: () => Promise<T>): Promise<T> => {
    if (rendering < maxConcurrentRenders) rendering += 1;
    else await new Promise<void>((resolve) => waiting.push(resolve));
    try {
      return await work();
    } finally {
      // A finishing render hands its slot straight to the next waiter.
      const next = waiting.shift();
      if (next) next();
      else rendering -= 1;
    }
  };
}

// ---------------------------------------------------------------------------
// Dependency-validated part cache
// ---------------------------------------------------------------------------

/** What a dependency-validated entry carries besides its body. */
export interface DvcEntryMeta {
  /** Clock value the entry is known fresh at: every commit at or below it is reflected. */
  readonly s0: number;
  /** Sorted dependency keys (`store` included). */
  readonly deps: readonly string[];
  /** Epoch ms; never served at or after it. */
  readonly validUntil: number | null;
  /** Soft-ordering bound, seconds after `renderedAt`. */
  readonly softMaxAgeSeconds: number | null;
  /** Epoch ms of the render. */
  readonly renderedAt: number;
}

export type DvcVerdict =
  | { readonly valid: true; /** s0 raised to the validation clock. */ readonly s0: number }
  | { readonly valid: false; readonly reason: "changed" | "expired" | "floor" | "soft-age" | "future"; readonly keys?: readonly string[] };

const DEPS_HEADER = "X-Scalius-Deps";
const DEP_COUNT_HEADER = "X-Scalius-Dep-Count";
const DEP_SEQ_HEADER = "X-Scalius-Dep-Seq";
const VALID_UNTIL_HEADER = "X-Scalius-Valid-Until";
const SOFT_MAX_AGE_HEADER = "X-Scalius-Soft-Max-Age";
const RENDERED_AT_HEADER = "X-Scalius-Rendered-At";
/** The answer's own headers that a stored entry keeps; any other belongs to the request that rendered it. */
const STORED_HEADERS = [
  "Content-Type",
  "Content-Language",
  "Content-Security-Policy",
  "Permissions-Policy",
  "Referrer-Policy",
  "Strict-Transport-Security",
  "X-Content-Type-Options",
  "X-Frame-Options",
  "Access-Control-Allow-Origin",
] as const;
/** Internal entry headers, never sent to a browser. */
const DVC_ENTRY_HEADERS = [DEPS_HEADER, DEP_COUNT_HEADER, DEP_SEQ_HEADER, VALID_UNTIL_HEADER, SOFT_MAX_AGE_HEADER, RENDERED_AT_HEADER] as const;
/** A key list above this does not fit a stored header comfortably: such an entry is not stored. */
const MAX_DEPS_HEADER_LENGTH = 16_384;

function optionalNumber(value: string | null): number | null | undefined {
  if (value === null || value === "") return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

/** The entry's metadata, or null when it is missing or malformed (then it is a miss). */
export function decodeDvcEntryMeta(stored: Response): DvcEntryMeta | null {
  const raw = stored.headers.get(DEPS_HEADER);
  const s0 = optionalNumber(stored.headers.get(DEP_SEQ_HEADER));
  const renderedAt = optionalNumber(stored.headers.get(RENDERED_AT_HEADER));
  const validUntil = optionalNumber(stored.headers.get(VALID_UNTIL_HEADER));
  const softMaxAgeSeconds = optionalNumber(stored.headers.get(SOFT_MAX_AGE_HEADER));
  const count = Number(stored.headers.get(DEP_COUNT_HEADER));
  if (raw === null || typeof s0 !== "number" || typeof renderedAt !== "number" || validUntil === undefined || softMaxAgeSeconds === undefined) return null;
  const deps = raw === "" ? [] : raw.split(" ");
  // A truncated or altered key list must never validate.
  if (!Number.isInteger(count) || deps.length !== count || !deps.includes("store")) return null;
  return { s0, deps, validUntil, softMaxAgeSeconds, renderedAt };
}

/** The stored form of a rendered read and its metadata. */
export function encodeDvcEntry(response: Response, meta: DvcEntryMeta, retentionSeconds = DEPENDENCY_CACHE_RETENTION_SECONDS): Response | null {
  const joined = meta.deps.join(" ");
  if (joined.length > MAX_DEPS_HEADER_LENGTH) return null;
  const headers = new Headers();
  for (const name of STORED_HEADERS) {
    const value = response.headers.get(name);
    if (value !== null) headers.set(name, value);
  }
  // This private Cache API copy has its own lifetime; the answer's own cache
  // headers are set again when it is returned.
  headers.set("Cache-Control", `public, max-age=${retentionSeconds}`);
  headers.set(DEPS_HEADER, joined);
  headers.set(DEP_COUNT_HEADER, String(meta.deps.length));
  headers.set(DEP_SEQ_HEADER, String(meta.s0));
  headers.set(RENDERED_AT_HEADER, String(meta.renderedAt));
  if (meta.validUntil !== null) headers.set(VALID_UNTIL_HEADER, String(meta.validUntil));
  if (meta.softMaxAgeSeconds !== null) headers.set(SOFT_MAX_AGE_HEADER, String(meta.softMaxAgeSeconds));
  return new Response(response.body, { status: response.status, headers });
}

/**
 * The hit rule for entries validated by one snapshot: an entry is
 * served only when no key it depends on has a seq above its s0 in the
 * snapshot, it is not at or past `validUntil`, not past its soft age, and not
 * below the pruning floor. A served entry's s0 rises to the snapshot clock.
 * The snapshot must have been read with `since <= min(s0)` over the entries.
 */
export function judgeDvcEntries(
  entries: readonly DvcEntryMeta[],
  snapshot: Pick<ValidationSnapshot, "S" | "floor" | "changed">,
  now: number,
): DvcVerdict[] {
  return entries.map((entry): DvcVerdict => {
    // Unlike a briefly cached storefront frontier, this snapshot is an
    // authoritative read. A proof ahead of it belongs to another history.
    if (entry.s0 > snapshot.S) return { valid: false, reason: "future" };
    if (entry.validUntil !== null && now >= entry.validUntil) return { valid: false, reason: "expired" };
    if (entry.softMaxAgeSeconds !== null && now - entry.renderedAt >= entry.softMaxAgeSeconds * 1000) {
      return { valid: false, reason: "soft-age" };
    }
    if (entry.s0 < snapshot.floor) return { valid: false, reason: "floor" };
    const keys = entry.deps.filter((dep) => (snapshot.changed.get(dep) ?? -Infinity) > entry.s0);
    return keys.length > 0 ? { valid: false, reason: "changed", keys } : { valid: true, s0: Math.max(entry.s0, snapshot.S) };
  });
}

/** The keys and the smallest s0 one validation statement needs for these entries. */
function validationInput(entries: readonly DvcEntryMeta[]): { deps: string[]; since: number } {
  const deps = new Set<string>();
  let since = Infinity;
  for (const entry of entries) {
    for (const dep of entry.deps) deps.add(dep);
    since = Math.min(since, entry.s0);
  }
  return { deps: [...deps], since: Number.isFinite(since) ? since : 0 };
}

/**
 * The strict validator as one function: one statement for all entries. The
 * DVC property harness drives exactly this (harness-adapters.ts).
 */
export async function validateDvcEntries(
  db: Database,
  entries: readonly DvcEntryMeta[],
  now: number,
): Promise<{ verdicts: DvcVerdict[]; snapshot: ValidationSnapshot }> {
  const { deps, since } = validationInput(entries);
  const snapshot = await readValidationSnapshot(db, deps, since);
  return { verdicts: judgeDvcEntries(entries, snapshot, now), snapshot };
}

/** The storefront's view of an entry: hashed keys only (names never leave the API). */
function batchPartCache(meta: DvcEntryMeta, status: StorefrontBatchPartCache["status"], apiVersion: string): StorefrontBatchPartCache {
  return {
    status,
    apiVersion,
    s0: meta.s0,
    deps: meta.deps.map(hashCacheDep),
    validUntil: meta.validUntil,
    softMaxAgeSeconds: meta.softMaxAgeSeconds,
    renderedAt: meta.renderedAt,
  };
}

/** `p:12 lm:3 set:4`: the key kinds of an entry, never ids (log lines). */
export function maskedDepsSummary(deps: readonly string[]): string {
  const counts = new Map<string, number>();
  for (const dep of deps) {
    const kind = cacheDepKind(dep) ?? "?";
    counts.set(kind, (counts.get(kind) ?? 0) + 1);
  }
  return [...counts.entries()].sort().map(([kind, count]) => `${kind}:${count}`).join(" ");
}

/** A render that answers what the resource is (found or not found), not a refusal or a failure. */
function isRealAnswer(status: number): boolean {
  return status === 200 || status === 404;
}

/** What a buyer pays, and where it is delivered: never answered unchecked. */
const CHECKOUT_READ_RE = /^\/api\/v1\/(?:checkout|shipping-methods|locations|address-rules)/;

export function mayAnswerUnchecked(request: Request): boolean {
  return !CHECKOUT_READ_RE.test(new URL(request.url).pathname);
}

/** The refusal of a client past its read budget, or null: it was charged and the read may go on. */
async function refusalOf(request: Request, env: Env): Promise<Response | null> {
  const { chargePublicRead } = await import("./middleware/request-limit");
  try {
    await chargePublicRead(request, env);
    return null;
  } catch (error) {
    const { errorResponseFromError } = await import("./utils/api-response");
    const { body, status } = errorResponseFromError(error, request.method);
    const response = Response.json(body, { status, headers: { "Cache-Control": "private, no-store", "Access-Control-Allow-Origin": "*" } });
    if (error instanceof RateLimitError) response.headers.set("Retry-After", String(error.retryAfterSeconds));
    return applyBaselineSecurityHeaders(request, response, { frameProtection: "deny", contentSecurityPolicy: ANSWER_CSP });
  }
}

/** A stored entry as the frontier's hit rule sees it. */
function frontierEntry(meta: DvcEntryMeta, apiVersion: string): CacheFrontierEntry {
  return { ...meta, apiVersion, depHashes: meta.deps.map(hashCacheDep) };
}

/** Whether a read carries a buyer's words (`search`; `q` of the suggestions and the search facets). */
function searches(request: Request): boolean {
  const { searchParams } = new URL(request.url);
  return Boolean(searchParams.get("search") || searchParams.get("q"));
}

/** Sampled rates (code constants). */
export const DVC_AUDIT_RATE = 1 / 1000;
const DVC_SUMMARY_LOG_RATE = 1 / 100;

export interface PublicPartReaderDeps {
  /** The invocation's env; its Worker version is part of every key. */
  readonly env: WorkerVersionMetadataEnv;
  /** `caches.default` in production; null where the Cache API is missing. */
  readonly cache: Pick<Cache, "match" | "put" | "delete"> | null;
  /** The request database (validation statement, audits). */
  db(): Database;
  /** Renders one read (`renderPublicRead` with the invocation's env and ctx). */
  render(request: Request): Promise<Response>;
  waitUntil(promise: Promise<unknown>): void;
  readonly maxConcurrentRenders: number;
  now?(): number;
  random?(): number;
  log?(line: string): void;
  /** Each batch's hit, miss and refresh counts and validation time (metrics, load tests). */
  onSummary?(summary: Readonly<BatchCacheSummary>): void;
  /**
   * A client's own direct reads (`directReadWatch`): a hit takes the data center's shared check, at most a second old,
   * instead of a statement of its own; what must be rendered is charged to its client before the database is asked;
   * and while the database is silent, `unchecked` reads get the answer the last check proved. Without it (a
   * storefront's batch) every read asks the database.
   */
  readonly direct?: { readonly watch: FrontierWatch; unchecked(request: Request): boolean } | null;
  /** Whether one more "not found" may be stored; defaults to `notFoundAdmission(env)`. */
  admitNotFound?(): Promise<boolean>;
}

export interface PublicPartRead {
  readonly response: Response;
  /** The part's proof for the storefront page cache; null means none. */
  readonly cache: StorefrontBatchPartCache | null;
  /** Served while the database is silent: the lane to report (`uncheckedStatus`). It carries no proof. */
  readonly unchecked?: string;
}

/** Internal result of one strict part: its raw keys stay inside the API. */
interface StrictPart {
  readonly response: Response;
  readonly meta: DvcEntryMeta | null;
  readonly status: StorefrontBatchPartCache["status"] | "uncached";
  readonly key: string | null;
  readonly unchecked?: string;
}

interface RenderBase {
  readonly S: number;
  readonly platform: PlatformConfig | null;
  readonly searchApps?: SearchAppsRow | null;
  /** The client was charged for this render already. */
  readonly charged?: boolean;
}

export interface BatchCacheSummary {
  hits: number;
  /** Hits served while the database was silent. */
  unchecked: number;
  misses: number;
  refreshes: number;
  uncached: number;
  validationMs: number | null;
}

/**
 * Serves public reads inside the calling invocation, dependency-validated:
 * every part's entry is matched first (Cache API only).
 * One statement then validates every hit and reads the authoritative clock
 * and Platform row before rendering misses or rejected hits. A hit-only batch
 * costs one statement; all renders in a batch share that same snapshot.
 * A client's direct read takes the data center's shared check first (`direct`).
 */
export function createPublicPartReader(deps: PublicPartReaderDeps) {
  const now = deps.now ?? (() => Date.now());
  const random = deps.random ?? Math.random;
  const log = deps.log ?? ((line: string) => console.warn(line));
  const slot = renderSlots(deps.maxConcurrentRenders);
  const admitNotFound = deps.admitNotFound ?? notFoundAdmission(deps.env);

  async function renderRecorded(request: Request, base: RenderBase): Promise<{ response: Response; dependencies: CacheDependencies }> {
    const label = new URL(request.url).pathname;
    const { value, dependencies } = await slot(() => withDependencyScope(
      () => runWithPublicRenderContext({ platform: base.platform, searchApps: base.searchApps, charged: base.charged }, () => deps.render(request)),
      { label },
    ));
    return { response: value, dependencies };
  }

  async function renderAndStore(request: Request, key: string, base: RenderBase, status: "miss" | "refresh"): Promise<StrictPart> {
    const renderedAt = now();
    const { response, dependencies } = await renderRecorded(request, base);
    const meta: DvcEntryMeta = {
      s0: base.S,
      deps: dependencies.keys,
      validUntil: dependencies.validUntil,
      softMaxAgeSeconds: dependencies.softMaxAgeSeconds,
      renderedAt,
    };
    const notFound = isStorableNotFoundRead(response);
    const cacheable = (isStorablePublicRead(response) || notFound)
      && dependencies.uncacheable.length === 0
      && (meta.validUntil === null || meta.validUntil > renderedAt);
    const stored = cacheable
      ? encodeDvcEntry(response.clone(), meta, notFound ? NOT_FOUND_RETENTION_SECONDS : DEPENDENCY_CACHE_RETENTION_SECONDS)
      : null;
    if (stored && deps.cache) {
      const cache = deps.cache;
      // A "not found" is stored only within the data center's budget for them.
      deps.waitUntil((notFound ? admitNotFound() : Promise.resolve(true))
        .then((admitted) => (admitted ? cache.put(key, stored) : discardBody(stored)))
        .catch(() => undefined));
    }
    return { response, meta: stored ? meta : null, status: stored ? status : "uncached", key };
  }

  async function renderUncached(request: Request): Promise<StrictPart> {
    return { response: await slot(() => deps.render(request)), meta: null, status: "uncached", key: null };
  }

  /** Platform rows parse once per snapshot object. */
  const parsedPlatform = new WeakMap<object, Promise<PlatformConfig | null>>();
  function renderBase(snapshot: ValidationSnapshot): Promise<RenderBase> {
    let parsed = parsedPlatform.get(snapshot);
    if (!parsed) {
      parsed = platformSettingsFromRow(snapshot.platform).catch(() => null);
      parsedPlatform.set(snapshot, parsed);
    }
    return parsed.then((platform) => ({ S: snapshot.S, platform, searchApps: snapshot.searchApps, charged: Boolean(deps.direct) }));
  }

  /** A proven hit, its s0 raised to `provenAt`, the clock of its proof. */
  function serveHit(part: Request, key: string, served: DvcEntryMeta, body: Response, provenAt: number, summary: BatchCacheSummary): StrictPart {
    summary.hits += 1;
    // Return the advanced proof for page composition without rewriting
    // the cached body. Exact dependency validation remains correct from
    // its original s0; a future pruning floor conservatively rejects it.
    if (random() < DVC_AUDIT_RATE) {
      deps.waitUntil(auditHit(part, key, served, body.clone(), provenAt).catch(() => undefined));
    }
    return { response: fromStoredEntry(body), meta: served, status: "hit", key };
  }

  async function readStrictParts(parts: readonly Request[], summary: BatchCacheSummary): Promise<Array<Promise<StrictPart>>> {
    const keys = parts.map((part) => (deps.cache ? dvcReadCacheKey(part, deps.env) : null));
    const stored = await Promise.all(keys.map((key) =>
      key ? deps.cache!.match(key).catch(() => undefined) : Promise.resolve(undefined)));
    const metas = stored.map((entry) => (entry ? decodeDvcEntryMeta(entry) : null));
    const hits = metas.filter((meta): meta is DvcEntryMeta => meta !== null);
    const { direct } = deps;
    const apiVersion = readWorkerVersion(deps.env) ?? "";
    const lastFrontier = direct ? storedFrontier(direct.watch) : Promise.resolve(null);
    const entries = direct ? metas.map((meta) => (meta ? frontierEntry(meta, apiVersion) : null)) : [];
    const state = direct && hits.length > 0
      ? await freshFrontier(direct.watch, {
        stored: lastFrontier,
        maxAgeMs: CACHE_FRONTIER_DELTA_MS,
        servable: (last) => parts.every((part, index) => entries[index] ? direct.unchecked(part) && holdsUnchecked(entries[index], last, now()) : true),
      })
      : null;

    let statement: Promise<{ snapshot: ValidationSnapshot; verdicts: DvcVerdict[] }> | null = null;
    const startStatement = () => {
      if (statement) return statement;
      const began = performance.now();
      statement = (async () => {
        const { deps: keysToCheck, since } = validationInput(hits);
        const snapshot = await readValidationSnapshot(deps.db(), keysToCheck, since, parts.some(searches));
        summary.validationMs = Math.round((performance.now() - began) * 100) / 100;
        return { snapshot, verdicts: judgeDvcEntries(hits, snapshot, now()) };
      })();
      return statement;
    };
    // Even an all-miss batch needs current Platform settings. A cached clock
    // alone is a safe lower bound for proofs, but its Platform row can be stale.
    const statementBase = async () => renderBase((await startStatement()).snapshot);

    let hitIndex = 0;
    return parts.map((part, index) => {
      const key = keys[index] ?? null;
      const meta = metas[index] ?? null;
      const verdictIndex = meta ? hitIndex++ : -1;
      return (async (): Promise<StrictPart> => {
        if (!key) {
          summary.uncached += 1;
          return renderUncached(part);
        }
        const readFromDatabase = async (): Promise<StrictPart> => {
          if (!meta) {
            const result = await renderAndStore(part, key, await statementBase(), "miss");
            if (result.status === "miss") summary.misses += 1;
            else summary.uncached += 1;
            return result;
          }
          // Validation failures fail closed here: this proof is asked for because
          // nothing else says that the stored body still holds.
          const validated = await startStatement();
          const verdict = validated.verdicts[verdictIndex]!;
          if (verdict.valid) return serveHit(part, key, { ...meta, s0: verdict.s0 }, stored[index]!, validated.snapshot.S, summary);
          discardBody(stored[index]!);
          summary.refreshes += 1;
          return renderAndStore(part, key, await renderBase(validated.snapshot), "refresh");
        };
        if (!direct) return readFromDatabase();
        const entry = entries[index];
        if (entry && meta) {
          const frontier = state?.frontier ?? null;
          if (frontier && decideCacheFrontierHit(entry, frontier, now()) === "serve") {
            return serveHit(part, key, { ...meta, s0: Math.max(meta.s0, frontier.S) }, stored[index]!, frontier.S, summary);
          }
          const last = state?.outage?.last ?? null;
          if (last && direct.unchecked(part) && holdsUnchecked(entry, last, now())) {
            summary.unchecked += 1;
            countSilentAnswer(direct.watch, "unchecked");
            return { response: fromStoredEntry(stored[index]!), meta: null, status: "uncached", key, unchecked: uncheckedStatus(last, now()) };
          }
        }
        // Refused before the database is asked: neither a flood nor a silence reaches it.
        const refusal = await refusalOf(part, deps.env as Env);
        if (refusal) {
          if (meta) discardBody(stored[index]!);
          summary.uncached += 1;
          return { response: refusal, meta: null, status: "uncached", key };
        }
        const askedAt = now();
        if (!(await databaseIsSilent(direct.watch, await lastFrontier))) {
          try {
            const read = await unlessSilent(readFromDatabase(), direct.watch);
            if (read) return read;
          } catch (error) {
            // A database that refuses at once is silent too: the next reads need not try.
            if (await databaseAnswers(direct.watch, askedAt)) throw error;
          }
        }
        countSilentAnswer(direct.watch, "refused");
        throw new Error("The database does not answer");
      })();
    });
  }

  /**
   * Production audit: a sampled validated hit is
   * rendered again after the response, as the platform's own work (no
   * client's address, so no client's budget). A different real answer (200 or
   * 404) whose keys did not move since the validation is a missed
   * dependency: the entry is evicted and one masked line is logged. A refusal
   * or a server error says nothing about the entry and changes nothing.
   */
  async function auditHit(part: Request, key: string, meta: DvcEntryMeta, body: Response, validatedAt: number): Promise<void> {
    if (meta.softMaxAgeSeconds !== null) {
      discardBody(body);
      return;
    }
    const [cachedText, fresh] = await Promise.all([body.text(), renderRecorded(withoutClientAddress(part), { S: 0, platform: null })]);
    const freshText = await fresh.response.text();
    if (!isRealAnswer(fresh.response.status)) return;
    if (fresh.response.status === body.status && freshText === cachedText) return;
    const moved = await readValidationSnapshot(deps.db(), meta.deps, validatedAt);
    if (moved.changed.size > 0) return;
    await deps.cache?.delete(key).catch(() => false);
    log(`[CacheAudit] stale ${new URL(part.url).pathname} ${maskedDepsSummary(meta.deps)}`);
  }

  function toPublic(part: StrictPart): PublicPartRead {
    const apiVersion = readWorkerVersion(deps.env);
    const proven = apiVersion !== null && part.meta !== null && part.status !== "uncached";
    // Cache API retention is internal. Every external strict response must
    // reach this validator again, including entries written by older code.
    const headers = new Headers(part.response.headers);
    headers.set("Cloudflare-CDN-Cache-Control", "no-store");
    headers.set("CDN-Cache-Control", "no-store");
    const response = new Response(part.response.body, { status: part.response.status, statusText: part.response.statusText, headers });
    return {
      response,
      cache: proven ? batchPartCache(part.meta!, part.status as StorefrontBatchPartCache["status"], apiVersion!) : null,
      ...(part.unchecked ? { unchecked: part.unchecked } : {}),
    };
  }

  function logSummary(summary: BatchCacheSummary): void {
    if (random() >= DVC_SUMMARY_LOG_RATE) return;
    log(`[CacheDVC] hits=${summary.hits} misses=${summary.misses} refreshes=${summary.refreshes} uncached=${summary.uncached} unchecked=${summary.unchecked}`
      + `${summary.validationMs === null ? "" : ` validateMs=${summary.validationMs}`}`);
  }

  return {
    /**
     * Every part of one batch (or the one part of a direct read). A part
     * whose read throws is a rejected entry, so one failure never fails the
     * others.
     */
    async readParts(parts: readonly Request[]): Promise<Array<PromiseSettledResult<PublicPartRead>>> {
      const summary: BatchCacheSummary = { hits: 0, unchecked: 0, misses: 0, refreshes: 0, uncached: 0, validationMs: null };
      const results = await Promise.allSettled(await readStrictParts(parts, summary));
      logSummary(summary);
      deps.onSummary?.(summary);
      return results.map((result) => (result.status === "fulfilled" ? { status: "fulfilled", value: toPublic(result.value) } : result));
    },
  };
}

