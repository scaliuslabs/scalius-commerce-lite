import type { StorefrontHomeMode } from "@scalius/shared/storefront-theme";
import type { HomepageProduct, HomepageProductList } from "./api/storefront";

/**
 * Where `/` sends a product homepage: the product's own page, while the API
 * resolves the theme's product as public (`homeProduct`, the same id), or the
 * store's newest product while the theme names none. Any other case renders
 * the sections. The product page keeps its own canonical
 * and never redirects to `/`, so there is no loop.
 */
export function homepageLandingPath(
  homeMode: StorefrontHomeMode,
  homeProduct: HomepageProduct | null | undefined,
  lists: readonly HomepageProductList[] = [],
): string | null {
  if (homeMode.kind !== "product") return null;
  const product = homeMode.productId === null
    ? lists.find((list) => list.key === "newest")?.products[0]
    : homeProduct?.id === homeMode.productId ? homeProduct : null;
  const slug = product?.slug;
  return slug && slug !== "." && slug !== ".." ? `/products/${encodeURIComponent(slug)}` : null;
}
