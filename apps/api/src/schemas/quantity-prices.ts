import { z } from "@hono/zod-openapi";

/** What one unit costs from `minQuantity` units of the SKU in the cart on (`quantityPrices()`). */
export const quantityPriceSchema = z.object({
  minQuantity: z.number().int().min(1),
  price: z.number().openapi({ description: "One unit, in major units of the page's currency." }),
});
