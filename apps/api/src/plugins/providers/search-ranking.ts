// The store's search, answered by the merchant's search app
// (packages/core/src/modules/catalog/search-app.ts says which app, and keeps
// what it answered). Every public read that takes a buyer's words asks here
// first: the results page, a listing's own search, the suggestions, a
// search's facets, the agents' and the UCP catalogue's search. Null means
// built-in search answers, and that is always possible: no app, one that is
// not ready, slow, failing or over the merchant's daily limit, or an answer
// that names nothing buyers can see.
//
// Only the first page of a search ever asks. The later pages read the ranking
// that page names (`rankingId`), or the newest kept one: a search never shows
// page 1 in one order and page 2 in another.
//
// What the caller renders lives as long as the ranking does
// (`deps.softOrdering`): the page cache keeps proving prices, stock and
// publication against the database, and asks for the order again when it ends.

import type { Context } from "hono";
import {
  answeringSearchApp,
  BUILTIN_RANKING_ID,
  declareSearchApps,
  keepSearchRanking,
  readSearchRanking,
  readStoreSearchApps,
  SEARCH_APP_FAILED_SECONDS,
  SEARCH_RANKING_SECONDS,
  searchAppAnswerOf,
  searchAppAsksLeft,
  searchAppWords,
  searchRankingLimit,
  storeSearchAppsOf,
  type AnsweringSearchApp,
  type SearchRankingKey,
} from "@scalius/core/modules/catalog";
import type { SearchRanking } from "@scalius/core/modules/products";
import { resolveAppProvider } from "@scalius/core/integrations/provider-port";
import { functionCircuitDirty, functionCircuitOpen, getPluginInstallation, recordFunctionFailure, recordFunctionSuccess, writePluginLogs } from "@scalius/core/modules/plugins";
import { deps } from "@scalius/core/cache-deps";
import type { Database } from "@scalius/database/client";
import { qualifiedProviderId } from "@scalius/shared/plugins/providers/ids";
import { executionContextOf } from "../../background/after-response";
import { preloadedSearchApps } from "../../runtime/public-render-context";
import { getTrustedClientAddress, getTrustedClientIp } from "../../utils/client-ip";
import { isWithinRateLimit } from "../../utils/rate-limit";
import { requestAppProviders } from "./app-providers";

/**
 * How long a first page waits for the app before built-in search answers it.
 * A search service on another continent needs three round trips to open a
 * connection (about 600 ms) and then answers in a few tens; a buyer who has
 * typed was given the suggestions from the same ranking, so the results page
 * seldom waits at all. Past this the page would wait for a service that is
 * down, and five such pages open the circuit.
 */
const SEARCH_APP_WAIT_MS = 800;
/** New searches one client address may put to the app a minute; a page's own reads carry no address and spend the store's budget. */
const ASKS_PER_ADDRESS_PER_MINUTE = 60;
/** The part of a day's questions one minute may spend, so a flood takes hours to use the day up, not seconds. */
const MINUTE_SHARE_OF_DAY = 100;
const MIN_ASKS_PER_MINUTE = 30;
const MAX_ASKS_PER_MINUTE = 1_000;

type SearchContext = Context<{ Bindings: Env }>;

/** Who answered a search, to spread into a listing's filters. Empty in a store without a search app. */
export interface SearchRankedBy {
  ranking?: SearchRanking | null;
  rankedBy?: string;
}

/**
 * The search app's ranking for a buyer's words on a page of `presence` (its
 * market and language; empty at the root). Without a `ranking`, built-in
 * search answers. `continues`: the ranking a feed's cursor names; a listing's
 * later pages name theirs in their own address. It never throws: whatever
 * goes wrong here, the store's search works.
 */
export async function storeSearchRanking(c: SearchContext, query: string | null | undefined, presence: string, continues?: string | null): Promise<SearchRankedBy> {
  const words = searchAppWords(query);
  if (!words) return {};
  declareSearchApps();
  const builtIn: SearchRankedBy = { ranking: null, rankedBy: BUILTIN_RANKING_ID };
  try {
    const preloaded = preloadedSearchApps();
    const db = c.get("db") as Database;
    const store = preloaded ? await storeSearchAppsOf(preloaded) : await readStoreSearchApps(db);
    const app = answeringSearchApp(store);
    if (!app) return {};

    const { searchParams } = new URL(c.req.url);
    const named = continues ?? searchParams.get("rankingId");
    // It began in built-in search, and nothing but the store's own rows can change that answer.
    if (named === BUILTIN_RANKING_ID) return builtIn;

    const nowSeconds = Math.floor(Date.now() / 1000);
    const serve = (ranking: SearchRanking | null, until: number): SearchRankedBy => {
      deps.softOrdering(Math.max(0, until - nowSeconds));
      return ranking ? { ranking, rankedBy: ranking.id } : builtIn;
    };
    const key: SearchRankingKey = { app, presence, words };
    const { kept, market } = await readSearchRanking(db, key, nowSeconds, named);
    if (kept?.ranking && kept.ranking.id === named) return serve(kept.ranking, kept.expiresAt);
    if (kept?.current && kept.freshUntil > nowSeconds) return serve(kept.ranking, kept.freshUntil);
    if (kept && (named || Number(searchParams.get("page")) > 1 || searchParams.has("cursor"))) {
      // A later page takes the newest list there is and asks nothing; the next first page may replace it at any moment.
      deps.uncacheable("search-ranking-ending");
      return kept.ranking ? { ranking: kept.ranking, rankedBy: kept.ranking.id } : builtIn;
    }
    // An address no market serves (the page itself answers 404), or a cursor whose ranking has ended: nothing to ask.
    if (!market) return {};
    if (continues) return builtIn;

    if (functionCircuitOpen(app, nowSeconds)) return serve(null, app.openUntil!);
    const { left, resetsIn } = searchAppAsksLeft(app, store.settings, nowSeconds);
    if (left === 0) {
      notice(c, app, "The store's daily limit of questions to this app is spent: built-in search answers until 00:00 UTC. Raise the limit in the search settings if these are real buyers.");
      return serve(null, nowSeconds + Math.min(SEARCH_RANKING_SECONDS, resetsIn));
    }
    if (!(await mayAsk(c, store.settings.searchAppDailyAsks))) {
      // This caller's budget, not the words': nothing built from it serves anyone else.
      deps.uncacheable("search-app-busy");
      return builtIn;
    }
    const limit = searchRankingLimit();
    const { asked, answer } = await ask(c, app, { query: words, ...market, limit });
    const usable = answer ? await searchAppAnswerOf(db, answer, limit) : null;
    if (answer && answer.productIds.length > 0 && !usable) {
      notice(c, app, "The app answered a search with products this store does not sell: built-in search answered. Fill its index again.");
    }
    const now = await keepSearchRanking(db, key, usable, {
      nowSeconds: Math.floor(Date.now() / 1000),
      freshSeconds: answer ? SEARCH_RANKING_SECONDS : SEARCH_APP_FAILED_SECONDS,
      asked,
      last: kept,
    });
    return serve(now.ranking, now.freshUntil);
  } catch (error) {
    console.warn("[search] The search app's ranking could not be read or kept:", error instanceof Error ? error.name : "error");
    deps.uncacheable("search-app-unreadable");
    return builtIn;
  }
}

type SearchAnswer = Parameters<typeof searchAppAnswerOf>[1];

/** One question to the app. `answer` null: it could not say; `asked`: a question left the store. */
async function ask(
  c: SearchContext,
  app: AnsweringSearchApp,
  input: { query: string; marketId: string; locale: string; limit: number },
): Promise<{ asked: boolean; answer: SearchAnswer | null }> {
  const db = c.get("db") as Database;
  const circuit = { pluginId: app.pluginId, point: "search", kind: "provider" } as const;
  const id = await searchAppProviderId(db, app);
  const choice = id ? await resolveAppProvider(requestAppProviders(c), "search", id) : null;
  if (!choice?.provider) {
    notice(c, app, `Built-in search answers the store's search: ${choice?.issue ?? "this app has no search provider."}`);
    return { asked: false, answer: null };
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), SEARCH_APP_WAIT_MS);
  try {
    const answer = await choice.provider.search(input, { signal: controller.signal });
    if (functionCircuitDirty(app)) await recordFunctionSuccess(db, circuit);
    return { asked: true, answer };
  } catch {
    // The host logged what the app raised; only the store knows that it stopped waiting.
    if (controller.signal.aborted) notice(c, app, `Built-in search answered: the app took longer than ${SEARCH_APP_WAIT_MS} ms.`);
    const { opened, openUntil } = await recordFunctionFailure(db, circuit);
    if (opened && openUntil !== null) notice(c, app, "The app failed several searches in a row: built-in search answers, and the store asks the app again every five minutes.");
    return { asked: true, answer: null };
  } finally {
    clearTimeout(timer);
  }
}

/** The provider the store asks: the merchant's choice, else the app's first search provider. */
export async function searchAppProviderId(db: Database, { pluginId, provider: chosen }: Pick<AnsweringSearchApp, "pluginId" | "provider">): Promise<string | null> {
  if (chosen) return chosen;
  const installation = await getPluginInstallation(db, pluginId);
  const provider = installation?.manifest.providers.find((entry) => entry.kind === "search");
  return provider ? qualifiedProviderId(pluginId, provider.id) : null;
}

/** Whether one more question may be put to the app now: this client's budget, then the store's minute. */
async function mayAsk(c: SearchContext, dailyAsks: number): Promise<boolean> {
  const perMinute = Math.min(MAX_ASKS_PER_MINUTE, Math.max(MIN_ASKS_PER_MINUTE, Math.floor(dailyAsks / MINUTE_SHARE_OF_DAY)));
  try {
    if (getTrustedClientAddress(c) !== "unknown"
      && !(await isWithinRateLimit(c.env, "RL_STANDARD", "search-app:address", getTrustedClientIp(c), ASKS_PER_ADDRESS_PER_MINUTE))) return false;
    return await isWithinRateLimit(c.env, "RL_STANDARD", "search-app", "store", perMinute);
  } catch {
    // Without a limiter the daily limit still holds.
    return true;
  }
}

/** One line in the app's log, after the answer, the same line at most once an hour. */
function notice(c: SearchContext, { pluginId }: Pick<AnsweringSearchApp, "pluginId">, message: string): void {
  const db = c.get("db") as Database;
  const ctx = executionContextOf(c);
  ctx.waitUntil(import("../host").then(({ writePluginNotices }) => writePluginNotices({
    env: c.env,
    db,
    pluginId,
    lines: [{ level: "warn", source: "host", message }],
    waitUntil: (work) => ctx.waitUntil(work),
    write: (lines) => writePluginLogs(db, pluginId, lines).then(() => undefined),
  })).catch(() => undefined));
}
