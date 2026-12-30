/**
 * Where a product stands in a list, or in the search's suggestions, leads: its
 * page, open on what was asked for. A filter's values and a colour named in
 * the search go by their own words, so that nothing the buyer did not name is
 * chosen for him. In another language of the shop the option says them in
 * other words: there the SKU that carries the colour is named.
 */
export interface LinkedProduct {
  slug: string;
  /** The colour asked for, as its option keeps it, and a SKU in it (the API's `chosenColourFields`). */
  chosenValue?: string;
  chosenVariantId?: string;
}

/** The query key of a link that names values to open on: `/products/bag?choose=Brown`. */
export const CHOOSE_PARAM = "choose";

/** `presence`: the page's market or language folder, null at the shop's root. `choose`: values a list was cut down to. */
export function productHref(product: LinkedProduct, presence: string | null, choose: readonly string[] = []): string {
  const query = new URLSearchParams();
  if (presence) {
    if (product.chosenVariantId) query.set("variant", product.chosenVariantId);
  } else for (const value of new Set([...(product.chosenValue ? [product.chosenValue] : []), ...choose])) query.append(CHOOSE_PARAM, value);
  const asked = query.toString().replaceAll("+", "%20");
  return `/products/${product.slug}${asked ? `?${asked}` : ""}`;
}
