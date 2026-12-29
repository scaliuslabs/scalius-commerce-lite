// What a signed-in buyer pays for one product at each quantity, where the price
// lists of his customer segments make it another price than the shared product
// page shows. Private: every /customer-auth answer is `no-store`.
import { OpenAPIHono, z } from "@hono/zod-openapi";
import { createRoute } from "../../openapi/route";
import { readBuyerQuantityPrices } from "@scalius/core/modules/catalog";
import { isMarketSubfolder } from "@scalius/shared/markets";
import { jsonResponse, successEnvelope } from "../../schemas/responses";
import { quantityPriceSchema } from "../../schemas/quantity-prices";
import { NotFoundError, UnauthorizedError } from "../../utils/api-error";
import { ok } from "../../utils/api-response";
import { requireCustomerSession } from "./shared";

const app = new OpenAPIHono<{ Bindings: Env }>();

app.openapi(createRoute({
  agent: {
    exposure: "excluded",
    principals: ["customer"],
    reason: "One buyer's own prices for the hosted product page; an agent reads what its buyer pays from the cart it fills (storefront.checkout.validate).",
  },
  method: "get",
  path: "/quantity-prices",
  tags: ["Customer Auth"],
  summary: "What the signed-in buyer pays for a product at each quantity, where it is not the page's price",
  description: "Prices as the cart charges this buyer in the page's market (`presence`): his customer segments' price lists over the public ones. `variants` names only the SKUs he pays another price for than the product page shows, each from one unit on; it is empty for a buyer without such prices. An app's own price for a line is known only to the cart.",
  request: {
    query: z.object({
      productId: z.string().trim().min(1).max(180),
      presence: z.string().max(16).optional().openapi({ description: "The page's presence (`en-in`); left out at the store's root." }),
    }),
  },
  responses: {
    200: jsonResponse("The buyer's own prices", successEnvelope(z.object({
      currencyCode: z.string().length(3),
      variants: z.array(z.object({
        variantId: z.string(),
        quantityPrices: z.array(quantityPriceSchema).min(1),
      })),
    }))),
  },
}), async (c) => {
  const { session } = await requireCustomerSession(c);
  if (!session.customerId) throw new UnauthorizedError("Customer profile is incomplete. Please log in again.");
  const { productId, presence } = c.req.valid("query");
  if (presence && !isMarketSubfolder(presence)) throw new NotFoundError("Market not found");
  const prices = await readBuyerQuantityPrices(c.get("db"), { productId, customerId: session.customerId, presence });
  if (!prices) throw new NotFoundError("Product not found");
  return ok(c, prices);
});

export { app as customerQuantityPriceRoutes };
