/**
 * What is known of a product for the choice of its layout
 * (`resolveStorefrontLayout`): the kind of goods a ready-made layout may suit
 * by itself, and how many facts it has to show, so a layout made for facts
 * never stands half empty. From the page's own read.
 */
import type { StorefrontLayoutFacts, StorefrontLayoutSuit } from "@scalius/shared/storefront-theme";
import type { Product, ProductVariant } from "@/lib/api";
import { publicSpecificationRows } from "./product-page-modules";

export function productLayoutFacts(product: Product, variants: readonly ProductVariant[]): StorefrontLayoutFacts {
  const suits: StorefrontLayoutSuit[] = [];
  if (product.isGiftCard) suits.push("gift_card");
  else if (variants.length > 0 && variants.every((variant) => variant.fulfillmentKind === "digital")) suits.push("digital");
  return {
    suits,
    count: publicSpecificationRows(product.attributes ?? []).filter((row) => row.keySpec).length
      + (product.options?.length ?? 0)
      + (product.bundles?.length ?? 0)
      + (product.emi ? 1 : 0)
      + ((product.warranties?.length ?? 0) > 0 ? 1 : 0),
  };
}
