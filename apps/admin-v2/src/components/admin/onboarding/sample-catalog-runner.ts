// Adds store setup's sample catalog through the product import, as a file
// import does: the API hands over the items (GET store-setup/sample-catalog),
// the import writes them in idempotent batches, and the image import attaches
// their photos. Running it again skips what is already there.
import {
  getApiV1AdminSettingsStoreSetupSampleCatalog,
  postApiV1AdminImportProductImages,
  postApiV1AdminImportProducts,
} from "@scalius/api-client/sdk";
import {
  PRODUCT_IMAGE_BATCH_DEFAULT,
  PRODUCT_IMPORT_BATCH_DEFAULT,
  productImageJobs,
  type ProductImportItem,
} from "@scalius/shared/store-transfer/products";
import { apiData } from "~/lib/api";
import { chunkImageJobs, runInBatches, runPool, type BatchResponse } from "../store-transfer/import-runner";

export interface SampleProgress {
  phase: "loading" | "products" | "photos";
  done: number;
  total: number;
}

export interface SampleOutcome {
  /** Products of the sample now in the store (created now or before). */
  products: number;
  photoFailures: number;
  /** False when stopped before the end. */
  completed: boolean;
}

interface ItemResult {
  ref: string;
  status: string;
  productId?: string | null;
}

/** The sample's import items (the API reads the source). */
export async function loadSampleCatalog(): Promise<ProductImportItem[]> {
  const data = await apiData(getApiV1AdminSettingsStoreSetupSampleCatalog());
  return data.items as ProductImportItem[];
}

export async function addSampleCatalog(
  items: readonly ProductImportItem[],
  options: { signal?: AbortSignal; onProgress?: (progress: SampleProgress) => void } = {},
): Promise<SampleOutcome> {
  const { signal, onProgress } = options;
  onProgress?.({ phase: "products", done: 0, total: items.length });
  const run = await runInBatches<ProductImportItem, ItemResult>(items, {
    size: PRODUCT_IMPORT_BATCH_DEFAULT,
    signal,
    send: async (batch) => (await apiData(postApiV1AdminImportProducts({ body: { mode: "create", dryRun: false, items: batch } }))) as unknown as BatchResponse<ItemResult>,
    onProgress: ({ done, total }) => onProgress?.({ phase: "products", done, total }),
  });
  // Created now, or already there from an earlier run (skipped with its id).
  const byRef = new Map(items.map((item) => [item.ref, item]));
  const placed = run.results.filter((result) => result.productId && (result.status === "created" || result.status === "skipped"));
  if (!run.completed) return { products: placed.length, photoFailures: 0, completed: false };

  const jobs = chunkImageJobs(placed.flatMap((result) => {
    const item = byRef.get(result.ref);
    return item && item.images.length > 0 ? [{ productId: result.productId!, images: productImageJobs(item) }] : [];
  }), PRODUCT_IMAGE_BATCH_DEFAULT);
  const total = jobs.reduce((sum, job) => sum + job.images.length, 0);
  let done = 0;
  let photoFailures = 0;
  onProgress?.({ phase: "photos", done, total });
  await runPool(jobs, 3, async (job) => {
    // An image the server had no time for comes back pending: send those again.
    let pending = job;
    for (let attempt = 0; attempt < 3 && pending.images.length > 0; attempt += 1) {
      try {
        const data = await apiData(postApiV1AdminImportProductImages({ body: { items: [pending] } }));
        const answered = data.results[0]?.images ?? [];
        photoFailures += answered.filter((image) => image.status === "failed").length;
        const again = new Set(answered.filter((image) => image.status === "pending").map((image) => image.url));
        pending = { ...pending, images: pending.images.filter((image) => again.has(image.url)) };
      } catch {
        photoFailures += pending.images.length;
        pending = { ...pending, images: [] };
      }
    }
    photoFailures += pending.images.length;
    done += job.images.length;
    onProgress?.({ phase: "photos", done, total });
  }, signal);
  return { products: placed.length, photoFailures, completed: !signal?.aborted };
}
