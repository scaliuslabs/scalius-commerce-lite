// The search app behind the store's search: which app answers, and what it
// answered. The API asks the app (apps/api/src/plugins/providers/
// search-ranking.ts); the catalogue reads run over its ranking
// (`SearchRanking`).
//
// - Which app: the merchant's choice (`catalog` settings document,
//   `searchProvider`), else the search app that is on. Both ride a statement
//   the request runs anyway (integrations/search-apps.ts).
// - One ranking: an answer is a row of `search_rankings`. New searches read
//   it for five minutes, whoever asked first; then the next first page asks
//   the app again, and the same answer only lives on. A listing hands out its
//   ranking's id (`pageInfo.rankingId`), and the later pages that send it back
//   read that very list for half an hour, whatever the app's index did since.
//   "No answer" is kept the same way, and its id is `builtin`: a search that
//   began in built-in search ends there. A later page asks the app only when
//   nothing at all is kept for its words.
// - What it may cost: every question is counted on the app's registration row
//   before it is asked. The day's limit is released over the day, so a flood
//   in the morning leaves questions for the evening.
// - When the app is down: several callers' failures over different words pause
//   it. The failed answers are the evidence (`failed_by`), so one visitor, or
//   one word the app cannot take, never switches it off for the store.
import { desc, getTableColumns, sql } from "drizzle-orm";
import { safeBatch, type Database } from "@scalius/database/client";
import { marketPresences, pluginRegistrations, searchRankings } from "@scalius/database/schema";
import { SEARCH_PROVIDER_RESULTS_MAX, type SearchQueryOutput } from "@scalius/shared/plugins/providers";
import { isQualifiedProviderId, parseQualifiedProviderId } from "@scalius/shared/plugins/providers/kinds";
import { isSearchableQuery } from "@scalius/shared/search-query";
import { deps } from "../../cache-deps";
import { SEARCH_APPS_COLUMNS, type SearchAppsRow } from "../../integrations/search-apps";
import { SETTINGS_DOCUMENT_ROW_KEY } from "../../settings-store";
import { namedRows } from "../../utils/named-rows";
import type { SearchRanking } from "../products";
import { BUILTIN_SEARCH_PROVIDER, catalogDocument, type CatalogSettings } from "../settings";
import { buyerState, publicBuyerStateCondition } from "./buyer-state";
import { searchBestMatchLimit } from "./search-relevance";

/** How long new searches read one answer: a changed product is found this late at most, and a popular word asks this seldom. */
export const SEARCH_RANKING_SECONDS = 300;
/** How long built-in search answers new searches for some words after the app could not: soon enough to notice it is back. */
export const SEARCH_APP_FAILED_SECONDS = 60;
/** How long the later pages of a search find the ranking it began on. */
export const SEARCH_RANKING_HELD_SECONDS = 1_800;
/** The `rankingId` of a search built-in search answered while a search app is on. */
export const BUILTIN_RANKING_ID = "builtin";
/** What pauses an app: this many callers it failed within the window, each over words of its own, and no good answer since. */
export const SEARCH_APP_PAUSE = {
  callers: 5,
  /** A page's own read carries no address: all of them together count as this many callers at most. */
  unknownCallers: 2,
  windowSeconds: 120,
  pauseSeconds: 300,
} as const;
/** The part of a day's questions there is from midnight on; the rest comes with the hours. */
const DAY_HEAD_START = 0.1;
const MAX_WORDS_LENGTH = 120;
const DAY_SECONDS = 86_400;

/** The most products one ranking names: what a best-match search without a filter ranks, within the port's own bound. */
export function searchRankingLimit(): number {
  return Math.min(SEARCH_PROVIDER_RESULTS_MAX, searchBestMatchLimit());
}

/** Text every database stores as it is: no control character (a NUL ends SQLite's `length`, and PostgreSQL refuses it), no half of a pair, single spaces. */
const storable = (text: string) => text.replace(/[\p{Cc}\s]+/gu, " ").slice(0, MAX_WORDS_LENGTH).replace(/\p{Cs}/gu, "").trim();

/**
 * The words an app is asked, and the ranking's key: one spelling for one
 * search, so "Red  Shirt" and "red shirt" are one question. Null when there
 * is nothing to ask (a lone letter, punctuation).
 */
export function searchAppWords(query: string | null | undefined): string | null {
  const words = storable((query ?? "").normalize("NFC").toLowerCase().trim());
  return isSearchableQuery(words) ? words : null;
}

// ── Which app answers ─────────────────────────────────────────────────────

/** An active app approved for the search port, as its registration row says it stands. */
export interface SearchAppState {
  pluginId: string;
  /** The installation's revision: another release or other settings make its kept answers old. */
  revision: number;
  installedAt: number;
  /** The callers it failed lately (`SEARCH_APP_PAUSE`), as last counted; 0 after a good answer. */
  failures: number;
  /** Unix seconds until which the store does not ask it, or null. */
  openUntil: number | null;
  asksDay: number | null;
  asks: number;
}

/** The catalogue settings and the active search apps, as `SEARCH_APPS_COLUMNS` read them. */
export interface StoreSearchApps {
  settings: CatalogSettings;
  apps: SearchAppState[];
}

const numberOrNull = (value: unknown): number | null => (value === null || value === undefined ? null : Number(value));

/** The row of `SEARCH_APPS_COLUMNS`, read. */
export async function storeSearchAppsOf(row: SearchAppsRow): Promise<StoreSearchApps> {
  const { value } = await catalogDocument.fromRows(typeof row.searchSettings === "string"
    ? [{ category: catalogDocument.key, value: row.searchSettings, revision: 0 }]
    : []);
  const apps = typeof row.searchApps === "string" ? JSON.parse(row.searchApps) as Array<Record<string, unknown>> : [];
  return {
    settings: value,
    apps: apps.map((app) => ({
      pluginId: String(app.id),
      revision: Number(app.revision),
      installedAt: Number(app.installedAt),
      failures: Number(app.failures ?? 0),
      openUntil: numberOrNull(app.openUntil),
      asksDay: numberOrNull(app.asksDay),
      asks: Number(app.asks ?? 0),
    })),
  };
}

/** The same two columns in a statement of their own, where the request ran none to ride. */
export async function readStoreSearchApps(db: Database): Promise<StoreSearchApps> {
  const [row] = await namedRows<{ searchSettings: string | null; searchApps: string | null }>(
    db.all(sql`SELECT ${SEARCH_APPS_COLUMNS.searchSettings} AS "searchSettings", ${SEARCH_APPS_COLUMNS.searchApps} AS "searchApps"`),
    ["searchSettings", "searchApps"]);
  return storeSearchAppsOf(row ?? { searchSettings: null, searchApps: null });
}

/** What every search depends on beside its products: the merchant's choice, and which apps are on. */
export function declareSearchApps(): void {
  deps.settings(catalogDocument.key, SETTINGS_DOCUMENT_ROW_KEY);
  deps.anyPlugin();
}

/** The app that answers the store's search. `provider`: the one the merchant chose, or empty for the app's first. */
export interface AnsweringSearchApp extends SearchAppState {
  provider: string;
}

/**
 * Who answers: the chosen app while it is on, else built-in search (null);
 * without a choice the search app installed first, so a second one never
 * takes the store's search over by being installed.
 */
export function answeringSearchApp({ settings: { searchProvider }, apps }: StoreSearchApps): AnsweringSearchApp | null {
  if (searchProvider === BUILTIN_SEARCH_PROVIDER) return null;
  if (isQualifiedProviderId(searchProvider)) {
    const chosen = apps.find((app) => app.pluginId === parseQualifiedProviderId(searchProvider)?.pluginId);
    return chosen ? { ...chosen, provider: searchProvider } : null;
  }
  const [first] = [...apps].sort((left, right) => left.installedAt - right.installedAt || (left.pluginId < right.pluginId ? -1 : 1));
  return first ? { ...first, provider: "" } : null;
}

const registration = (pluginId: string) => sql`${pluginRegistrations.kind} = 'provider' AND ${pluginRegistrations.name} = 'search' AND ${pluginRegistrations.pluginId} = ${pluginId}`;

/** The UTC day of an instant, in days since the epoch: what `asks` counts. */
const dayOf = (nowSeconds: number) => Math.floor(nowSeconds / DAY_SECONDS);

/** The questions of the day's limit released by now: a tenth at midnight (UTC), then as the day goes by. */
export function searchAppAsksReleased({ searchAppDailyAsks }: Pick<CatalogSettings, "searchAppDailyAsks">, nowSeconds: number): number {
  return Math.min(searchAppDailyAsks, Math.floor(searchAppDailyAsks * (DAY_HEAD_START + (nowSeconds % DAY_SECONDS) / DAY_SECONDS)));
}

/** The questions put to the app today. */
export function searchAppAsksToday(app: SearchAppState, nowSeconds: number): number {
  return app.asksDay === dayOf(nowSeconds) ? app.asks : 0;
}

/**
 * Takes one question of those released by now, before it is asked: whatever
 * becomes of the answer, the question was counted. False when none is left:
 * by the count the request read, without a write, else by the store's own.
 */
export async function takeSearchAppAsk(db: Database, app: SearchAppState, settings: CatalogSettings, nowSeconds: number): Promise<boolean> {
  const day = dayOf(nowSeconds);
  const released = searchAppAsksReleased(settings, nowSeconds);
  if (searchAppAsksToday(app, nowSeconds) >= released) return false;
  const taken = await db.update(pluginRegistrations).set({
    asks: sql`CASE WHEN ${pluginRegistrations.asksDay} = ${day} THEN ${pluginRegistrations.asks} + 1 ELSE 1 END`,
    asksDay: day,
  }).where(sql`${registration(app.pluginId)} AND (${pluginRegistrations.asksDay} IS NULL OR ${pluginRegistrations.asksDay} <> ${day}
      OR ${pluginRegistrations.asks} < ${released})`)
    .returning({ asks: pluginRegistrations.asks });
  return taken.length > 0;
}

/** Whether the store leaves the app alone now. */
export function searchAppPaused(app: SearchAppState, nowSeconds: number): app is SearchAppState & { openUntil: number } {
  return app.openUntil !== null && app.openUntil > nowSeconds;
}

/**
 * Counts the callers the app failed, from the failed answers kept, and pauses
 * it when they are enough. True when this failure began the pause.
 */
export async function noteSearchAppFailure(db: Database, app: SearchAppState, nowSeconds: number): Promise<boolean> {
  const failed = await db.select({
    words: sql<number>`COUNT(DISTINCT ${searchRankings.words})`,
    known: sql<number>`COUNT(DISTINCT CASE WHEN ${searchRankings.failedBy} <> '' THEN ${searchRankings.failedBy} END)`,
    unknown: sql<number>`COUNT(DISTINCT CASE WHEN ${searchRankings.failedBy} = '' THEN ${searchRankings.words} END)`,
  }).from(searchRankings).where(sql`${searchRankings.pluginId} = ${app.pluginId} AND ${searchRankings.failedBy} IS NOT NULL
    AND ${searchRankings.keptAt} > ${nowSeconds - SEARCH_APP_PAUSE.windowSeconds}
    AND ${searchRankings.keptAt} > COALESCE((SELECT good.circuit_window_at FROM plugin_registrations AS good
      WHERE good.kind = 'provider' AND good.name = 'search' AND good.plugin_id = ${app.pluginId}), 0)`).get();
  const callers = Math.min(Number(failed?.words ?? 0), Number(failed?.known ?? 0) + Math.min(SEARCH_APP_PAUSE.unknownCallers, Number(failed?.unknown ?? 0)));
  const pause = callers >= SEARCH_APP_PAUSE.callers;
  const counted = await db.update(pluginRegistrations)
    .set({ circuitFailures: callers, ...(pause ? { circuitOpenUntil: nowSeconds + SEARCH_APP_PAUSE.pauseSeconds } : {}) })
    // One failure begins the pause, however many arrive together.
    .where(sql`${registration(app.pluginId)} AND (${pluginRegistrations.circuitOpenUntil} IS NULL OR ${pluginRegistrations.circuitOpenUntil} <= ${nowSeconds})`)
    .returning({ failures: pluginRegistrations.circuitFailures });
  return pause && counted.length > 0;
}

/** A good answer: the failures before it were about their words or a moment, and count no more. Writes only when some were counted. */
export async function noteSearchAppAnswer(db: Database, app: SearchAppState, nowSeconds: number): Promise<void> {
  if (app.failures === 0 && app.openUntil === null) return;
  await db.update(pluginRegistrations).set({ circuitFailures: 0, circuitOpenUntil: null, circuitWindowAt: nowSeconds }).where(registration(app.pluginId));
}

// ── What it answered ──────────────────────────────────────────────────────

/** Which search: the app, the page's presence (its market and language) and the words. */
export interface SearchRankingKey {
  app: Pick<AnsweringSearchApp, "pluginId" | "provider" | "revision">;
  presence: string;
  words: string;
}

/** A kept answer. `ranking` null: the app had none, so built-in search answers. Times in unix seconds. */
export interface KeptSearchRanking {
  ranking: SearchRanking | null;
  /** New searches read it until then. */
  freshUntil: number;
  /** The pages that name it find it until then. */
  expiresAt: number;
  /** It was given under the app's release and settings of now. */
  current: boolean;
}

type RankingRow = typeof searchRankings.$inferSelect;
const RANKING_COLUMNS = getTableColumns(searchRankings);

function keptRankingOf(row: RankingRow, revision: number): KeptSearchRanking {
  return {
    ranking: row.productIds === null ? null : {
      id: Number(row.keptAt).toString(36),
      productIds: JSON.parse(row.productIds) as string[],
      hasMore: Boolean(row.hasMore),
      correctedQuery: row.correctedQuery ?? null,
    },
    freshUntil: Number(row.freshUntil),
    expiresAt: Number(row.expiresAt),
    current: Number(row.installationRevision) === revision,
  };
}

/** The second a ranking's id names, or null for any other text. */
function keptAtOf(rankingId: string): number | null {
  const keptAt = /^[0-9a-z]{1,8}$/.test(rankingId) ? Number.parseInt(rankingId, 36) : Number.NaN;
  return Number.isSafeInteger(keptAt) ? keptAt : null;
}

const searchIdentity = ({ app, presence, words }: SearchRankingKey) => sql`${searchRankings.pluginId} = ${app.pluginId}
  AND ${searchRankings.provider} = ${app.provider} AND ${searchRankings.presence} = ${presence} AND ${searchRankings.words} = ${words}`;

/** The newest kept answer, and the page's market and language for a question to the app: one statement, one ranking read. */
export async function readSearchRanking(db: Database, key: SearchRankingKey, nowSeconds: number): Promise<{
  kept: KeptSearchRanking | null;
  market: { marketId: string; locale: string } | null;
}> {
  // The language and market of the page's presence.
  deps.translationLocales();
  const [row] = await db.select({ marketId: marketPresences.marketId, locale: marketPresences.locale, kept: RANKING_COLUMNS })
    .from(marketPresences)
    .leftJoin(searchRankings, sql`${searchIdentity(key)} AND ${searchRankings.keptAt} = (
      SELECT MAX(newest.kept_at) FROM search_rankings AS newest WHERE newest.plugin_id = ${key.app.pluginId} AND newest.provider = ${key.app.provider}
        AND newest.presence = ${key.presence} AND newest.words = ${key.words} AND newest.expires_at > ${nowSeconds})`)
    .where(sql`${marketPresences.kind} = 'subfolder' AND ${marketPresences.value} = ${key.presence}`)
    .limit(1).all();
  if (!row) return { kept: null, market: null };
  return {
    kept: row.kept ? keptRankingOf(row.kept, key.app.revision) : null,
    market: { marketId: row.marketId, locale: row.locale },
  };
}

/** The ranking a search's later page names, while it is held, whichever app gave it: the merchant may have chosen another since. */
export async function readNamedSearchRanking(
  db: Database,
  { presence, words }: Pick<SearchRankingKey, "presence" | "words">,
  rankingId: string,
  nowSeconds: number,
): Promise<{ ranking: SearchRanking; expiresAt: number } | null> {
  const keptAt = keptAtOf(rankingId);
  if (keptAt === null) return null;
  const row = await db.select(RANKING_COLUMNS).from(searchRankings)
    .where(sql`${searchRankings.words} = ${words} AND ${searchRankings.presence} = ${presence} AND ${searchRankings.keptAt} = ${keptAt}
      AND ${searchRankings.productIds} IS NOT NULL AND ${searchRankings.expiresAt} > ${nowSeconds}`)
    .orderBy(searchRankings.pluginId, searchRankings.provider).limit(1).get();
  const kept = row && keptRankingOf(row, 0);
  return kept?.ranking ? { ranking: kept.ranking, expiresAt: kept.expiresAt } : null;
}

/** An app's answer as the store keeps it: each product once, at most `limit`. */
export type SearchAppAnswer = Omit<SearchRanking, "id">;

/**
 * An app's answer to keep. Null when it names no product buyers can see now
 * (an index not filled yet, another store's ids): built-in search then
 * answers instead of an empty page.
 */
export async function searchAppAnswerOf(db: Database, answer: SearchQueryOutput, limit: number): Promise<SearchAppAnswer | null> {
  const named = [...new Set(answer.productIds)];
  if (named.length === 0) return null;
  const ids = named.slice(0, limit);
  // The page the ranking is for reads these products under its own keys.
  const visible = await db.select({ id: buyerState.productId }).from(buyerState)
    .where(sql`${publicBuyerStateCondition({ drivenByIdSet: true })}
      AND ${buyerState.productId} IN (SELECT CAST(value AS TEXT) FROM json_each(${JSON.stringify(ids)}))`)
    .limit(1).get();
  return visible ? { productIds: ids, hasMore: answer.hasMore === true || named.length >= limit, correctedQuery: storable(answer.correctedQuery ?? "") || null } : null;
}

const sameAnswer = (left: SearchAppAnswer | null, right: SearchAppAnswer | null) => left === null || right === null
  ? left === right
  : left.hasMore === right.hasMore && left.correctedQuery === right.correctedQuery
    && left.productIds.length === right.productIds.length && left.productIds.every((id, index) => id === right.productIds[index]);

/**
 * Keeps an answer (null: the app had none) and says which one serves new
 * searches now: the first kept, when another request's came a moment
 * earlier. An answer that says what `last`, the newest kept, said is that
 * ranking living on under its own id, so an app asked again costs no page its
 * place. `failedBy`: the app failed to answer this caller (`failed_by`), a row
 * that ends with the window it counts in. A search that began on it is
 * `builtin` by name and needs no row.
 */
export async function keepSearchRanking(
  db: Database,
  key: SearchRankingKey,
  answer: SearchAppAnswer | null,
  input: { nowSeconds: number; freshSeconds: number; failedBy?: string | null; last?: KeptSearchRanking | null },
): Promise<KeptSearchRanking> {
  const { app, presence, words } = key;
  const { nowSeconds, last } = input;
  const freshUntil = nowSeconds + input.freshSeconds;
  const failedBy = input.failedBy ?? null;
  const expiresAt = nowSeconds + (failedBy === null ? SEARCH_RANKING_HELD_SECONDS : SEARCH_APP_PAUSE.windowSeconds);
  const livesOn = last?.ranking && sameAnswer(last.ranking, answer) ? keptAtOf(last.ranking.id) : null;
  const results = await safeBatch(db, [
    livesOn !== null
      ? db.update(searchRankings).set({ freshUntil, expiresAt, installationRevision: app.revision }).where(sql`${searchIdentity(key)} AND ${searchRankings.keptAt} = ${livesOn}
          AND ${searchRankings.installationRevision} <= ${app.revision}`)
      // Only while none is fresh (of two first pages at one moment, both read the ranking that came first), and never
      // over an answer to newer settings: this one was asked under the old ones.
      : db.insert(searchRankings).select(sql`SELECT ${words}, ${presence}, ${app.pluginId}, ${app.provider}, CAST(${nowSeconds} AS INTEGER), CAST(${app.revision} AS INTEGER),
            CAST(${freshUntil} AS INTEGER), CAST(${expiresAt} AS INTEGER), ${failedBy}, CAST(${answer?.hasMore ? 1 : 0} AS INTEGER), ${answer?.correctedQuery ?? null}, ${answer ? JSON.stringify(answer.productIds) : null}
          WHERE NOT EXISTS (SELECT 1 FROM search_rankings AS fresh WHERE fresh.plugin_id = ${app.pluginId} AND fresh.provider = ${app.provider}
            AND fresh.presence = ${presence} AND fresh.words = ${words} AND fresh.expires_at > ${nowSeconds}
            AND (fresh.installation_revision > ${app.revision} OR (fresh.installation_revision = ${app.revision} AND fresh.fresh_until > ${nowSeconds})))`).onConflictDoNothing(),
    db.select(RANKING_COLUMNS).from(searchRankings).where(searchIdentity(key)).orderBy(desc(searchRankings.keptAt)).limit(1),
  ] as never) as unknown as unknown[];
  const [row] = results.at(-1) as RankingRow[];
  if (!row) throw new Error("A search app's answer was not kept.");
  return keptRankingOf(row, app.revision);
}
