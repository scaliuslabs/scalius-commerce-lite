/**
 * A brand-new deployment behind the real `ApiWorker`: the migrated schema and
 * the Platform URLs, nothing else (no theme row, no menus, pages, policies,
 * categories or products). Test-only; the API's fresh-store test reads its
 * public parts, and the storefront's renders its pages against it
 * (apps/storefront/src/lib/route-tests/fresh-store.render.test.ts).
 */
// Extends zod with .openapi() before the shared theme schemas load (the routes need it).
import "@hono/zod-openapi";
import { importSampleProducts } from "@scalius/core/modules/onboarding";
import { rebuildCatalogProjections } from "@scalius/core/modules/products";
import { PRODUCT_IMPORT_BATCH_MAX } from "@scalius/shared/store-transfer/products";
import { sampleImportItem } from "@scalius/shared/store-transfer/sample-catalog";
import type { StorefrontThemeDocument } from "@scalius/shared/storefront-theme";

import { createCapacityStore, STORE, type CapacityStore } from "./capacity-store";

export { STORE as FRESH_STORE };

export interface FreshStore {
  store: CapacityStore;
  /** Every request the storefront makes, answered by the Worker (Cache API included). */
  fetch(request: Request): Promise<Response>;
  /** One public read's JSON body (`data` of the envelope) and status. */
  read<T = unknown>(path: string): Promise<{ status: number; data: T }>;
  /** A small sample catalog, through the dashboard's sample import: 2 products in each of 3 categories (on show, sold out), the first with one photo. */
  importSampleCatalog(): Promise<void>;
  /** `count` products of one category, through the same import, nothing sold. */
  importProducts(count: number): Promise<void>;
  /** Makes a theme document the live one. */
  publishTheme(theme: StorefrontThemeDocument): void;
  close(): void;
}

/** Six products in three categories, shaped by the sample catalog's own mapping (no remote images). */
export const FRESH_STORE_SAMPLE = [
  { id: 1, title: "Cotton Panjabi", category: "Panjabi", price: 20 },
  { id: 2, title: "Linen Panjabi", category: "Panjabi", price: 25, discountPercentage: 10 },
  { id: 3, title: "Jamdani Saree", category: "Saree", price: 60 },
  { id: 4, title: "Tant Saree", category: "Saree", price: 30 },
  { id: 5, title: "Clay Mug", category: "Home", price: 4 },
  { id: 6, title: "Nakshi Cushion", category: "Home", price: 9 },
] as const;

export async function createFreshStore(): Promise<FreshStore> {
  const store = await createCapacityStore();
  // The Worker's Cache API for every invocation; the meter's `measure` would also swap `fetch`.
  // Installed while any call runs (a page's reads may overlap), then put back.
  const global = globalThis as { caches?: unknown };
  let running = 0;
  let original: unknown;
  const call = async (request: Request) => {
    if (running++ === 0) {
      original = global.caches;
      global.caches = store.meter.caches;
    }
    try {
      const response = await store.worker.fetch(request);
      await store.meter.settle();
      return response;
    } finally {
      if (--running === 0) global.caches = original;
    }
  };
  return {
    store,
    fetch: call,
    async read<T>(path: string) {
      const response = await call(new Request(`${STORE.api}${path}`));
      const body = await response.json().catch(() => null) as { data?: T } | null;
      return { status: response.status, data: body?.data as T };
    },
    async importSampleCatalog() {
      const items = FRESH_STORE_SAMPLE.map((product) => sampleImportItem({
        description: `${product.title} for the fresh-store test.`,
        discountPercentage: 0,
        images: [],
        ...product,
      }, product.category));
      const imported = await importSampleProducts(store.db, items);
      const failed = imported.results.filter((result) => result.status !== "created");
      if (failed.length > 0) throw new Error(`Sample import failed: ${JSON.stringify(failed)}`);
      // One photo on the first product (the sample import attaches remote photos in a later step).
      const first = imported.results[0]!.productId!;
      store.sqlite.exec(`
        INSERT INTO media (id, filename, kind, object_key, size, mime_type, status, width, height, variant_width)
          VALUES ('media_fresh_1', 'panjabi.jpg', 'image', 'media/panjabi.jpg', 1, 'image/jpeg', 'ready', 1200, 1200, 1200);
        INSERT INTO product_media (id, product_id, media_id, is_primary, sort_order) VALUES ('pmed_fresh_1', '${first}', 'media_fresh_1', 1, 0);
      `);
      await rebuildCatalogProjections(store.db);
    },
    async importProducts(count) {
      const items = Array.from({ length: count }, (_, index) => sampleImportItem({
        id: 100 + index, title: `Product ${index + 1}`, category: "Home", price: 10 + index, description: "For the fresh-store test.", discountPercentage: 0, images: [],
      }, "Home"));
      for (let start = 0; start < items.length; start += PRODUCT_IMPORT_BATCH_MAX) {
        const imported = await importSampleProducts(store.db, items.slice(start, start + PRODUCT_IMPORT_BATCH_MAX));
        const failed = imported.results.filter((result) => result.status !== "created");
        if (failed.length > 0) throw new Error(`Import failed: ${JSON.stringify(failed)}`);
      }
      await rebuildCatalogProjections(store.db);
    },
    publishTheme(theme) {
      store.sqlite.prepare("INSERT INTO theme_settings (id, colors) VALUES ('default', ?) ON CONFLICT(id) DO UPDATE SET colors = excluded.colors")
        .run(JSON.stringify(theme));
    },
    close: () => store.close(),
  };
}
