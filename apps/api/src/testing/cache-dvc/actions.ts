/**
 * Curated real writes: the application's own services, so the harness also
 * covers the multi-table shapes they commit in one batch (projection
 * refreshes appended to product and stock writes, the category tree
 * triggers, soft-deletes and restores). Raw row mutations cover every table;
 * these cover the combinations.
 *
 * Every action reads the current revision it must claim, so it is valid
 * against whatever state the random walk produced; a refused write
 * (conflict, validation) is a no-op that the harness counts.
 */
import type { DatabaseSync } from "node:sqlite";
import type { Database } from "@scalius/database/client";
import {
  catalogProjectionRefreshStatements,
  rebuildCatalogProjections,
} from "@scalius/core/modules/products";
import { bulkUpdateProducts, deleteProduct, restoreProduct } from "@scalius/core/modules/product-admin";
import { adjustStock } from "@scalius/core/modules/inventory";
import { moveCategory } from "@scalius/core/modules/categories";
import { refreshProductRecommendations, refreshProductSalesStats } from "@scalius/core/modules/catalog";
import { assignThemeLayout, catalogDocument, getThemeWorkspace, publishThemeDraft, saveThemeDraft, saveThemePageDraft } from "@scalius/core/modules/settings";
import { STOREFRONT_DEFAULT_LISTING_SORTS } from "@scalius/shared/listing-sorts";
import { removeStorefrontLayout, storefrontLayoutList } from "@scalius/shared/storefront-theme";
import { setProductChannels, setProductPublications, updateSalesChannel } from "@scalius/core/modules/sales-channels";
import { updatePage } from "@scalius/core/modules/pages";
import { getMarket, updateMarket } from "@scalius/core/modules/markets";
import { marketPriceListWrites } from "@scalius/core/modules/price-lists";
import { LIST_PRICE_CHOICES } from "@scalius/shared/market-pricing";
import { backfillSearchText, reindexFts5Slice } from "@scalius/core/search";
import { storeLimits } from "@scalius/shared/capacity";
import { DVC_SEARCH_WORDS, everySectionTheme } from "./seed-store";
import type { Rng } from "./rng";

export interface CuratedAction {
  readonly name: string;
  readonly weight: number;
  run(context: ActionContext): Promise<string | null>;
}

interface ActionContext {
  readonly sqlite: DatabaseSync;
  readonly db: Database;
  readonly rng: Rng;
}

function ids(sqlite: DatabaseSync, sql: string): string[] {
  return (sqlite.prepare(sql).all() as Array<{ id: string }>).map((row) => row.id);
}

function productClaim(sqlite: DatabaseSync, id: string): { id: string; expectedAggregateRevision: number } | null {
  const row = sqlite.prepare("SELECT aggregate_revision AS revision FROM products WHERE id = ?").get(id) as { revision: number } | undefined;
  return row ? { id, expectedAggregateRevision: Number(row.revision) } : null;
}

/** Rich text that holds a search word in plain text, inside markup only, or not at all. */
function richTextWith(rng: Rng): string {
  const word = rng.pick(DVC_SEARCH_WORDS);
  return rng.pick([
    `<p>Edited, ${word} inside.</p>`,
    `<p class="${word}">Edited.</p>`,
    "<p>Edited, no search word.</p>",
  ]);
}

export const CURATED_ACTIONS: readonly CuratedAction[] = [
  {
    // Online store -> Preferences: the order bare listings open in. Every cached listing that
    // took the default (category, collection, brand, browse-all) must be read again; one that
    // named its order, or a picked collection with its own, must not change.
    name: "default-listing-sort",
    weight: 3,
    async run({ db, rng }) {
      const defaultListingSort = rng.pick(STOREFRONT_DEFAULT_LISTING_SORTS);
      const written = await catalogDocument.write(db, { defaultListingSort });
      return `catalogDocument.write defaultListingSort=${defaultListingSort} revision=${written.revision}`;
    },
  },
  {
    // The scheduled search-text backfill's tick (search-text-backfill.ts): a bounded slice of
    // rows whose search text is missing, each filled (a word inside markup stops matching).
    name: "search-text-backfill",
    weight: 6,
    async run({ db, rng }) {
      // Up to a standard capacity tick's rows: the seed's rich text is a few rows in each of three tables, and a
      // slice reads them in table order, so a small slice alone would rarely reach pages.
      const limits = storeLimits().background.searchTextBackfill;
      const result = await backfillSearchText(db, { rows: rng.int(1, 20), characters: limits.characters });
      if (result.filled + result.unchanged + result.failed === 0) return null;
      return `backfillSearchText filled=${result.filled} unchanged=${result.unchanged} failed=${result.failed}`;
    },
  },
  {
    // The scheduled FTS5 fill's tick (fts5-reindex.ts): the seeded rows wait below their tables'
    // boundaries in the raw form (seed-store.ts); a slice converts the newest of them, which can
    // change what search finds (a filled search text, markup no longer indexed).
    name: "fts5-fill-slice",
    weight: 4,
    async run({ db, rng }) {
      const result = await reindexFts5Slice(db, { writes: rng.pick([4, 8, 40]), reads: rng.pick([1, 2, 5, 50]) });
      if (result.read === 0) return null;
      return `reindexFts5Slice read=${result.read} written=${result.written} ${Object.entries(result.progress).map(([table, at]) => `${table}=${at}`).join(" ")}`;
    },
  },
  {
    // A rich-text edit: a page through its write path (search text and revision written with
    // the content), a product's or category's description by SQL outside the write path (the
    // *_search_text_stale trigger clears its search text; the backfill fills it again).
    name: "rich-text-edit",
    weight: 4,
    async run({ sqlite, db, rng }) {
      const html = richTextWith(rng);
      const target = rng.pick(["page", "product", "category"] as const);
      if (target === "page") {
        const rows = sqlite.prepare("SELECT id, revision FROM pages WHERE deleted_at IS NULL").all() as Array<{ id: string; revision: number }>;
        if (rows.length === 0) return null;
        const page = rng.pick(rows);
        await updatePage(db, page.id, { expectedRevision: Number(page.revision), content: html, canonicalPath: undefined });
        return `updatePage ${page.id} content ${html}`;
      }
      const table = target === "product" ? "products" : "categories";
      const rows = ids(sqlite, `SELECT id FROM ${table} WHERE deleted_at IS NULL`);
      if (rows.length === 0) return null;
      const id = rng.pick(rows);
      sqlite.prepare(`UPDATE ${table} SET description = ? WHERE id = ?`).run(html, id);
      return `UPDATE ${table} SET description = ${html} WHERE id = ${id}`;
    },
  },
  {
    // A layout given to things of any kind at once (dashboard.theme.layout_assign): a product's own, a
    // category's for the products below it, a listing's, a page's.
    name: "layout-assign",
    weight: 5,
    async run({ sqlite, db, rng }) {
      const user = rng.pick(["products", "productCategories", "productCategories", "categories", "collections", "brands", "pages"] as const);
      const table = user === "productCategories" ? "categories" : user;
      const rows = ids(sqlite, `SELECT id FROM ${table} WHERE deleted_at IS NULL${user === "pages" ? " AND content_type = 'page'" : ""}`);
      if (rows.length === 0) return null;
      const kind = user === "products" || user === "productCategories" ? "product" as const : user === "pages" ? "page" as const : "collection" as const;
      const { draft, published } = await getThemeWorkspace(db);
      const layout = rng.pick([null, "default", ...[draft, published].flatMap(({ theme }) => storefrontLayoutList(theme, kind)).map(({ id }) => id)]);
      const chosen = rng.sample(rows, rng.int(1, Math.min(3, rows.length)));
      const { changed } = await assignThemeLayout(db, { kind, layout, things: { [user]: chosen } });
      return `assignThemeLayout ${user} ${chosen.join(",")} ${layout} changed=${changed}`;
    },
  },
  {
    name: "theme-page-draft-publish",
    weight: 2,
    async run({ db, rng }) {
      // A landing page edit (its own page) or a product page edit (the
      // document's product modules), saved to the draft and sometimes published.
      const workspace = await getThemeWorkspace(db);
      const { revision, basePublishedRevision } = workspace.draft;
      let saved: { revision: number };
      let what: string;
      if (rng.chance(0.5)) {
        const page = structuredClone(workspace.draft.theme.pages.landing.eid);
        if (!page) return null;
        page.title = page.title.endsWith("!") ? page.title.slice(0, -1) : `${page.title}!`;
        page.sections.reverse();
        saved = await saveThemePageDraft(db, { page: "landing", slug: "eid", value: page }, revision, basePublishedRevision);
        what = "landing";
      } else if (rng.chance(0.4)) {
        // A named layout: its sections turned round, or the layout removed while things still name it.
        const { theme } = workspace.draft;
        const wide = theme.layouts?.wide;
        const remove = !wide || rng.chance(0.2);
        const next = wide && !remove ? { ...theme, layouts: { ...theme.layouts, wide: { ...wide, sections: [...wide.sections].reverse() } } }
          : wide ? removeStorefrontLayout(theme, "wide", { inUse: true, use: rng.pick(["stage", "default", null]) })
            : { ...theme, layouts: { ...theme.layouts, wide: everySectionTheme().layouts!.wide! }, removedLayouts: undefined };
        saved = await saveThemeDraft(db, next, revision, basePublishedRevision);
        what = remove ? wide ? "layout removed" : "layout back" : "layout sections";
      } else {
        const theme = structuredClone(workspace.draft.theme);
        theme.blocks.product = { ...theme.blocks.product, below: [...theme.blocks.product.below].reverse() };
        saved = await saveThemeDraft(db, theme, revision, basePublishedRevision);
        what = "product modules";
      }
      if (rng.chance(0.5)) {
        await publishThemeDraft(db, workspace.published.revision, saved.revision);
        return `publishThemeDraft ${what}`;
      }
      return `saveThemeDraft ${what}`;
    },
  },
  {
    name: "adjust-stock",
    weight: 6,
    async run({ sqlite, db, rng }) {
      const variants = sqlite.prepare(
        "SELECT id, stock, reserved_stock AS reserved FROM product_variants WHERE deleted_at IS NULL AND track_inventory = 1",
      ).all() as Array<{ id: string; stock: number; reserved: number }>;
      if (variants.length === 0) return null;
      const variant = rng.pick(variants);
      // Walk across the bands: to zero, to the low level, back above it.
      const available = variant.stock - variant.reserved;
      const target = rng.pick([0, 1, 2, 3, 5, 12, available + 1, Math.max(0, available - 1)]);
      const delta = target - available;
      if (delta === 0 || variant.stock + delta < 0) return null;
      await adjustStock(db, variant.id, delta, `dvc-adjust-${String(rng.int(0, 2 ** 30)).padStart(10, "0")}`, "dvc property");
      return `adjustStock ${variant.id} ${delta > 0 ? "+" : ""}${delta}`;
    },
  },
  {
    // A bulk price run (routes/admin/resources-bulk.ts): field-level SKU
    // prices, the products' derived price and buyer state in one chunk batch.
    name: "bulk-set-prices",
    weight: 3,
    async run({ sqlite, db, rng }) {
      const variants = ids(sqlite, "SELECT id FROM product_variants WHERE deleted_at IS NULL");
      if (variants.length === 0) return null;
      const chosen = rng.sample(variants, rng.int(1, Math.min(4, variants.length)));
      const change = rng.chance(0.5)
        ? { mode: "percent" as const, percent: rng.pick([-20, -5, 5, 10, 25]) }
        : { mode: "amount" as const, amountMinor: rng.pick([-1_000, -100, 100, 500, 2_000]) };
      const { createBulkRun, advanceBulkRun } = await import("../../bulk-runs/engine");
      const { row } = await createBulkRun(db, { kind: "variants.set_prices", input: { variants: chosen.map((id) => ({ id })), change } }, {
        operationKey: `dvc-bulk-price-${String(rng.int(0, 2 ** 30)).padStart(10, "0")}`,
        createdBy: null,
        lease: true,
      });
      const after = await advanceBulkRun(db, row.id, 2);
      return `bulkSetPrices ${chosen.join(",")} ${JSON.stringify(change)} -> ${after?.status} changed=${after?.changed}`;
    },
  },
  {
    // A bulk stock run: counted quantities as ledger-v2 `adjusted` movements
    // in one stock command, across availability bands.
    name: "bulk-set-stock",
    weight: 3,
    async run({ sqlite, db, rng }) {
      const variants = sqlite.prepare(
        "SELECT id, reserved_stock AS reserved FROM product_variants WHERE deleted_at IS NULL AND track_inventory = 1 AND fulfillment_kind = 'physical'",
      ).all() as Array<{ id: string; reserved: number }>;
      if (variants.length === 0) return null;
      const chosen = rng.sample(variants, rng.int(1, Math.min(4, variants.length)));
      const items = chosen.map((variant) => ({ variantId: variant.id, quantity: variant.reserved + rng.pick([0, 1, 2, 3, 5, 12, 40]) }));
      const { createBulkRun, advanceBulkRun } = await import("../../bulk-runs/engine");
      const { row } = await createBulkRun(db, { kind: "variants.set_stock", input: { items } }, {
        operationKey: `dvc-bulk-stock-${String(rng.int(0, 2 ** 30)).padStart(10, "0")}`,
        createdBy: null,
        lease: true,
      });
      const after = await advanceBulkRun(db, row.id, 2);
      return `bulkSetStock ${items.map((item) => `${item.variantId}=${item.quantity}`).join(",")} -> ${after?.status} changed=${after?.changed}`;
    },
  },
  {
    name: "publish-toggle",
    weight: 2,
    async run({ sqlite, db, rng }) {
      const products = ids(sqlite, "SELECT id FROM products WHERE deleted_at IS NULL");
      if (products.length === 0) return null;
      const claim = productClaim(sqlite, rng.pick(products));
      if (!claim) return null;
      const active = rng.chance(0.5);
      await bulkUpdateProducts(db, [claim], { isActive: active });
      return `bulkUpdateProducts ${claim.id} isActive=${active}`;
    },
  },
  {
    // Sales channels (MARKETS-DESIGN D6): publish or unpublish products on a
    // channel the way the products list does (with the online store's buyer
    // state refreshed in the same batch).
    name: "channel-publish",
    weight: 2,
    async run({ sqlite, db, rng }) {
      const products = ids(sqlite, "SELECT id FROM products");
      const channels = ids(sqlite, "SELECT id FROM sales_channels");
      if (products.length === 0 || channels.length === 0) return null;
      const productIds = rng.sample(products, rng.int(1, 3));
      const channelIds = rng.sample(channels, rng.int(1, 2));
      const action = rng.chance(0.5) ? "publish" : "unpublish";
      await setProductPublications(db, { productIds, channelIds, action });
      return `setProductPublications ${action} ${productIds.join(",")} on ${channelIds.join(",")}`;
    },
  },
  {
    // The product page's Publishing card: exactly these channels.
    name: "channel-set",
    weight: 1,
    async run({ sqlite, db, rng }) {
      const products = ids(sqlite, "SELECT id FROM products");
      const channels = ids(sqlite, "SELECT id FROM sales_channels");
      if (products.length === 0) return null;
      const productId = rng.pick(products);
      const channelIds = rng.sample(channels, rng.int(0, channels.length));
      await setProductChannels(db, productId, channelIds);
      return `setProductChannels ${productId} -> ${channelIds.join(",") || "(none)"}`;
    },
  },
  {
    // Link or unlink a location: what a channel sells moves for every product.
    name: "channel-locations",
    weight: 1,
    async run({ sqlite, db, rng }) {
      const channels = ids(sqlite, "SELECT id FROM sales_channels");
      const locations = ids(sqlite, "SELECT id FROM inventory_locations WHERE status = 'active'");
      if (channels.length === 0 || locations.length === 0) return null;
      const channelId = rng.pick(channels);
      const locationIds = rng.sample(locations, rng.int(1, locations.length));
      await updateSalesChannel(db, channelId, { locationIds });
      return `updateSalesChannel ${channelId} locations=${locationIds.join(",")}`;
    },
  },
  {
    name: "product-category-move",
    weight: 2,
    async run({ sqlite, db, rng }) {
      const products = ids(sqlite, "SELECT id FROM products WHERE deleted_at IS NULL");
      const categories = ids(sqlite, "SELECT id FROM categories WHERE deleted_at IS NULL");
      if (products.length === 0 || categories.length === 0) return null;
      const claim = productClaim(sqlite, rng.pick(products));
      if (!claim) return null;
      const categoryId = rng.pick(categories);
      await bulkUpdateProducts(db, [claim], { categoryId });
      return `bulkUpdateProducts ${claim.id} categoryId=${categoryId}`;
    },
  },
  {
    name: "trash-restore",
    weight: 1,
    async run({ sqlite, db, rng }) {
      const products = sqlite.prepare("SELECT id, deleted_at AS deletedAt FROM products").all() as Array<{ id: string; deletedAt: number | null }>;
      if (products.length === 0) return null;
      const product = rng.pick(products);
      const claim = productClaim(sqlite, product.id)!;
      if (product.deletedAt === null) {
        await deleteProduct(db, product.id, claim.expectedAggregateRevision);
        return `deleteProduct ${product.id}`;
      }
      await restoreProduct(db, product.id, claim.expectedAggregateRevision);
      return `restoreProduct ${product.id}`;
    },
  },
  {
    // Settings -> Markets: a new currency prices the market's lists in the same save, marking the store and not each price.
    name: "market-currency",
    weight: 2,
    async run({ sqlite, db, rng }) {
      const [id] = ids(sqlite, "SELECT id FROM markets WHERE id = 'mkt_dvc_india'");
      if (!id) return null;
      const { revision, currencyCode } = await getMarket(db, id);
      const to = rng.pick(["INR", "USD", "BDT"].filter((code) => code !== currencyCode));
      const choice = rng.pick(LIST_PRICE_CHOICES);
      await updateMarket(db, id, { expectedRevision: revision, currencyCode: to, ...(to === "BDT" ? {} : { fxRate: to === "INR" ? "0.7" : "0.0082" }) }, { chargeable: "any" },
        (change) => marketPriceListWrites(db, change, choice));
      return `updateMarket ${id} ${currencyCode} -> ${to} (${choice})`;
    },
  },
  {
    name: "category-tree-move",
    weight: 2,
    async run({ sqlite, db, rng }) {
      const categories = sqlite.prepare("SELECT id, revision FROM categories WHERE deleted_at IS NULL").all() as Array<{ id: string; revision: number }>;
      if (categories.length < 2) return null;
      const category = rng.pick(categories);
      const parents = categories.filter((each) => each.id !== category.id).map((each) => each.id);
      const parentId = rng.chance(0.25) ? null : rng.pick(parents);
      await moveCategory(db, category.id, { expectedRevision: Number(category.revision), parentId } as never);
      return `moveCategory ${category.id} -> ${parentId ?? "(root)"}`;
    },
  },
  {
    name: "projection-refresh",
    weight: 3,
    async run({ sqlite, db, rng }) {
      const products = ids(sqlite, "SELECT id FROM products");
      if (products.length === 0) return null;
      const chosen = rng.sample(products, rng.int(1, 3));
      await db.batch(catalogProjectionRefreshStatements(db, chosen, { facets: true }) as never);
      return `catalogProjectionRefresh ${chosen.join(",")}`;
    },
  },
  {
    name: "projection-rebuild",
    weight: 0.3,
    async run({ db }) {
      await rebuildCatalogProjections(db);
      return "rebuildCatalogProjections";
    },
  },
  {
    name: "soft-refresh",
    weight: 0.5,
    async run({ sqlite, db, rng }) {
      if (rng.chance(0.5)) {
        await refreshProductSalesStats(db);
        return "refreshProductSalesStats";
      }
      const products = ids(sqlite, "SELECT id FROM products");
      await refreshProductRecommendations(db, rng.sample(products, 3));
      return "refreshProductRecommendations";
    },
  },
];
