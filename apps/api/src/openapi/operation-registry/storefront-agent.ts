// Agent operation registry rows for the storefront agent context and continuation routes.
import type { OperationRegistryEntry } from "./entry";

export const STOREFRONT_AGENT_OPERATIONS = {
  "storefront.context.close": { revision: "required" },
  "storefront.context.create": {},
  "storefront.context.create_browser": {
    exposure: "excluded",
    principals: ["visitor"],
    sensitive: true,
    reason:
      "The storefront's own browser cart: returns the context's bearer token once, which the storefront keeps in the buyer's HttpOnly cookie. An agent creates its context with storefront.context.create.",
  },
  "storefront.context.get": {},
  "storefront.context.sync": {
    exposure: "excluded",
    principals: ["visitor"],
    reason:
      "A browser puts the storefront cart it holds (buyer inputs, purchase options, the price it showed) in its context; an agent edits its cart with the storefront.cart operations, which never carry buyer inputs.",
  },
  "storefront.continuations.get": { exposure: "continuation" },
} satisfies Record<string, OperationRegistryEntry>;
