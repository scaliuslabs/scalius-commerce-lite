// What a store's searches show when a search app ranks them, on every
// database: the app's order, the store's own work over its products, one
// ranking for every page, and the product events an index follows.
// search-app.d1.test.ts and its PostgreSQL twin run it.
import { sql } from "drizzle-orm";
import { expect } from "vitest";
import type { Database } from "@scalius/database/client";
import { PLUGIN_API_VERSION } from "@scalius/shared/plugins/api-version";
import type { SearchRanking } from "../products";
import { rebuildCatalogProjections } from "../products/catalog-projections";
import { activatePlugin, deactivatePlugin, installPlugin, updatePluginInstallation } from "../plugins";
import { catalogDocument } from "../settings";
import { deleteResourceTranslation, saveTranslations } from "../translations";
import { getPublicSearchFacets, resolvePublicAttributeFilters } from "./facets";
import { feedCursorRankingId, getStorefrontFeedProducts } from "./feed";
import { getStorefrontBrandProducts, getStorefrontCategoryProducts, getStorefrontCollectionProducts, getStorefrontProducts } from "./listing";
import {
  answeringSearchApp, keepSearchRanking, noteSearchAppAnswer, noteSearchAppFailure, readNamedSearchRanking, readSearchRanking, readStoreSearchApps, searchAppAnswerOf, searchAppAsksReleased,
  searchAppAsksToday, searchAppPaused, takeSearchAppAsk, type SearchAppAnswer, type SearchRankingKey,
} from "./search-app";
import { search } from "./site-search";

const PRODUCTS = 90;
const id = (index: number) => `p_${String(index).padStart(3, "0")}`;

/** Ninety shirts: prices rise with the number; every ninth a draft; colours, two categories, two brands. The words "quiet evening" are in none. */
const SEARCH_APP_STORE = `
  INSERT INTO categories (id, name, slug, status) VALUES ('cat_a', 'Shirts', 'shirts', 'published'), ('cat_b', 'Caps', 'caps', 'published');
  INSERT INTO brands (id, name, slug, status) VALUES ('brd_one0000001', 'One', 'one', 'published'), ('brd_two0000001', 'Two', 'two', 'published');
  INSERT INTO products (id, name, description, slug, price_minor, category_id, brand_id, is_active, created_at) VALUES
${Array.from({ length: PRODUCTS }, (_, index) => index + 1).map((i) =>
    `('${id(i)}', 'Shirt ${i}', 'Plain.', 'shirt-${i}', ${1000 * i}, '${i % 3 === 0 ? "cat_b" : "cat_a"}', '${i % 2 === 0 ? "brd_one0000001" : "brd_two0000001"}', ${i % 9 === 0 ? 0 : 1}, ${1_700_000_000 + i})`).join(",\n")};
  INSERT INTO product_variants (id, product_id, sku, price_minor, stock, is_default, track_inventory)
  SELECT 'v' || substr(id, 2), id, 'SKU' || substr(id, 2), price_minor, 5, 1, 1 FROM products;`;

const listing = (db: Database, ranking: SearchRanking | null, params: Record<string, unknown> = {}) =>
  getStorefrontProducts(db, { search: "quiet evening", limit: 20, attributeFilters: [], ranking, ...params } as Parameters<typeof getStorefrontProducts>[1]);
const idsOf = (result: { products: Array<{ id: string }> }) => result.products.map((product) => product.id);
const ranked = (productIds: string[], more: Partial<SearchRanking> = {}): SearchRanking => ({ id: "t5k3z9", productIds, hasMore: false, correctedQuery: null, ...more });

/** 80 of the store's products in an order nothing in the store has, drafts and strangers among them. */
const NAMED = [...Array.from({ length: 80 }, (_, index) => id(((index * 37) % PRODUCTS) + 1)), "p_gone", "p_of_another_store"];
const isPublic = (productId: string) => /^p_\d{3}$/.test(productId) && Number(productId.slice(2)) % 9 !== 0;
const VISIBLE = NAMED.filter(isPublic);

export async function walkSearchApp(db: Database, exec: (statement: string) => Promise<unknown>): Promise<void> {
  await exec(SEARCH_APP_STORE);
  await rebuildCatalogProjections(db, { limit: 2_000 });

  // ── The app's order, page after page: no product twice, none lost ──
  const ranking = ranked(NAMED);
  const paged: string[] = [];
  for (let page = 1; page <= 5; page += 1) paged.push(...idsOf(await listing(db, ranking, { page })));
  expect(paged).toEqual(VISIBLE);
  const first = await listing(db, ranking);
  expect(first).toMatchObject({ sort: "relevance", correctedQuery: null, pagination: { total: VISIBLE.length, totalIsCapped: false } });
  expect(idsOf(await listing(db, ranking, { page: 99 }))).toEqual([]);
  // An unfinished list says so, whatever a filter leaves of it.
  expect(first.pagination.coversEveryMatch).toBe(true);
  expect((await listing(db, ranked(NAMED, { hasMore: true }))).pagination).toMatchObject({ total: VISIBLE.length, totalIsCapped: true, coversEveryMatch: false });
  expect((await listing(db, ranked(NAMED, { hasMore: true }), { maxPrice: 200 })).pagination.totalIsCapped).toBe(true);
  // The app's own correction, never one of the store's.
  expect((await listing(db, ranked(NAMED, { correctedQuery: "quiet evenings" }))).correctedQuery).toBe("quiet evenings");
  // Without a ranking the words find nothing: built-in search answers. The page names who answered only while an app is on.
  const builtIn = await listing(db, null);
  expect(builtIn.pagination.total).toBe(0);
  expect(builtIn.pageInfo).not.toHaveProperty("rankingId");
  expect((await listing(db, ranking, { rankedBy: ranking.id })).pageInfo).toMatchObject({ hasNextPage: true, rankingId: ranking.id });

  // ── Everything else is the store's own work over the app's products ──
  const price = (productId: string) => Number(productId.slice(2)) * 10;
  const cheapest = [...VISIBLE].sort((left, right) => price(left) - price(right));
  expect(idsOf(await listing(db, ranking, { sort: "price-asc" }))).toEqual(cheapest.slice(0, 20));
  expect(first.priceRange).toEqual({ min: price(cheapest[0]!), max: price(cheapest.at(-1)!) });
  const between = await listing(db, ranking, { minPrice: 200, maxPrice: 500 });
  expect(idsOf(between)).toEqual(VISIBLE.filter((productId) => price(productId) >= 200 && price(productId) <= 500).slice(0, 20));
  const attributeFilters = await resolvePublicAttributeFilters(db, { brand: "one" }, []);
  const ofOne = VISIBLE.filter((productId) => Number(productId.slice(2)) % 2 === 0);
  const filtered = await listing(db, ranking, { attributeFilters });
  expect(idsOf(filtered)).toEqual(ofOne.slice(0, 20));
  expect(filtered.pagination.total).toBe(ofOne.length);
  // A facet counts the app's products, its own selection aside.
  const brandCounts = (facets: Awaited<ReturnType<typeof listing>>["facets"]) =>
    Object.fromEntries(facets.find((facet) => facet.kind === "brand")!.values.map((value) => [value.label, value.count]));
  const counts = { One: ofOne.length, Two: VISIBLE.length - ofOne.length };
  expect(brandCounts(first.facets)).toEqual(counts);
  expect(brandCounts(filtered.facets)).toEqual(counts);
  expect(brandCounts((await getPublicSearchFacets(db, "quiet evening", undefined, ranking)).facets)).toEqual(counts);

  // ── A search inside a listing ──
  const caps = VISIBLE.filter((productId) => Number(productId.slice(2)) % 3 === 0);
  const params = { search: "quiet evening", ranking, limit: 50, attributeFilters: [] };
  const newest = (productIds: string[]) => [...productIds].sort().reverse();
  const category = { id: "cat_b", name: "Caps", slug: "caps", description: null, imageUrl: null, metaTitle: null, metaDescription: null, canonicalPath: null, noIndex: false, excludeFromSitemap: false, createdAt: null };
  // A category or brand page keeps its own order until the buyer picks best match.
  expect(idsOf(await getStorefrontCategoryProducts(db, category, params))).toEqual(newest(caps));
  expect(idsOf(await getStorefrontCategoryProducts(db, category, { ...params, sort: "relevance" }))).toEqual(caps);
  expect(idsOf(await getStorefrontBrandProducts(db, { id: "brd_one0000001" }, { ...params, sort: "relevance" }))).toEqual(ofOne);
  expect(idsOf(await getStorefrontCollectionProducts(db, { categoryIds: ["cat_b"] }, params))).toEqual(caps);

  // ── Suggestions and agents ──
  expect(idsOf(await search(db, "quiet evening", { limit: 8, productIds: NAMED }))).toEqual(VISIBLE.slice(0, 8));
  const agents: string[] = [];
  const agentParams = { search: "quiet evening", limit: 30, channel: "sc_agents" as const };
  for (let cursor: string | undefined, page = 0; page < 10; page += 1) {
    const read = await getStorefrontFeedProducts(db, { ...agentParams, ranking, cursor });
    agents.push(...idsOf(read));
    cursor = read.pagination.cursor;
    if (!cursor) break;
    // A ranked search never goes on in another order.
    expect(feedCursorRankingId(cursor)).toBe(ranking.id);
    for (const other of [undefined, { ...ranking, id: "t5k400" }]) await expect(getStorefrontFeedProducts(db, { ...agentParams, cursor, ranking: other })).rejects.toMatchObject({ code: "invalid_cursor" });
  }
  expect(agents).toEqual(VISIBLE);

  await walkKeptRankings(db, exec);
  await walkAppBounds(db);
  await walkCountCarriedOver(db, exec);
  await walkTranslationEvents(db, exec);
}

const NOW = 1_800_000_000;

/** One answer serves a search until it ends; a second app never takes over; the day's questions are counted. */
async function walkKeptRankings(db: Database, exec: (statement: string) => Promise<unknown>): Promise<void> {
  const install = (pluginId: string, installedAt: number) => exec(`
    INSERT INTO plugin_installations (plugin_id, version, source, bundle_sha256, manifest_json, grant_json, grant_key, status, installed_at)
      VALUES ('${pluginId}', '1.0.0', 'upload', '${"a".repeat(64)}', '{}', '{}', 'k', 'active', ${installedAt});
    INSERT INTO plugin_registrations (kind, name, plugin_id) VALUES ('provider', 'search', '${pluginId}');`);
  const answering = async () => answeringSearchApp(await readStoreSearchApps(db));
  expect(await answering()).toBeNull();
  await install("zeta.search", 100);
  await install("acme.search", 200);
  // Nothing chosen: the one installed first, whatever its name.
  expect(await answering()).toMatchObject({ pluginId: "zeta.search", provider: "", asks: 0, failures: 0, openUntil: null });
  await catalogDocument.write(db, { searchProvider: "acme.search:main" });
  expect(await answering()).toMatchObject({ pluginId: "acme.search", provider: "acme.search:main" });
  await exec("UPDATE plugin_installations SET status = 'disabled' WHERE plugin_id = 'acme.search'");
  // The chosen app is off: built-in search, never the other app.
  expect(await answering()).toBeNull();
  await exec("UPDATE plugin_installations SET status = 'active' WHERE plugin_id = 'acme.search'");
  await catalogDocument.write(db, { searchProvider: "builtin" });
  expect(await answering()).toBeNull();
  await catalogDocument.write(db, { searchProvider: "acme.search:main", searchAppDailyAsks: 100 });

  const app = (await answering())!;
  const key: SearchRankingKey = { app, presence: "", words: "quiet evening" };
  const read = async (from: SearchRankingKey, nowSeconds = NOW) => (await readSearchRanking(db, from, nowSeconds)).kept;
  const named = async (id: string, nowSeconds: number, from: Pick<SearchRankingKey, "presence" | "words"> = key) => (await readNamedSearchRanking(db, from, id, nowSeconds))?.ranking;
  const keep = (answer: SearchAppAnswer | null, nowSeconds: number, more: Partial<Parameters<typeof keepSearchRanking>[3]> = {}) =>
    keepSearchRanking(db, key, answer, { nowSeconds, freshSeconds: 300, ...more });
  expect(await readSearchRanking(db, key, NOW)).toEqual({ kept: null, market: { marketId: "mkt_backup", locale: "en" } });
  // The answer only names what buyers see: strangers and drafts alone are no answer.
  expect(await searchAppAnswerOf(db, { productIds: ["p_009", "p_gone"] }, 100)).toBeNull();
  expect(await searchAppAnswerOf(db, { productIds: [] }, 100)).toBeNull();
  expect(await searchAppAnswerOf(db, { productIds: ["p_002", "p_001", "p_002"] }, 100)).toEqual({ productIds: ["p_002", "p_001"], hasMore: false, correctedQuery: null });
  expect(await searchAppAnswerOf(db, { productIds: ["p_002", "p_001"], correctedQuery: "evening" }, 2)).toEqual({ productIds: ["p_002", "p_001"], hasMore: true, correctedQuery: "evening" });

  // Two first pages at the same moment: both draw the ranking that was kept first.
  const answers: SearchAppAnswer[] = [{ productIds: ["p_001", "p_002"], correctedQuery: "evening", hasMore: true }, { productIds: ["p_002", "p_001"], correctedQuery: null, hasMore: false }];
  const [left, right] = await Promise.all(answers.map((answer) => keep(answer, NOW)));
  expect(left).toEqual(right);
  const first = left!.ranking!;
  expect(left).toEqual({ ranking: { id: NOW.toString(36), ...answers.find((answer) => answer.hasMore === first.hasMore) }, freshUntil: NOW + 300, expiresAt: NOW + 1_800, current: true });
  expect(await read(key)).toEqual(left);
  // Another language and other words are other searches; another release's answer is not this one's.
  for (const other of [{ ...key, presence: "bn-bd" }, { ...key, words: "quiet" }]) expect(await read(other)).toBeNull();
  expect(await read({ ...key, app: { ...app, revision: app.revision + 1 } })).toMatchObject({ current: false });
  // A late "no answer" does not take a live one's place.
  expect(await keep(null, NOW + 10, { freshSeconds: 60 })).toEqual(left);

  // Asked again, the app says the same: the ranking lives on, and no page loses its place.
  expect(await keep(first, NOW + 300, { last: left })).toEqual({ ...left, freshUntil: NOW + 600, expiresAt: NOW + 2_100 });
  // Its index changed: new searches read the new list; a search that began on the old one finds it by its id.
  const changed = { ...first, productIds: ["p_004", ...first.productIds] };
  const second = await keep(changed, NOW + 600, { last: await read(key, NOW + 600) });
  expect(second.ranking).toEqual({ ...changed, id: (NOW + 600).toString(36) });
  expect((await read(key, NOW + 700))?.ranking).toEqual(second.ranking);
  expect(await named(first.id, NOW + 700)).toEqual(first);
  // Not past its half hour, for other words or another language, or for an id nobody gave out.
  expect(await named(first.id, NOW + 2_100)).toBeUndefined();
  for (const other of [{ ...key, words: "quiet" }, { ...key, presence: "bn-bd" }]) expect(await named(first.id, NOW + 700, other)).toBeUndefined();
  for (const odd of ["zzzzzz", "x'--", "", "9".repeat(16)]) expect(await named(odd, NOW + 700)).toBeUndefined();
  // "No answer" is kept as an answer is.
  expect(await keep(null, NOW + 900, { freshSeconds: 60, last: second })).toEqual({ ranking: null, freshUntil: NOW + 960, expiresAt: NOW + 2_700, current: true });
  expect(await named(second.ranking!.id, NOW + 901)).toEqual(second.ranking);

  // Asked under old settings and late: it takes the place of no answer to the new ones, fresh or not.
  const late = { ...key, words: "late" };
  const newer = await keepSearchRanking(db, { ...late, app: { ...app, revision: app.revision + 1 } }, answers[0]!, { nowSeconds: NOW, freshSeconds: 300 });
  for (const nowSeconds of [NOW + 1, NOW + 400]) {
    expect((await keepSearchRanking(db, late, answers[1]!, { nowSeconds, freshSeconds: 300 })).ranking).toEqual(newer.ranking);
  }
  expect((await keepSearchRanking(db, late, answers[0]!, { nowSeconds: NOW + 401, freshSeconds: 300, last: newer }))).toMatchObject({ freshUntil: NOW + 300, current: false });
}

/** The day's questions are released over the day and counted before they are asked; several callers' failures pause the app. */
async function walkAppBounds(db: Database): Promise<void> {
  const settings = { ...(await catalogDocument.read(db)), searchAppDailyAsks: 100 };
  const app = async () => answeringSearchApp(await readStoreSearchApps(db))!;
  const midnight = Math.floor(NOW / 86_400) * 86_400 + 86_400;
  const take = async (nowSeconds: number) => takeSearchAppAsk(db, await app(), settings, nowSeconds);
  const takeAll = async (nowSeconds: number) => { let taken = 0; while (await take(nowSeconds)) taken += 1; return taken; };
  expect([0, 6, 12, 21, 22, 23.99].map((hour) => searchAppAsksReleased(settings, midnight + hour * 3_600))).toEqual([10, 35, 60, 97, 100, 100]);
  // Taken together, never more than there are.
  expect((await Promise.all(Array.from({ length: 25 }, () => take(midnight)))).filter(Boolean)).toHaveLength(10);
  expect(await takeAll(midnight + 6 * 3_600)).toBe(25);
  expect(searchAppAsksToday(await app(), midnight + 6 * 3_600)).toBe(35);
  expect(await takeAll(midnight + 86_399)).toBe(65);
  // What the request read may be old: the store's own count decides.
  expect(await takeSearchAppAsk(db, { ...(await app()), asks: 0 }, settings, midnight + 86_399)).toBe(false);
  // The next day begins again; a lowered limit does not change what was asked.
  expect(searchAppAsksToday(await app(), midnight + 86_400)).toBe(0);
  expect(await takeAll(midnight + 86_400)).toBe(10);

  let at = midnight + 90_000;
  const fail = async (words: string, failedBy: string, nowSeconds: number) => {
    const kept = await keepSearchRanking(db, { app: await app(), presence: "", words }, null, { nowSeconds, freshSeconds: 60, failedBy });
    // It says who asked for as long as that is counted, and no longer.
    expect(kept).toMatchObject({ ranking: null, freshUntil: nowSeconds + 60, expiresAt: nowSeconds + 120 });
    return noteSearchAppFailure(db, await app(), nowSeconds);
  };
  // One caller, however many words; pages count for two; the same word is one failure.
  for (let index = 0; index < 8; index += 1) expect(await fail(`one ${index}`, "aaaa", at)).toBe(false);
  for (let index = 0; index < 8; index += 1) expect(await fail(`page ${index}`, "", at)).toBe(false);
  expect(await app()).toMatchObject({ failures: 3, openUntil: null });
  expect(await fail("four", "bbbb", at)).toBe(false);
  // Two minutes on, those are forgotten.
  at += 121;
  for (const [index, caller] of ["aaaa", "bbbb", "cccc", "dddd"].entries()) expect(await fail(`late ${index}`, caller, at)).toBe(false);
  expect(await fail("late 5", "eeee", at)).toBe(true);
  expect(await app()).toMatchObject({ failures: 5, openUntil: at + 300 });
  expect(searchAppPaused(await app(), at + 299)).toBe(true);
  expect(searchAppPaused(await app(), at + 300)).toBe(false);
  // After the pause one failure is one failure.
  at += 301;
  expect(await fail("again", "aaaa", at)).toBe(false);
  expect(searchAppPaused(await app(), at)).toBe(false);
  // A good answer: what failed before it counts no more.
  for (const [index, caller] of ["bbbb", "cccc", "dddd"].entries()) expect(await fail(`more ${index}`, caller, at)).toBe(false);
  await noteSearchAppAnswer(db, await app(), at + 1);
  expect(await app()).toMatchObject({ failures: 0, openUntil: null });
  expect(await fail("last", "eeee", at + 2)).toBe(false);
}

/** Stopping an app, starting it and updating it leave the day's count; everything else about the registration starts anew. */
async function walkCountCarriedOver(db: Database, exec: (statement: string) => Promise<unknown>): Promise<void> {
  await exec(`INSERT INTO "user" (id, name, email, email_verified, role, is_super_admin) VALUES ('owner', 'Owner', 'owner@shop.test', 1, 'admin', 1)`);
  const pluginId = "count.search";
  const release = (version: string, providers: Record<string, unknown>) => ({
    manifest: { id: pluginId, name: "Count", version, apiVersion: PLUGIN_API_VERSION, description: "Searches.", author: { name: "Acme" }, events: ["product.updated"], providers },
    source: "upload" as const, bundleSha256: "b".repeat(64),
  });
  const searches = { search: [{ id: "main", name: "Main" }] };
  const state = async () => (await readStoreSearchApps(db)).apps.find((app) => app.pluginId === pluginId);
  const today = { asksDay: 20_000, asks: 42, failures: 0, openUntil: null };
  let { revision } = await installPlugin(db, { ...release("1.0.0", searches), actorUserId: "owner" });
  ({ revision } = await activatePlugin(db, pluginId, { actorUserId: "owner", expectedRevision: revision }));
  await exec(`UPDATE plugin_registrations SET asks_day = 20000, asks = 42, circuit_failures = 5, circuit_open_until = 9000000000 WHERE plugin_id = '${pluginId}' AND kind = 'provider'`);
  ({ revision } = await deactivatePlugin(db, pluginId, { expectedRevision: revision }));
  ({ revision } = await activatePlugin(db, pluginId, { actorUserId: "owner", expectedRevision: revision }));
  expect(await state()).toMatchObject(today);
  await exec(`UPDATE plugin_registrations SET circuit_failures = 5, circuit_open_until = 9000000000 WHERE plugin_id = '${pluginId}' AND kind = 'provider'`);
  ({ revision } = await updatePluginInstallation(db, pluginId, { ...release("1.1.0", searches), expectedRevision: revision }));
  expect(await state()).toMatchObject(today);
  // A release that searches no more leaves no registration of it.
  await updatePluginInstallation(db, pluginId, { ...release("1.2.0", {}), expectedRevision: revision });
  expect(await state()).toBeUndefined();
}

/** An index follows a product's text in every language. */
async function walkTranslationEvents(db: Database, exec: (statement: string) => Promise<unknown>): Promise<void> {
  await exec("INSERT INTO store_languages (locale, published) VALUES ('bn', 1); INSERT INTO event_demand (filter) VALUES ('product.translation_changed');");
  const heard = async () => {
    const rows = (await db.all<unknown>(sql`SELECT data FROM event_outbox WHERE topic = 'product.translation_changed' ORDER BY id`))
      .map((row) => JSON.parse(String(Array.isArray(row) ? row[0] : (row as { data: string }).data)) as Record<string, unknown>);
    await exec("DELETE FROM event_outbox");
    return rows;
  };
  const changed = [{ productId: "p_001", locale: "bn", marketId: null }];
  const save = (type: "product" | "category", resourceId: string, name: string) => saveTranslations(db, { locale: "bn", marketId: null, entries: [{ type, id: resourceId, fields: { name } }] });
  await save("product", "p_001", "শার্ট");
  expect(await heard()).toEqual(changed);
  await save("product", "p_001", "নীল শার্ট");
  expect(await heard()).toEqual(changed);
  // The store's own bookkeeping, another kind's text, and the same words written in another order are no news of a product.
  await exec("UPDATE translations SET search_name = 'x'");
  await exec(`UPDATE translations SET fields = '{"name":"a","description":"b"}'`);
  expect(await heard()).toEqual(changed);
  await exec(`UPDATE translations SET fields = '{ "description": "b", "name": "a" }'`);
  await save("category", "cat_a", "শার্ট");
  expect(await heard()).toEqual([]);
  await deleteResourceTranslation(db, "product", "p_001", { locale: "bn" });
  expect(await heard()).toEqual(changed);
}
