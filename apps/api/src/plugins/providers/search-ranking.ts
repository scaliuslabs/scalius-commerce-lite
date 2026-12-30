// The store's search, answered by the merchant's search app
// (packages/core/src/modules/catalog/search-app.ts says which app, and keeps
// what it answered). Every public read that takes a buyer's words asks here
// first: the results page, a listing's own search, the suggestions, a
// search's facets, the agents' and the UCP catalogue's search. Null means
// built-in search answers, and that is always possible: no app, one that is
// not ready, slow, failing or over the merchant's daily limit, or an answer
// that names nothing buyers can see.
//
// A first page asks. The later pages read the ranking they name (`rankingId`),
// else the newest kept one, and ask only when nothing is kept: a search never
// shows page 1 in one order and page 2 in another.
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
  noteSearchAppAnswer,
  noteSearchAppFailure,
  readNamedSearchRanking,
  readSearchRanking,
  readStoreSearchApps,
  SEARCH_APP_FAILED_SECONDS,
  SEARCH_RANKING_SECONDS,
  searchAppAnswerOf,
  searchAppPaused,
  searchAppWords,
  searchRankingLimit,
  storeSearchAppsOf,
  takeSearchAppAsk,
  type AnsweringSearchApp,
  type KeptSearchRanking,
  type SearchAppAnswer,
  type SearchRankingKey,
} from "@scalius/core/modules/catalog";
import type { SearchRanking } from "@scalius/core/modules/products";
import { resolveAppProvider, type BoundProvider } from "@scalius/core/integrations/provider-port";
import { getPluginInstallation, writePluginLogs } from "@scalius/core/modules/plugins";
import { deps } from "@scalius/core/cache-deps";
import type { Database } from "@scalius/database/client";
import { hmacSha256Hex } from "@scalius/shared/hash";
import { providerErrorOf, type SearchQueryOutput } from "@scalius/shared/plugins/providers";
import { qualifiedProviderId } from "@scalius/shared/plugins/providers/ids";
import { deriveRuntimeSecret, readMasterSecret } from "@scalius/shared/runtime-secrets";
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
 * down (`SEARCH_APP_PAUSE`).
 */
const SEARCH_APP_WAIT_MS = 800;
/** New searches one client address may put to the app a minute, where a request carries one; every other bound is the day's (`takeSearchAppAsk`). */
const ASKS_PER_ADDRESS_PER_MINUTE = 60;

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
    if (store.apps.length === 0) return {};

    const { searchParams } = new URL(c.req.url);
    const named = continues ?? searchParams.get("rankingId");
    // It began in built-in search, and nothing but the store's own rows can change that answer.
    if (named === BUILTIN_RANKING_ID) return builtIn;

    const nowSeconds = Math.floor(Date.now() / 1000);
    const serve = (ranking: SearchRanking | null, until: number): SearchRankedBy => {
      deps.softOrdering(Math.max(0, until - nowSeconds));
      return ranking ? { ranking, rankedBy: ranking.id } : builtIn;
    };
    const held = named ? await readNamedSearchRanking(db, { presence, words }, named, nowSeconds) : null;
    if (held) return serve(held.ranking, held.expiresAt);
    const app = answeringSearchApp(store);
    if (!app) return {};
    const key: SearchRankingKey = { app, presence, words };
    const { kept, market } = await readSearchRanking(db, key, nowSeconds);
    if (kept?.current && kept.freshUntil > nowSeconds) return serve(kept.ranking, kept.freshUntil);
    if (kept && (named || Number(searchParams.get("page")) > 1 || searchParams.has("cursor"))) {
      // A later page takes the newest list there is; the next first page may replace it at any moment.
      deps.uncacheable("search-ranking-ending");
      return kept.ranking ? { ranking: kept.ranking, rankedBy: kept.ranking.id } : builtIn;
    }
    // An address no market serves (the page itself answers 404), or a cursor whose ranking has ended: nothing to ask.
    if (!market) return {};
    if (continues) return builtIn;

    if (searchAppPaused(app, nowSeconds)) return serve(null, app.openUntil);
    if (!(await addressMayAsk(c))) {
      // This caller's budget, not the words': nothing built from it serves anyone else.
      deps.uncacheable("search-app-busy");
      return builtIn;
    }
    const id = await searchAppProviderId(db, app);
    const choice = id ? await resolveAppProvider(requestAppProviders(c), "search", id) : null;
    if (!choice?.provider) {
      // Nothing was asked, so nothing is kept: the page changes with the app's settings (`plg:<id>`).
      notice(c, app, `Built-in search answers the store's search: ${choice?.issue ?? "this app has no search provider."}`);
      return builtIn;
    }
    if (!(await takeSearchAppAsk(db, app, store.settings, nowSeconds))) {
      notice(c, app, "The questions released so far today are used up: built-in search answers until more are. A day's limit is released over the day; raise it in the search settings if these are real buyers.");
      return serve(null, nowSeconds + SEARCH_APP_FAILED_SECONDS);
    }
    const limit = searchRankingLimit();
    const said = await ask(c, app, choice.provider, { query: words, ...market, limit });
    const answeredAt = Math.floor(Date.now() / 1000);
    const keep = (answer: SearchAppAnswer | null, freshSeconds: number, failedBy: string | null = null) =>
      keepSearchRanking(db, key, answer, { nowSeconds: answeredAt, freshSeconds, failedBy, last: kept });
    let now: KeptSearchRanking;
    if (said.failed) {
      now = await keep(null, SEARCH_APP_FAILED_SECONDS, await callerOf(c));
      if (await noteSearchAppFailure(db, app, answeredAt)) {
        notice(c, app, "The app failed several buyers in a row: built-in search answers, and the store asks the app again in five minutes.");
      }
    } else {
      await noteSearchAppAnswer(db, app, answeredAt);
      try {
        const usable = said.answer && await searchAppAnswerOf(db, said.answer, limit);
        if (said.answer?.productIds.length && !usable) {
          notice(c, app, "The app answered a search with products this store does not sell: built-in search answered. Fill its index again.");
        }
        now = await keep(usable, SEARCH_RANKING_SECONDS);
      } catch {
        // An answer the database refuses is no answer, and that is kept: the next request must not ask again.
        notice(c, app, "The app gave an answer the store could not keep: built-in search answered.");
        now = await keep(null, SEARCH_APP_FAILED_SECONDS);
      }
    }
    return serve(now.ranking, now.freshUntil);
  } catch (error) {
    console.warn("[search] The search app's ranking could not be read or kept:", error instanceof Error ? error.name : "error");
    deps.uncacheable("search-app-unreadable");
    return builtIn;
  }
}

/**
 * One question to the app. `failed`: it could not say (down, slow, a broken
 * answer). `declined` is an answer about these words, "none from me", and says
 * nothing against the app.
 */
async function ask(
  c: SearchContext,
  app: AnsweringSearchApp,
  provider: BoundProvider<"search">,
  input: { query: string; marketId: string; locale: string; limit: number },
): Promise<{ failed: boolean; answer: SearchQueryOutput | null }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), SEARCH_APP_WAIT_MS);
  try {
    return { failed: false, answer: await provider.search(input, { signal: controller.signal }) };
  } catch (error) {
    if (providerErrorOf(error)?.category === "declined") return { failed: false, answer: null };
    // The host logged what the app raised; only the store knows that it stopped waiting.
    if (controller.signal.aborted) notice(c, app, `Built-in search answered: the app took longer than ${SEARCH_APP_WAIT_MS} ms.`);
    return { failed: true, answer: null };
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

const addressOf = (c: SearchContext) => (getTrustedClientAddress(c) === "unknown" ? null : getTrustedClientIp(c));

/** Whether this client's own budget has a question left. A page's own read carries no address. */
async function addressMayAsk(c: SearchContext): Promise<boolean> {
  const address = addressOf(c);
  if (!address) return true;
  // Without a limiter the day's release still holds.
  return isWithinRateLimit(c.env, "RL_STANDARD", "search-app", address, ASKS_PER_ADDRESS_PER_MINUTE).catch(() => true);
}

/**
 * Who asked, as a failed answer keeps it: a mark only this store's secret can
 * make, long enough to tell a few callers apart. A home line may hold a whole
 * IPv6 /48, so that is one caller. Without an address, or a secret, the
 * caller is unknown.
 */
async function callerOf(c: SearchContext): Promise<string> {
  const caller = addressOf(c)?.replace(/:[0-9a-f]+::\/64$/, "::/48");
  const master = readMasterSecret(c.env);
  return caller && master ? (await hmacSha256Hex(await deriveRuntimeSecret(master, "search-app-caller"), caller)).slice(0, 4) : "";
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
