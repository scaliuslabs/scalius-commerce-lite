/**
 * A brand-new deployment behind the real `ApiWorker`: the migrated schema and
 * the Platform URLs, nothing else (no theme row, no menus, pages, policies,
 * categories or products). Test-only; the API's fresh-store test reads its
 * public parts, and the storefront's renders its pages against it
 * (apps/storefront/src/lib/route-tests/fresh-store.render.test.ts).
 */
// Extends zod with .openapi() before the shared theme schemas load (the routes need it).
import "@hono/zod-openapi";
import { importProducts } from "@scalius/core/modules/store-transfer";
import { rebuildCatalogProjections } from "@scalius/core/modules/products";
import { sampleImportItem } from "@scalius/shared/store-transfer/sample-catalog";

import { createFreePlanStore, STORE, type FreePlanStore } from "./free-plan-store";

export { STORE as FRESH_STORE };

export interface FreshStore {
  store: FreePlanStore;
  /** Every request the storefront makes, answered by the Worker (Cache API included). */
  fetch(request: Request): Promise<Response>;
  /** One public read's JSON body (`data` of the envelope) and status. */
  read<T = unknown>(path: string): Promise<{ status: number; data: T }>;
  /** A small sample catalog, as the dashboard's sample import makes it: 2 products in each of 3 categories, the first with one photo. */
  importSampleCatalog(): Promise<void>;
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
  const store = await createFreePlanStore();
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
        stock: 10,
        images: [],
        ...product,
      }, product.category));
      const imported = await importProducts(store.db, { mode: "create", dryRun: false, items });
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
    close: () => store.close(),
  };
}
