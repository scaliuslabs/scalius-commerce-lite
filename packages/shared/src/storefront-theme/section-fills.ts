// "Products" in a section library: one entry for every section that shows
// goods. On its own, since a section's name needs it wherever sections are
// listed, and the words of a new one (section-samples.ts) only where one is added.
import { STOREFRONT_SECTION_RENDERERS, type StorefrontSection, type StorefrontSectionType } from "./sections";

/**
 * What fills "Products", the one entry of a section library for every section
 * that shows goods, and the type that draws it. A merchant thinks of what is
 * shown; which of the types that is stays the document's.
 */
export const STOREFRONT_PRODUCT_FILLS = {
  newest: "product_grid",
  "on-sale": "product_grid",
  popular: "product_grid",
  category: "product_grid",
  collection: "product_grid",
  products: "product_grid",
  collections: "collections",
  seen: "recently_viewed",
  tabs: "product_tabs",
  deal: "deal_block",
  more: "endless_grid",
} as const satisfies Record<string, StorefrontSectionType>;
export type StorefrontProductFill = keyof typeof STOREFRONT_PRODUCT_FILLS;
export const STOREFRONT_PRODUCT_FILL_IDS = Object.keys(STOREFRONT_PRODUCT_FILLS) as StorefrontProductFill[];
/** The types that stand under "Products". */
export const STOREFRONT_PRODUCT_SECTIONS: readonly StorefrontSectionType[] = ["product_rail", ...new Set(Object.values(STOREFRONT_PRODUCT_FILLS))];

/** What fills a section of goods; null for another section. */
export function storefrontProductFillOf(section: StorefrontSection): StorefrontProductFill | null {
  if (section.type === "product_grid" || section.type === "product_rail") return section.settings.source.kind;
  return STOREFRONT_PRODUCT_FILL_IDS.find((fill) => STOREFRONT_PRODUCT_FILLS[fill] === section.type) ?? null;
}

/** Whether goods of this fill stand as one row or as a grid, as the merchant likes. */
export const storefrontFillStandsAsRow = (fill: StorefrontProductFill): boolean => STOREFRONT_PRODUCT_FILLS[fill] === "product_grid";

/** A library entry's key: a section type, or "Products" with its fill (`products.on-sale`, as one row `products.on-sale.row`). */
export const storefrontProductsKey = (fill: StorefrontProductFill, row: boolean): string => `products.${fill}${row && storefrontFillStandsAsRow(fill) ? ".row" : ""}`;

/** The type a library entry adds; null for a key that is none. */
export function storefrontLibraryType(key: string): StorefrontSectionType | null {
  const [entry, fill, row, ...rest] = key.split(".");
  if (entry !== "products") return (STOREFRONT_SECTION_RENDERERS as readonly string[]).includes(key) ? key as StorefrontSectionType : null;
  if (rest.length > 0 || !fill || !Object.hasOwn(STOREFRONT_PRODUCT_FILLS, fill) || (row !== undefined && (row !== "row" || !storefrontFillStandsAsRow(fill as StorefrontProductFill)))) return null;
  return row ? "product_rail" : STOREFRONT_PRODUCT_FILLS[fill as StorefrontProductFill];
}
