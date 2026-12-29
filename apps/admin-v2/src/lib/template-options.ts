/**
 * The templates a product, category, collection or brand may name
 * (`products.page_template`, `*.listing_template`); null is the theme's own.
 * Kept as plain lists so the editors don't load the theme schema; a test
 * holds them equal to `@scalius/shared/storefront-theme`.
 */

/** A product page: one theme's own. */
export const PRODUCT_PAGE_TEMPLATE_IDS = [
  "market",
  "daily",
  "simple",
  "boutique",
  "one-product",
] as const;

/** A listing: a layout, or where its filters sit. */
export const LISTING_LAYOUT_TEMPLATE_IDS = ["grid", "list", "shelves", "quick-grid"] as const;
export const LISTING_FILTER_TEMPLATE_IDS = ["sidebar-dense", "sidebar-comfortable", "bar-dropdowns", "drawer"] as const;
