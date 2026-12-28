import {
  CACHE_FRONTIER_CHECK_MAX_DEPS,
  CACHE_FRONTIER_CHECK_PATH,
  CACHE_FRONTIER_KEPT_AT_PARAM,
  CACHE_FRONTIER_KEPT_PARAM,
  CACHE_FRONTIER_KEY_HEADER,
  CACHE_FRONTIER_PATH,
  type CacheFrontierCheck,
  type CacheFrontierStill,
} from "@scalius/shared/cache-frontier";
import {
  CACHE_FRONTIER_ABANDON_MS,
  CheckRefusedError,
  isClock,
  parseCacheFrontierDelta,
  type CacheFrontierClient,
} from "@scalius/shared/cache-frontier-check";

/**
 * The storefront's side of its per-data-center change frontier
 * (`@scalius/shared/cache-frontier-check`): how old it may be for a page, its
 * key (per build and Worker version), and the client that refreshes it from
 * the API over the service binding.
 */

/**
 * The stale-while-revalidate bound (owner decision, 2026-12-14): any other
 * public page hit may be validated against a frontier up to this old while a
 * background refresh brings it current, so a quiet store's first view after a
 * pause does not wait on the API. A page served at t reflects every write
 * acknowledged before t - 15 s; older or missing, the refresh blocks.
 */
export const CACHE_FRONTIER_STALE_MS = 15_000;

export function cacheFrontierKey(origin: string, buildId: string, workerVersion: string): string {
  return `${origin}/__scalius/frontier/${encodeURIComponent(buildId)}/${encodeURIComponent(workerVersion)}`;
}

/**
 * The frontier API over the storefront's service binding, authenticated with
 * the frontier key (HKDF of SCALIUS_SECRET). Any failure throws: a
 * `CheckRefusedError` when the API answered and proved nothing, any other
 * error when it or its database is silent.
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
      signal: AbortSignal.timeout(CACHE_FRONTIER_ABANDON_MS),
    }));
    const answer = response.ok || response.status === 503 ? await response.json().catch(() => null) as { data?: Partial<CacheFrontierStill> } | null : null;
    if (!response.ok && typeof answer?.data?.stillFrozen !== "string") {
      if (!answer) await response.body?.cancel().catch(() => undefined);
      const refused = response.status < 500 && response.status !== 429;
      throw refused ? new CheckRefusedError(`frontier ${response.status}`) : new Error(`frontier ${response.status}`);
    }
    return answer?.data;
  }
  return {
    async delta(since, held) {
      const query = since === null ? "" : `?since=${since}${held ? `&${CACHE_FRONTIER_KEPT_PARAM}=${encodeURIComponent(held.apiVersion)}&${CACHE_FRONTIER_KEPT_AT_PARAM}=${held.readAt}` : ""}`;
      const data = await call(`${CACHE_FRONTIER_PATH}${query}`, { method: "GET" }) as Partial<CacheFrontierStill> | null;
      if (typeof data?.stillFrozen === "string") return { stillFrozen: data.stillFrozen };
      const delta = parseCacheFrontierDelta(data);
      if (!delta) throw new CheckRefusedError("frontier answer malformed");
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
