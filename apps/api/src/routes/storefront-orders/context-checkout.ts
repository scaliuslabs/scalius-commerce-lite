// One checkout authority: the server-owned storefront context. A browser's
// cart (proxied by the storefront with the context's token) and a buyer
// agent's cart are validated, quoted and ordered by the same handlers
// (cart-validation.ts, tax-quote.ts, checkout.ts) from the context's state;
// only who drives the context differs.
import type { Context } from "hono";
import { z } from "@hono/zod-openapi";
import { InventoryPool } from "@scalius/database/schema";
import { AGENTS_CHANNEL_ID, ONLINE_STORE_CHANNEL_ID } from "@scalius/shared/sales-channels";
import { getCustomerBySession, getCustomerBySessionHash, type CustomerSession } from "@scalius/core/modules/customers";
import type { CheckoutSessionInput } from "@scalius/core/modules/checkout";
import type { StorefrontContextCheckoutState } from "@scalius/core/modules/agent-storefront";
import { getCustomerSessionHashKey } from "../../utils/encryption-key";
import { getCustomerSessionTokenFromRequest } from "./shared";

export type CheckoutHandlerContext = Context<{ Bindings: Env }>;

export interface ContextCheckoutCall {
  state: StorefrontContextCheckoutState;
  /** The buyer's own request (a browser's): its address paces app work and the checkout limits. Null for a buyer agent, which its grant's budget paces. */
  buyerRequest: Request | null;
  /** Who the apps and the order see: the online store, or the AI agents channel. */
  channel: "online_store" | "agent";
  salesChannelId: string;
  /** The signed-in buyer's session: the browser's cookie, or the one a buyer agent's context was authorized with. */
  session: CheckoutSessionInput | null;
}

/** The call for a context read on this request: a browser's or a buyer agent's. */
export function contextCheckoutCall(c: CheckoutHandlerContext, state: StorefrontContextCheckoutState): ContextCheckoutCall {
  if (state.owner === "browser") {
    const token = getCustomerSessionTokenFromRequest(c);
    return {
      state,
      buyerRequest: c.req.raw,
      channel: "online_store",
      salesChannelId: ONLINE_STORE_CHANNEL_ID,
      session: token ? { token, hashKey: getCustomerSessionHashKey(c.env as unknown as Record<string, unknown>) } : null,
    };
  }
  return {
    state,
    buyerRequest: null,
    channel: "agent",
    salesChannelId: AGENTS_CHANNEL_ID,
    session: state.row.customerSessionTokenHash ? { tokenHash: state.row.customerSessionTokenHash } : null,
  };
}

/** The cart, delivery selection, codes and presence a checkout handler reads from the context (never from the request). */
export function contextCartFields(call: ContextCheckoutCall) {
  const { state } = call;
  return {
    // Today's prices, never a submitted one: the reviewed quote's fingerprint fences the price.
    items: state.items.map(({ price: _price, ...line }) => line),
    inventoryPool: InventoryPool.REGULAR,
    shippingCountryCode: state.shippingCountryCode,
    city: state.city,
    zone: state.zone,
    area: state.area,
    shippingAdminArea: state.shippingAdminArea,
    shippingPostalCode: state.shippingPostalCode,
    shippingMethodId: state.shippingMethodId,
    presence: state.presence,
    discountCodes: state.discountCodes,
  };
}

/** The signed-in buyer of the call's session; null for a guest or a session that no longer signs anyone in. */
export async function sessionCustomerOf(c: CheckoutHandlerContext, call: ContextCheckoutCall): Promise<CustomerSession | null> {
  const session = call.session;
  if (!session) return null;
  return "tokenHash" in session
    ? getCustomerBySessionHash(c.get("db"), session.tokenHash)
    : getCustomerBySession(c.get("db"), session.token, session.hashKey);
}

/** The signed-in buyer's id, read only when awaited and at most once; a session that cannot be read is no customer. */
export function lazyCallCustomerId(c: CheckoutHandlerContext, call: ContextCheckoutCall): PromiseLike<string | null> {
  let pending: Promise<string | null> | null = null;
  return {
    then(onFulfilled, onRejected) {
      pending ??= sessionCustomerOf(c, call).then((customer) => customer?.customerId ?? null, () => null);
      return pending.then(onFulfilled, onRejected);
    },
  };
}

/**
 * Installed apps' blocks for the storefront's own pages (the cart, the drawer,
 * checkout): a browser draws them, checking each one (`renderBuyerUi`). Their
 * schema is the storefront's (`@scalius/shared/plugins` `buyerUiBlockSchema`),
 * far past an agent's description budget; an agent can ignore them.
 */
export const storefrontBuyerUiSchema = z.array(z.record(z.string(), z.unknown())).max(40).openapi({
  description: "Installed apps' blocks for the storefront's own pages, drawn by a browser (the storefront checks each against its block schema). An agent can ignore them.",
});

/** The apps' blocks as the answer carries them (opaque to its schema, checked by the browser that draws them). */
export function presentStorefrontBuyerUi(blocks: readonly object[]): z.infer<typeof storefrontBuyerUiSchema> {
  return blocks as z.infer<typeof storefrontBuyerUiSchema>;
}
