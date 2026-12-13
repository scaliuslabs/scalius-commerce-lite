// The sample catalog a new store can start with (store setup's last step):
// products from DummyJSON's public placeholder catalog
// (https://dummyjson.com/docs/products), turned into ordinary product import
// items, so they go through the same dry run, write, image import and
// limits as a merchant's own file. Nothing from DummyJSON is shipped in
// this repository: the API reads the list when a merchant asks for it.
//
// - Bangladesh first: offered to a taka store. DummyJSON prices are US
//   dollars; a sample price is the dollar price at a fixed rate, rounded to
//   whole tens of taka, so it is a multiple of every taka price increment.
// - A few products per category (vehicles and motorcycles left out), so the
//   storefront's menus, listings and filters all have something to show.
// - On show, never for sale: every sample SKU tracks stock and has none, so
//   the storefront and the theme editor list it (sold out) and no buyer can
//   put it in a cart or order it.
// - Every sample SKU starts with `SAMPLE-`, to tell the products apart in the
//   dashboard. Which products are samples is not read from SKUs: the sample
//   import records the products it created (core's sample-catalog service).
// Pure and browser-safe.
import { z } from "zod";
import { escapeHtml } from "../html-escape";
import type { ProductImportItem } from "./products";
import { trimCharacter } from "../text-scan";

/** Where the sample products come from: every product, only the fields the mapping reads. */
export const SAMPLE_CATALOG_SOURCE_URL =
  "https://dummyjson.com/products?limit=0&select=id,title,description,category,price,discountPercentage,brand,sku,weight,images,thumbnail";
/** The source's host, as the dashboard credits it. */
export const SAMPLE_CATALOG_SOURCE_HOST = "dummyjson.com";

/** Every sample SKU starts with this. */
export const SAMPLE_SKU_PREFIX = "SAMPLE-";
/** The currency the sample catalog is priced in. */
export const SAMPLE_CATALOG_CURRENCY = "BDT";
/** Taka per US dollar for sample prices: a fixed, round placeholder rate, not a market quote. */
export const SAMPLE_USD_TO_BDT = 120;
/** Products per category. */
export const SAMPLE_PER_CATEGORY = 2;
/** At most this many sample products. */
export const SAMPLE_CATALOG_MAX = 48;
/** Units on hand for a sample SKU: none, so a sample is shown sold out and cannot be ordered. */
export const SAMPLE_STOCK = 0;

/**
 * The source's categories the sample uses, in menu order, with the names a
 * Bangladesh storefront shows. DummyJSON's vehicles and motorcycles are left
 * out (no store ships a car as a parcel).
 */
export const SAMPLE_CATEGORIES: ReadonlyArray<readonly [slug: string, name: string]> = [
  ["smartphones", "Smartphones"],
  ["laptops", "Laptops"],
  ["tablets", "Tablets"],
  ["mobile-accessories", "Mobile Accessories"],
  ["mens-shirts", "Men's Shirts"],
  ["mens-shoes", "Men's Shoes"],
  ["mens-watches", "Men's Watches"],
  ["tops", "Tops"],
  ["womens-dresses", "Women's Dresses"],
  ["womens-bags", "Women's Bags"],
  ["womens-shoes", "Women's Shoes"],
  ["womens-watches", "Women's Watches"],
  ["womens-jewellery", "Women's Jewellery"],
  ["sunglasses", "Sunglasses"],
  ["beauty", "Beauty"],
  ["skin-care", "Skin Care"],
  ["fragrances", "Fragrances"],
  ["groceries", "Groceries"],
  ["kitchen-accessories", "Kitchen Accessories"],
  ["home-decoration", "Home Decoration"],
  ["furniture", "Furniture"],
  ["sports-accessories", "Sports Accessories"],
];

const httpsUrl = z.string().trim().max(2048).refine((value) => value.startsWith("https://"));

/** One DummyJSON product, as far as the mapping reads it; anything else is ignored. */
export const sampleSourceProductSchema = z.object({
  id: z.number().int().positive(),
  title: z.string().trim().min(1).max(200),
  description: z.string().trim().max(5_000).default(""),
  category: z.string().trim().min(1).max(100),
  price: z.number().finite().positive().max(1_000_000),
  discountPercentage: z.number().finite().min(0).max(100).default(0),
  brand: z.string().trim().max(100).optional(),
  sku: z.string().trim().min(1).max(80).optional(),
  weight: z.number().finite().min(0).max(1_000).optional(),
  images: z.array(httpsUrl).max(20).default([]),
  thumbnail: httpsUrl.optional(),
});
export type SampleSourceProduct = z.infer<typeof sampleSourceProductSchema>;

/** The source's answer: a product the mapping cannot read is left out, never the whole list. */
export function parseSampleSource(body: unknown): SampleSourceProduct[] {
  const list = (body && typeof body === "object" ? (body as { products?: unknown }).products : null);
  if (!Array.isArray(list)) return [];
  return list.flatMap((entry) => {
    const parsed = sampleSourceProductSchema.safeParse(entry);
    return parsed.success ? [parsed.data] : [];
  });
}

/** Dollars to whole tens of taka (at least ৳10). */
export function sampleTaka(usd: number): number {
  return Math.max(10, Math.round((usd * SAMPLE_USD_TO_BDT) / 10) * 10);
}

/** A SKU from the source's (letters, digits, hyphens), else from its id. */
function sampleSku(product: SampleSourceProduct): string {
  const own = trimCharacter((product.sku ?? "").toUpperCase().replace(/[^A-Z0-9-]+/g, "-"), "-");
  return `${SAMPLE_SKU_PREFIX}${own || `DJ-${product.id}`}`.slice(0, 100);
}

/** Whether a SKU is a sample's. */
export function isSampleSku(sku: string | null | undefined): boolean {
  return typeof sku === "string" && sku.toUpperCase().startsWith(SAMPLE_SKU_PREFIX);
}

const SAMPLE_REF = /^dummyjson-[1-9][0-9]{0,15}$/;

/**
 * Whether an import item is one {@link sampleImportItem} makes: a
 * `dummyjson-<id>` ref, sample SKUs that track stock and hold none, nothing
 * that costs or is a gift card. The sample import takes only these.
 */
export function isSampleImportItem(item: ProductImportItem): boolean {
  return SAMPLE_REF.test(item.ref)
    && !item.isGiftCard
    && item.variants.length > 0
    && item.variants.every((variant) => isSampleSku(variant.sku)
      && variant.trackInventory
      && (variant.stock ?? 0) === SAMPLE_STOCK
      && variant.cost == null);
}

/** One source product as a product import item. */
export function sampleImportItem(product: SampleSourceProduct, categoryName: string): ProductImportItem {
  const price = sampleTaka(product.price);
  // A sale only when it is worth showing: at least 5% off, and the old price above the new one.
  const listed = product.discountPercentage >= 5 ? sampleTaka(product.price / (1 - product.discountPercentage / 100)) : null;
  const compareAtPrice = listed !== null && listed > price ? listed : null;
  const image = product.images[0] ?? product.thumbnail ?? null;
  // DummyJSON's weight has no unit; a tenth of a kilogram per point keeps parcels plausible.
  const weightGrams = product.weight === undefined ? null : Math.round(Math.min(product.weight, 50) * 100);
  return {
    ref: `dummyjson-${product.id}`,
    lines: [],
    handle: null,
    handleIsIdentity: false,
    title: product.title,
    descriptionHtml: product.description ? `<p>${escapeHtml(product.description)}</p>` : null,
    brand: product.brand?.trim() || null,
    categoryPath: [categoryName],
    status: "active",
    seoTitle: null,
    seoDescription: null,
    isGiftCard: false,
    condition: null,
    options: [],
    variants: [{
      optionValues: [],
      sku: sampleSku(product),
      price,
      compareAtPrice,
      cost: null,
      stock: SAMPLE_STOCK,
      trackInventory: true,
      weightGrams,
      barcode: null,
      requiresShipping: true,
      imageUrl: null,
    }],
    images: image ? [{ url: image, alt: product.title }] : [],
    attributes: [],
  };
}

/**
 * The sample catalog from the source's products: {@link SAMPLE_PER_CATEGORY}
 * of each sample category, in {@link SAMPLE_CATEGORIES} order, then by the
 * source's id, at most {@link SAMPLE_CATALOG_MAX}. The same source list always
 * gives the same items, so running the import again skips what it created.
 */
export function sampleCatalogItems(source: readonly SampleSourceProduct[]): ProductImportItem[] {
  const byCategory = new Map<string, SampleSourceProduct[]>();
  for (const product of [...source].sort((left, right) => left.id - right.id)) {
    const list = byCategory.get(product.category) ?? [];
    list.push(product);
    byCategory.set(product.category, list);
  }
  const items: ProductImportItem[] = [];
  const skus = new Set<string>();
  for (const [slug, name] of SAMPLE_CATEGORIES) {
    let taken = 0;
    for (const product of byCategory.get(slug) ?? []) {
      if (taken === SAMPLE_PER_CATEGORY || items.length === SAMPLE_CATALOG_MAX) break;
      const item = sampleImportItem(product, name);
      const sku = item.variants[0]!.sku!;
      if (skus.has(sku)) continue;
      skus.add(sku);
      items.push(item);
      taken += 1;
    }
  }
  return items;
}
