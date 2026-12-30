/**
 * What stands under the buying part of a product's page, in the template's
 * order (`resolved.blocks.product.below`). The theme's fit rule already
 * dropped modules the store has no data for; this drops the ones this
 * product has no data for, so nothing renders an empty box. Every module
 * reads data the page already has (the product read and its
 * recommendations, the layout's policies); `recently_viewed` is this
 * browser's own list and shows nothing until the browser has one.
 */
import {
  STOREFRONT_RENDERED_CONTENT_BLOCK_TYPES,
  type StorefrontProductModule,
} from "@scalius/shared/storefront-theme";
import type { Product, ProductPageContentBlock, ProductRecommendations } from "@/lib/api";
import { specificationText } from "@/lib/specification-text";

/** Every module has a renderer; the type stays as the page's switch reads it. */
export type RenderedProductModule = StorefrontProductModule;

/** Content-block types the product page renders (the shared list core's store shape counts). */
const RENDERED_CONTENT_BLOCK_TYPES = new Set<ProductPageContentBlock["type"]>(STOREFRONT_RENDERED_CONTENT_BLOCK_TYPES);

/** Similar products beside this one in the compare module (the compare page takes four); a single one is no comparison. */
const COMPARE_SIMILAR = { least: 2, most: 3 } as const;

/** Recommended products of this product's category, for comparing with it (none without a category, none where only one is like it). */
export function compareSimilarProducts(
  product: Pick<Product, "id" | "categoryId">,
  recommendations: ProductRecommendations,
): Product[] {
  if (!product.categoryId) return [];
  const similar = recommendations.products.filter((candidate) => candidate.id !== product.id && candidate.categoryId === product.categoryId);
  return similar.length < COMPARE_SIMILAR.least ? [] : similar.slice(0, COMPARE_SIMILAR.most);
}

/** Rows a key facts table shows beside the photo; under this many the facts are one line. */
export const KEY_FACTS = { most: 6, least: 3 } as const;

/** The modules that are rows which open; the rest are shelves of goods or the merchant's own sections. */
const SHELVES: ReadonlySet<StorefrontProductModule> = new Set(["compare_similar", "related", "recently_viewed"]);

export function renderedContentBlocks(product: Pick<Product, "contentBlocks">): ProductPageContentBlock[] {
  return (product.contentBlocks ?? []).filter((block) => RENDERED_CONTENT_BLOCK_TYPES.has(block.type));
}

function hasDescription(product: Product): boolean {
  return Boolean(product.description) ||
    (product.features?.length ?? 0) > 0 ||
    (product.additionalInfo?.length ?? 0) > 0;
}

/**
 * The rows and the shelves this product has something for. The rows come first,
 * in the template's order, then the shelves in theirs: nothing leads away before
 * the last answer.
 */
export function productPageModules(
  below: readonly StorefrontProductModule[],
  product: Product,
  context: {
    hasRelated: boolean;
    /** Same-category products to compare with (`compareSimilarProducts`). */
    similar?: number;
    /** Delivery facts and the store's published policy pages. */
    policies?: number;
    /** The key facts stand as a table beside the photo. */
    factsTable?: boolean;
  },
): { rows: RenderedProductModule[]; shelves: RenderedProductModule[] } {
  const has: Record<StorefrontProductModule, boolean> = {
    description: hasDescription(product),
    spec_table: publicSpecificationRows(product.attributes ?? []).length > 0 && !(context.factsTable && keyFactsSayAll(product)),
    content_blocks: renderedContentBlocks(product).length > 0,
    policies: (context.policies ?? 0) > 0,
    // A product nobody has judged yet says nothing about it.
    reviews: ((product.reviews as { summary?: { count?: number } } | null)?.summary?.count ?? 0) > 0,
    sections: true,
    compare_similar: (context.similar ?? 0) > 0,
    related: context.hasRelated,
    // Filled from this browser's list after parsing; hidden while empty.
    recently_viewed: true,
  };
  const shown = below.filter((module) => has[module]);
  return { rows: shown.filter((module) => !SHELVES.has(module)), shelves: shown.filter((module) => SHELVES.has(module)) };
}

/** Only saved specifications buyers can read; brand comes from the published brand record. */
export function publicSpecificationRows(rows: NonNullable<Product["attributes"]>): NonNullable<Product["attributes"]> {
  return rows.filter((row) => row.name.trim() && row.value.trim() && row.name.trim().toLowerCase() !== "brand");
}

/** Whether the table of key facts holds every specification there is: the same rows once more, under a press, tell nobody anything. */
function keyFactsSayAll(product: Pick<Product, "attributes">): boolean {
  const rows = publicSpecificationRows(product.attributes ?? []);
  return rows.length >= KEY_FACTS.least && rows.length <= KEY_FACTS.most && rows.every((row) => row.keySpec);
}

/** Specification rows grouped by attribute group, in the order they arrive. */
export function groupSpecificationRows(
  rows: NonNullable<Product["attributes"]>,
): Array<{ group: string | null; rows: NonNullable<Product["attributes"]> }> {
  const groups: Array<{ group: string | null; rows: NonNullable<Product["attributes"]> }> = [];
  for (const row of rows) {
    const last = groups.at(-1);
    if (last && last.group === row.group) last.rows.push(row);
    else groups.push({ group: row.group, rows: [row] });
  }
  return groups;
}

/** The key facts as one plain line, as a row of a list writes them: "8 GB · 256 GB · 6.7 in". */
export function keyFactsLine(rows: NonNullable<Product["attributes"]>): string {
  return rows.slice(0, KEY_FACTS.least).map(specificationText).join(" · ");
}
