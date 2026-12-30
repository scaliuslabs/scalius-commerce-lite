import type { Category, Product, ProductVariant } from "@/lib/api";
import { scheduleNonCriticalAnalytics } from "@/lib/non-critical-analytics";

/** `product_viewed` (buyer-events.ts) of a product's page or its sheet over a list: the product, the SKU shown when it names one price, and its category. */
export function productViewed(container: HTMLElement | null): void {
  const { fbProductDetails, fbCategoryDetails, fbVariantsDetails } = container?.dataset ?? {};
  if (!fbProductDetails || !fbCategoryDetails || !fbVariantsDetails) return;
  try {
    const product: Product = JSON.parse(fbProductDetails);
    const category: Category | null = JSON.parse(fbCategoryDetails);
    const [variant]: ProductVariant[] = JSON.parse(fbVariantsDetails);
    // The bus loads then too, off the first paint.
    scheduleNonCriticalAnalytics(() => {
      // Each import names what it takes, so neither module ships a namespace of every export.
      void Promise.all([
        import("./bus").then(({ emitBuyerEvent }) => emitBuyerEvent),
        import("./lines").then(({ merchandise }) => merchandise),
      ]).then(([emitBuyerEvent, merchandise]) => {
        emitBuyerEvent("product_viewed", {
          merchandise: merchandise({ productId: product.id, variantId: variant?.id ?? null, title: product.name, price: product.discountedPrice }),
          category: category?.name ?? null,
        });
      }, () => undefined);
    });
  } catch (error: unknown) {
    console.error("product_viewed: the page's product data did not parse", error);
  }
}
