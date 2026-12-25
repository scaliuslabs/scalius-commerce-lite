// How many products and images one import request carries, and a product's image
// jobs, without the import schemas (products.ts).
import type { ProductImageBatch, ProductImportItem } from "./products";

/** Products per request; the server may still stop early and hand back the rest. */
export const PRODUCT_IMPORT_BATCH_MAX = 50;
/** What the dashboard sends per request (well under the request byte ceiling). */
export const PRODUCT_IMPORT_BATCH_DEFAULT = 10;

/** Images fetched per request (each is a remote download and an upload). */
export const PRODUCT_IMAGE_BATCH_MAX = 20;
export const PRODUCT_IMAGE_BATCH_DEFAULT = 6;

/** The image jobs for imported products: every image, with the SKUs that use it. */
export function productImageJobs(item: ProductImportItem): ProductImageBatch["items"][number]["images"] {
  return item.images.map((image) => ({
    url: image.url,
    alt: image.alt,
    skus: item.variants.flatMap((variant) => variant.imageUrl === image.url && variant.sku ? [variant.sku] : []),
  }));
}
