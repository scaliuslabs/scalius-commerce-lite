import { OpenAPIHono, z } from "@hono/zod-openapi";
import { createRoute } from "../openapi/route";
import { MAX_LINE_QUANTITY, MAX_ORDER_LINES } from "@scalius/shared/order-limits";
import {
  browserStorefrontContextOwner,
  createBrowserStorefrontContext,
  readStorefrontContextCheckoutState,
  syncBrowserStorefrontContext,
  type BrowserStorefrontContextOwner,
  type StorefrontContextOwner,
  closeAgentStorefrontContext,
  createAgentStorefrontContinuation,
  createAgentStorefrontOrderSupportRequest,
  createAgentStorefrontContext,
  getAgentStorefrontCustomerOrder,
  getAgentStorefrontCustomerProfile,
  getAgentStorefrontCart,
  getAgentStorefrontContext,
  getAgentStorefrontContinuationStatus,
  getAgentStorefrontOrderAccess,
  getAgentStorefrontReceipt,
  listAgentStorefrontCustomerOrders,
  logoutAgentStorefrontCustomer,
  mutateAgentStorefrontCart,
  refreshAgentStorefrontPaymentContinuation,
  setAgentStorefrontDelivery,
  setAgentStorefrontDiscount,
  updateAgentStorefrontCustomerProfile,
  manageAgentStorefrontCustomerAddresses,
} from "@scalius/core/modules/agent-storefront";
import { ForbiddenError, UnauthorizedError } from "@scalius/core/errors";
import { buyerCartLineSchema } from "./storefront-orders/buyer-cart";
import { cartValidationBodySchema, cartValidationResponseSchema, contextValidationBodySchema, validateContextCart } from "./storefront-orders/cart-validation";
import { quoteContextCheckout, storefrontCheckoutQuoteSchema, taxQuoteBodySchema } from "./storefront-orders/tax-quote";
import { checkoutIdempotencyHeadersSchema, checkoutSubmitBodySchema, readStorefrontTrackingSignals, STOREFRONT_TRACKING_SIGNALS_HEADER, storefrontCheckoutSubmitSchema, submitContextCheckout } from "./storefront-orders/checkout";
import { contextCheckoutCall } from "./storefront-orders/context-checkout";
import { checkoutPresenceSchema } from "./storefront-orders/shared";
import { cartInputBudget } from "../schemas/order-lines";
import { discountCodeListSchema } from "../schemas/storefront-discounts";
import { getOrderSupportRequestStatusLabel } from "@scalius/core/modules/orders";
import type { CheckoutAppFunctions } from "@scalius/core/modules/checkout";
import { listActiveCheckoutRegistrations } from "@scalius/core/modules/plugins";
import { paymentProvidersFromRegistrations } from "../plugins/providers/payment";
import { requestProviderRuntime } from "../plugins/providers/runtime";
import { requestAppProviders } from "../plugins/providers/app-providers";
import type { Database } from "@scalius/database/client";
import { phoneNumberSchema } from "@scalius/shared/customer-utils";
import { addressInputSchema } from "@scalius/core/modules/customers";
import { customerAddressSchema } from "../schemas/entities";
import { createCheckoutAppFunctions } from "../plugins/checkout-functions";
import type { AgentPrincipal } from "../agent-access/types";
import { created, ok } from "../utils/api-response";
import {
  conflictResponse,
  errorResponses,
  jsonBody,
  jsonResponse,
  serviceUnavailableResponse,
  successEnvelope,
} from "../schemas/responses";
import { getCredentialEncryptionKey } from "../utils/encryption-key";
import { billingAddressBodyShape } from "../schemas/billing-address";
import { getOptionalExecutionContext } from "../utils/execution-context";
import { sendOrderSupportRequestNotification } from "../utils/order-notifications";
import { BUILT_IN_PAYMENT_PROVIDERS, isPaymentMethodId, type PaymentProviders } from "@scalius/core/modules/payments";
import { notificationSender } from "../background/notification-sender";
import { checkoutAttributesSchema } from "@scalius/shared/plugins/buyer-ui";
import { readMasterSecret } from "@scalius/shared/runtime-secrets";
import { workerCacheHint } from "@scalius/shared/worker-cache-hint";
import { requestCourierProviders } from "../plugins/providers/courier";

const app = new OpenAPIHono<{ Bindings: Env }>();

const contextIdSchema = z.string().regex(/^asc_[A-Za-z0-9_-]{20}$/);
const continuationIdSchema = z.string().regex(/^acn_[A-Za-z0-9_-]{20}$/);
const variantIdSchema = z.string().trim().min(1).max(180).refine((value) => value !== "default");
const revisionSchema = z.number().int().min(1);
const quantitySchema = z.number().int().min(1).max(MAX_LINE_QUANTITY);
/**
 * A browser's whole cart and checkout state, as the storefront cart holds it:
 * its lines (buyer inputs, purchase options and the price the buyer saw), the
 * delivery selection, the applied codes and the presence it shops on.
 */
const browserContextStateSchema = z.object({
  items: z.array(buyerCartLineSchema.extend({
    price: z.number().min(0).optional().openapi({ description: "The unit price the buyer saw: checked against today's (`price_changed`), never charged." }),
  })).max(MAX_ORDER_LINES).superRefine(cartInputBudget),
  shippingCountryCode: z.string().trim().length(2).optional().nullable(),
  city: z.string().min(1).max(180).optional().nullable(),
  zone: z.string().min(1).max(180).optional().nullable(),
  area: z.string().max(180).optional().nullable(),
  shippingAdminArea: z.string().trim().max(120).optional().nullable(),
  shippingPostalCode: z.string().trim().max(20).optional().nullable(),
  shippingMethodId: z.string().min(1).max(180).optional().nullable(),
  discountCodes: discountCodeListSchema.optional(),
  presence: checkoutPresenceSchema,
}).strict();

const cartLineSchema = z.object({
  variantId: variantIdSchema,
  quantity: quantitySchema,
});

const contextSchema = z.object({
  id: contextIdSchema,
  status: z.enum(["active", "closed", "expired", "revoked"]),
  revision: revisionSchema,
  cart: z.array(cartLineSchema).max(MAX_ORDER_LINES),
  discountCode: z.string().nullable(),
  delivery: z.object({
    countryCode: z.string().length(2).openapi({ description: "The delivery country (BD unless another was set)." }),
    cityId: z.string().nullable(),
    zoneId: z.string().nullable(),
    areaId: z.string().nullable(),
    adminArea: z.string().nullable(),
    postalCode: z.string().nullable(),
    shippingMethodId: z.string().nullable(),
  }),
  customerAuthorized: z.boolean(),
  expiresAt: z.string(),
  lastUsedAt: z.string(),
  createdAt: z.string(),
  updatedAt: z.string(),
}).openapi("AgentContext");

const cartIssueSchema = z.object({
  index: z.number().int(),
  cartKey: z.string().nullable().optional(),
  productId: z.string(),
  variantId: z.string().nullable(),
  code: z.string().openapi({
    description: "needs_customization: the product asks for buyer inputs an agent cart cannot carry; remove it or send the buyer to its product page.",
  }),
  action: z.string(),
  message: z.string(),
  productName: z.string().nullable(),
  variantLabel: z.string().nullable(),
  requestedQuantity: z.number().int(),
  availableQuantity: z.number().optional(),
  submittedPrice: z.number().optional(),
  currentPrice: z.number().optional(),
});

const cartItemSchema = z.object({
  index: z.number().int(),
  cartKey: z.string().nullable().optional(),
  productId: z.string(),
  variantId: z.string(),
  quantity: z.number().int(),
  unitPrice: z.number(),
  productName: z.string(),
  variantLabel: z.string().nullable(),
  freeDelivery: z.boolean(),
  inventoryTracked: z.boolean(),
  availableQuantity: z.number().nullable(),
  taxClassId: z.string().nullable(),
  productImageMediaId: z.string().nullable(),
  productImage: z.string().nullable(),
});

const cartProjectionSchema = z.object({
  context: contextSchema,
  valid: z.boolean(),
  issues: z.array(cartIssueSchema),
  items: z.array(cartItemSchema),
  subtotal: z.number(),
  hasFreeDeliveryProduct: z.boolean(),
  /** Some line is physical: a delivery or pickup method is needed. */
  requiresDeliveryMethod: z.boolean().optional(),
  /** Some line ships to an address. */
  requiresShipping: z.boolean().optional(),
  delivery: z.object({
    /** `pickup`: collected at the store, no address. */
    kind: z.enum(["delivery", "pickup"]).nullable().optional(),
    shippingCharge: z.number(),
    /** Null for pickup. */
    cityName: z.string().nullable(),
    zoneName: z.string().nullable(),
    areaName: z.string().nullable(),
  }).optional(),
}).openapi("AgentContextCart");

const agentCustomerPhoneSchema = z.string().min(7).max(16).openapi({
  description: "Customer phone number. Use international E.164 form to avoid country ambiguity (for example, +8801712345678).",
  example: "+8801712345678",
}).pipe(phoneNumberSchema);

const continuationViewSchema = z.object({
  id: continuationIdSchema,
  kind: z.enum(["customer_auth", "payment", "payment_recovery"]),
  status: z.enum(["pending", "complete", "expired", "failed"]),
  expiresAt: z.string(),
});

const startedContinuationSchema = continuationViewSchema.extend({
  browser: z.object({
    url: z.string().url().max(512),
    method: z.literal("POST"),
    fields: z.object({
      continuationCode: z.string().length(68)
        .regex(/^acb_[A-Za-z0-9_-]{20}_[A-Za-z0-9_-]{43}$/),
    }).strict(),
  }).strict(),
  message: z.string().max(256),
});

const orderPathSchema = z.object({
  contextId: contextIdSchema,
  orderId: z.string().trim().min(1).max(128),
});

const continuationStatusPathSchema = z.object({
  contextId: contextIdSchema,
  continuationId: continuationIdSchema,
});

const profileUpdateSchema = z.object({
  name: z.string().trim().min(1).max(100).optional(),
}).strict();

/** One address-book action of the authorized customer (MARKETS-DESIGN D7); a buyer never skips the country rules. */
const addressBookActionSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("list") }).strict(),
  z.object({ action: z.literal("create"), address: addressInputSchema.extend({ isDefault: z.boolean().optional(), isDefaultBilling: z.boolean().optional() }).strict() }).strict(),
  z.object({ action: z.literal("update"), addressId: z.string().min(1).max(64), address: addressInputSchema.extend({ isDefault: z.boolean().optional(), isDefaultBilling: z.boolean().optional() }).strict() }).strict(),
  z.object({ action: z.literal("set_default"), addressId: z.string().min(1).max(64) }).strict(),
  z.object({ action: z.literal("set_default_billing"), addressId: z.string().min(1).max(64) }).strict(),
  z.object({ action: z.literal("delete"), addressId: z.string().min(1).max(64) }).strict(),
]);

const supportRequestSchema = z.object({
  type: z.enum(["cancel_pre_shipment", "return", "refund"]),
  reason: z.string().trim().min(3).max(500),
  message: z.string().trim().max(1000).nullable().optional(),
}).strict();

const contextPathSchema = z.object({ contextId: contextIdSchema });
const continuationPathSchema = z.object({
  contextId: contextIdSchema,
  continuationId: continuationIdSchema,
});
const revisionBodySchema = z.object({ revision: revisionSchema }).strict();
const mutationErrors = {
  400: errorResponses[400],
  401: errorResponses[401],
  403: errorResponses[403],
  404: errorResponses[404],
  409: conflictResponse,
  500: errorResponses[500],
};
const readErrors = {
  401: errorResponses[401],
  403: errorResponses[403],
  404: errorResponses[404],
  409: conflictResponse,
  500: errorResponses[500],
};

function requireStorefrontPrincipal(c: { get(key: "agentPrincipal"): AgentPrincipal }): AgentPrincipal {
  const principal = c.get("agentPrincipal");
  if (!principal || principal.kind !== "agent" || principal.resource !== "storefront") {
    throw new ForbiddenError("A storefront agent connection is required.");
  }
  return principal;
}

/**
 * Who drives this request's context: a buyer agent (its grant) or a browser
 * (the token the storefront proxies from its HttpOnly cookie). A browser
 * reaches only the operations its checkout uses.
 */
async function contextOwner(c: {
  get(key: "agentPrincipal"): AgentPrincipal;
  get(key: "storefrontContextToken"): string;
}): Promise<StorefrontContextOwner> {
  const principal = c.get("agentPrincipal");
  if (principal) return requireStorefrontPrincipal(c).grantId;
  const owner = await browserStorefrontContextOwner(c.get("storefrontContextToken"));
  if (!owner) throw new UnauthorizedError("A storefront context token is required.");
  return owner;
}

async function browserOwner(c: { get(key: "storefrontContextToken"): string }): Promise<BrowserStorefrontContextOwner> {
  const owner = await browserStorefrontContextOwner(c.get("storefrontContextToken"));
  if (!owner) throw new UnauthorizedError("A storefront context token is required.");
  return owner;
}

/** The context's checkout state, read for this request's owner, and who drives it. */
async function checkoutCall(c: Parameters<typeof contextCheckoutCall>[0], contextId: string) {
  const owner = await contextOwner(c as never);
  return contextCheckoutCall(c, await readStorefrontContextCheckoutState(c.get("db"), owner, contextId));
}

function noStore(c: { header(name: string, value: string): void }): void {
  c.header("Cache-Control", "private, no-store");
}

/**
 * The apps a buyer agent's checkout uses (channel "agent"), the same as the
 * online store's: their checkout functions and the request's payment
 * gateways (built in plus the active app providers), from one indexed
 * registration read; none active means no app work.
 */
async function agentCheckoutApps(
  c: Parameters<typeof getOptionalExecutionContext>[0] & { env: Env; get(key: "db"): Database; req: { raw: Request } },
): Promise<{ apps: CheckoutAppFunctions; paymentProviders: PaymentProviders }> {
  const db = c.get("db");
  const registrations = await listActiveCheckoutRegistrations(db);
  const payment = registrations.filter((registration) => registration.kind === "provider");
  return {
    apps: createCheckoutAppFunctions({
      env: c.env,
      ctx: getOptionalExecutionContext(c) as ExecutionContext | undefined,
      db,
      registrations,
      // An agent platform's address serves many buyers: the agent grant's own budget paces these
      // requests (middleware/agent-request-boundary.ts), never the buyer-address app pace.
      buyerRequest: null,
    }),
    paymentProviders: payment.length > 0
      ? paymentProvidersFromRegistrations(requestProviderRuntime(c), payment)
      : BUILT_IN_PAYMENT_PROVIDERS,
  };
}

function continuationBootstrap(env: Env, continuationCode: string) {
  const base = env.STOREFRONT_URL?.trim();
  if (!base) throw new ForbiddenError("The storefront continuation origin is not configured.");
  const url = new URL("/checkout/continue", base);
  if (!/^https?:$/.test(url.protocol) || url.username || url.password) {
    throw new ForbiddenError("The storefront continuation origin is invalid.");
  }
  return {
    url: url.toString(),
    method: "POST" as const,
    fields: { continuationCode },
  };
}

const createContextRoute = createRoute({
  method: "post",
  path: "/",
  operationId: "storefront.context.create",
  when: "Use when starting a buyer session (cart, checkout) as a storefront agent.",
  tags: ["Storefront Agent Contexts"],
  summary: "Create a relational storefront agent context",
  responses: {
    201: jsonResponse("Context created", successEnvelope(contextSchema)),
    401: errorResponses[401],
    403: errorResponses[403],
    500: errorResponses[500],
  },
});

app.openapi(createContextRoute, async (c) => {
  noStore(c);
  const principal = requireStorefrontPrincipal(c);
  return created(c, await createAgentStorefrontContext(c.get("db"), principal.grantId, {
    maximumExpiresAt: principal.expiresAt,
  }));
});

const getContextRoute = createRoute({
  method: "get",
  path: "/{contextId}",
  operationId: "storefront.context.get",
  when: "Use when reading the current buyer session's state.",
  tags: ["Storefront Agent Contexts"],
  summary: "Get current storefront context state",
  request: { params: contextPathSchema },
  responses: { 200: jsonResponse("Context state", successEnvelope(contextSchema)), ...readErrors },
});

app.openapi(getContextRoute, async (c) => {
  noStore(c);
  return ok(c, await getAgentStorefrontContext(
    c.get("db"),
    await contextOwner(c),
    c.req.valid("param").contextId,
  ));
});

const createBrowserContextRoute = createRoute({
  method: "post",
  path: "/browser",
  operationId: "storefront.context.create_browser",
  agent: {
    exposure: "excluded",
    principals: ["visitor"],
    sensitive: true,
    reason: "The storefront's own browser cart: returns the context's bearer token once, which the storefront keeps in the buyer's HttpOnly cookie. An agent creates its context with storefront.context.create.",
  },
  tags: ["Storefront Agent Contexts"],
  summary: "Create a browser's storefront context",
  description: "The storefront's own cart and checkout: a context owned by the returned token, which the storefront keeps in the buyer's HttpOnly cookie and sends as X-Storefront-Context-Token.",
  responses: {
    201: jsonResponse("Context created", successEnvelope(z.object({ context: contextSchema, token: z.string() }))),
    429: errorResponses[429],
    500: errorResponses[500],
  },
});

app.openapi(createBrowserContextRoute, async (c) => {
  noStore(c);
  // A browser's context is a row: the route limit bounds how many one address starts (runtime/route-limits.ts).
  return created(c, await createBrowserStorefrontContext(c.get("db")));
});

const syncBrowserContextRoute = createRoute({
  method: "put",
  path: "/{contextId}/state",
  operationId: "storefront.context.sync",
  agent: {
    exposure: "excluded",
    principals: ["visitor"],
    reason: "A browser puts the storefront cart it holds (buyer inputs, purchase options, the price it showed) in its context; an agent edits its cart with the storefront.cart operations, which never carry buyer inputs.",
  },
  tags: ["Storefront Agent Contexts"],
  summary: "Put a browser's cart and checkout state in its context",
  description: "Replaces the cart lines, delivery selection, discount codes and presence as one revision; nothing changes (same revision) when nothing differs. Validate and quote read this state.",
  request: { params: contextPathSchema, body: jsonBody(browserContextStateSchema) },
  responses: { 200: jsonResponse("Context state", successEnvelope(contextSchema)), ...mutationErrors },
});

app.openapi(syncBrowserContextRoute, async (c) => {
  noStore(c);
  const state = c.req.valid("json");
  return ok(c, await syncBrowserStorefrontContext(c.get("db"), await browserOwner(c), c.req.valid("param").contextId, {
    // What prices the line, only: the price the buyer saw is the quote's to fence (its fingerprint), and
    // the names are display copies, so a cart sent again with them differently written is the same cart.
    lines: state.items.map((item) => ({
      variantId: item.variantId,
      quantity: item.quantity,
      productId: item.productId,
      ...(item.cartKey ? { cartKey: item.cartKey } : {}),
      ...(item.properties?.length ? { properties: item.properties } : {}),
      ...(item.purchaseOptions?.length ? { purchaseOptions: item.purchaseOptions } : {}),
    })),
    discountCodes: state.discountCodes ?? [],
    presence: state.presence ?? null,
    delivery: {
      countryCode: state.shippingCountryCode ?? null,
      cityId: state.city ?? null,
      zoneId: state.zone ?? null,
      areaId: state.area ?? null,
      adminArea: state.shippingAdminArea ?? null,
      postalCode: state.shippingPostalCode ?? null,
      shippingMethodId: state.shippingMethodId ?? null,
    },
  }));
});

const closeContextRoute = createRoute({
  method: "post",
  path: "/{contextId}/close",
  operationId: "storefront.context.close",
  agent: { revision: "required" },
  when: "Use when the buyer session in this storefront context is over.",
  tags: ["Storefront Agent Contexts"],
  summary: "Close a storefront context",
  request: { params: contextPathSchema, body: jsonBody(revisionBodySchema) },
  responses: { 200: jsonResponse("Closed context", successEnvelope(contextSchema)), ...mutationErrors },
});

app.openapi(closeContextRoute, async (c) => {
  noStore(c);
  const principal = requireStorefrontPrincipal(c);
  return ok(c, await closeAgentStorefrontContext(
    c.get("db"),
    principal.grantId,
    c.req.valid("param").contextId,
    c.req.valid("json").revision,
  ));
});

const getCartRoute = createRoute({
  method: "get",
  path: "/{contextId}/cart",
  operationId: "storefront.cart.get",
  when: "Use when reading the buyer's cart with current prices, stock and totals.",
  tags: ["Storefront Agent Contexts"],
  summary: "Rehydrate and validate the current storefront cart",
  request: { params: contextPathSchema },
  responses: { 200: jsonResponse("Authoritative cart", successEnvelope(cartProjectionSchema)), ...readErrors },
});

app.openapi(getCartRoute, async (c) => {
  noStore(c);
  const principal = requireStorefrontPrincipal(c);
  return ok(c, await getAgentStorefrontCart(c.get("db"), principal.grantId, c.req.valid("param").contextId));
});

function cartMutationRoute<T extends z.ZodRawShape>(
  method: "post" | "put" | "patch" | "delete",
  path: string,
  operationId: string,
  when: string,
  summary: string,
  bodySchema: z.ZodObject<T>,
) {
  return createRoute({
    method,
    path,
    operationId,
    agent: { revision: "required" },
    when,
    tags: ["Storefront Agent Contexts"],
    summary,
    request: { params: contextPathSchema, body: jsonBody(bodySchema) },
    responses: { 200: jsonResponse("Updated authoritative cart", successEnvelope(cartProjectionSchema)), ...mutationErrors },
  });
}

const addCartLineRoute = cartMutationRoute(
  "post",
  "/{contextId}/cart/items",
  "storefront.cart.add",
  "Use when adding a product SKU to the buyer's cart in this storefront context.",
  "Add a persisted variant to the storefront cart",
  z.object({ revision: revisionSchema, variantId: variantIdSchema, quantity: quantitySchema }).strict(),
);
app.openapi(addCartLineRoute, async (c) => {
  noStore(c);
  const principal = requireStorefrontPrincipal(c);
  const input = c.req.valid("json");
  return ok(c, await mutateAgentStorefrontCart(
    c.get("db"), principal.grantId, c.req.valid("param").contextId, input.revision,
    { kind: "add", variantId: input.variantId, quantity: input.quantity },
  ));
});

const setCartLineRoute = cartMutationRoute(
  "patch",
  "/{contextId}/cart/items",
  "storefront.cart.set_quantity",
  "Use when changing how many of one SKU the buyer's cart holds.",
  "Set storefront cart quantity",
  z.object({ revision: revisionSchema, variantId: variantIdSchema, quantity: quantitySchema }).strict(),
);
app.openapi(setCartLineRoute, async (c) => {
  noStore(c);
  const principal = requireStorefrontPrincipal(c);
  const input = c.req.valid("json");
  return ok(c, await mutateAgentStorefrontCart(
    c.get("db"), principal.grantId, c.req.valid("param").contextId, input.revision,
    { kind: "set", variantId: input.variantId, quantity: input.quantity },
  ));
});

const removeCartLineRoute = cartMutationRoute(
  "delete",
  "/{contextId}/cart/items",
  "storefront.cart.remove",
  "Use when removing one SKU from the buyer's cart.",
  "Remove a variant from the storefront cart",
  z.object({ revision: revisionSchema, variantId: variantIdSchema }).strict(),
);
app.openapi(removeCartLineRoute, async (c) => {
  noStore(c);
  const principal = requireStorefrontPrincipal(c);
  const input = c.req.valid("json");
  return ok(c, await mutateAgentStorefrontCart(
    c.get("db"), principal.grantId, c.req.valid("param").contextId, input.revision,
    { kind: "remove", variantId: input.variantId },
  ));
});

const clearCartRoute = cartMutationRoute(
  "delete",
  "/{contextId}/cart",
  "storefront.cart.clear",
  "Use when emptying the buyer's cart.",
  "Clear the storefront cart",
  revisionBodySchema,
);
app.openapi(clearCartRoute, async (c) => {
  noStore(c);
  const principal = requireStorefrontPrincipal(c);
  return ok(c, await mutateAgentStorefrontCart(
    c.get("db"), principal.grantId, c.req.valid("param").contextId, c.req.valid("json").revision,
    { kind: "clear" },
  ));
});

const applyDiscountRoute = cartMutationRoute(
  "put",
  "/{contextId}/discount",
  "storefront.discount.apply",
  "Use when applying a discount or coupon code to the buyer's cart (a code limited per customer needs customerPhone here and again on checkout.quote).",
  "Apply a storefront discount code",
  z.object({
    revision: revisionSchema,
    code: z.string().trim().min(1).max(100),
    customerPhone: phoneNumberSchema.optional().nullable().describe("The buyer's phone, checked against a per-customer limit. The context keeps it with the code, so checkout.quote and checkout.validate need it no more; omitted, the phone an earlier apply kept is used. Removing the discount, a cart edit, closing the context and placing the order clear it."),
  }).strict(),
);
app.openapi(applyDiscountRoute, async (c) => {
  noStore(c);
  const principal = requireStorefrontPrincipal(c);
  const input = c.req.valid("json");
  return ok(c, await setAgentStorefrontDiscount(
    c.get("db"), principal.grantId, c.req.valid("param").contextId, input.revision, input.code,
    // A code only an app answers to is a valid code here too.
    { customerPhone: input.customerPhone, apps: (await agentCheckoutApps(c)).apps },
  ));
});

const removeDiscountRoute = cartMutationRoute(
  "delete",
  "/{contextId}/discount",
  "storefront.discount.remove",
  "Use when removing the discount code from the buyer's cart.",
  "Remove the storefront discount code",
  revisionBodySchema,
);
app.openapi(removeDiscountRoute, async (c) => {
  noStore(c);
  const principal = requireStorefrontPrincipal(c);
  return ok(c, await setAgentStorefrontDiscount(
    c.get("db"), principal.grantId, c.req.valid("param").contextId, c.req.valid("json").revision, null,
  ));
});

const setDeliveryRoute = cartMutationRoute(
  "put",
  "/{contextId}/delivery",
  "storefront.delivery.set",
  "Use when choosing the buyer's delivery city, zone, area and method.",
  "Set and validate storefront delivery selection",
  z.object({
    revision: revisionSchema,
    countryCode: z.string().trim().regex(/^[A-Za-z]{2}$/, "Use a two-letter ISO country code.").nullable().optional().openapi({
      description: "The delivery country (absent or null: Bangladesh). Its shipping zone decides the delivery rates (storefront.shipping_methods.list). A cart with nothing physical is billed and taxed here (with the region and postal code).",
    }),
    cityId: z.string().trim().min(1).max(180).nullable(),
    zoneId: z.string().trim().min(1).max(180).nullable(),
    areaId: z.string().trim().min(1).max(180).nullable(),
    adminArea: z.string().trim().min(1).max(120).nullable().optional().openapi({
      description: "Outside Bangladesh: the region (state, province) as its address rules name or code it.",
    }),
    postalCode: z.string().trim().min(1).max(20).nullable().optional().openapi({
      description: "Outside Bangladesh: the postal code. Zones by postal-code prefix match on it.",
    }),
    shippingMethodId: z.string().trim().min(1).max(180).nullable(),
  }).strict(),
);
app.openapi(setDeliveryRoute, async (c) => {
  noStore(c);
  const principal = requireStorefrontPrincipal(c);
  const { revision, ...delivery } = c.req.valid("json");
  return ok(c, await setAgentStorefrontDelivery(
    c.get("db"), principal.grantId, c.req.valid("param").contextId, revision, delivery,
  ));
});

const validateCheckoutRoute = createRoute({
  method: "post",
  path: "/{contextId}/checkout/validate",
  operationId: "storefront.checkout.validate",
  agent: { risk: "read" },
  when: "Use when checking the cart and delivery choice are valid before checkout.",
  tags: ["Storefront Agent Contexts"],
  summary: "Check the context's cart as checkout will charge it",
  request: { params: contextPathSchema, body: jsonBody(contextValidationBodySchema) },
  responses: {
    200: jsonResponse("The cart as checkout will charge it", successEnvelope(cartValidationResponseSchema)),
    400: errorResponses[400],
    429: errorResponses[429],
    503: serviceUnavailableResponse,
    ...readErrors,
  },
});
app.openapi(validateCheckoutRoute, async (c) => {
  noStore(c);
  const call = await checkoutCall(c, c.req.valid("param").contextId);
  return ok(c, await validateContextCart(c, call, c.req.valid("json")));
});

const checkBrowserCartRoute = createRoute({
  method: "post",
  path: "/{contextId}/checkout/check",
  operationId: "storefront.checkout.check",
  agent: {
    exposure: "excluded",
    principals: ["visitor"],
    risk: "read",
    reason: "A browser's cart page, drawer and new line ask about the cart the browser holds (its lines, the prices it showed, its codes), storing nothing; an agent checks its context's cart with storefront.checkout.validate.",
  },
  tags: ["Storefront Agent Contexts"],
  summary: "Check the cart a browser holds against its context, storing nothing",
  description: "The cart page, the drawer and a line being added ask about the cart the browser holds (its lines, delivery selection and codes in the body): the same check as storefront.checkout.validate, nothing stored.",
  request: { params: contextPathSchema, body: jsonBody(cartValidationBodySchema) },
  responses: {
    200: jsonResponse("The cart as checkout will charge it", successEnvelope(cartValidationResponseSchema)),
    400: errorResponses[400],
    429: errorResponses[429],
    503: serviceUnavailableResponse,
    ...readErrors,
  },
});
app.openapi(checkBrowserCartRoute, async (c) => {
  noStore(c);
  const owner = await browserOwner(c);
  const call = contextCheckoutCall(c, await readStorefrontContextCheckoutState(c.get("db"), owner, c.req.valid("param").contextId));
  return ok(c, await validateContextCart(c, call, c.req.valid("json")));
});

const quoteCheckoutRoute = createRoute({
  method: "post",
  path: "/{contextId}/checkout/quote",
  operationId: "storefront.checkout.quote",
  agent: { risk: "read" },
  when: "Use when pricing the cart for checkout: items, discount, delivery and tax totals (submit takes its contextRevision and quoteFingerprint).",
  tags: ["Storefront Agent Contexts"],
  summary: "Quote the context's cart, discounts, delivery, tax and gift cards",
  request: { params: contextPathSchema, body: jsonBody(taxQuoteBodySchema) },
  responses: {
    200: jsonResponse("Authoritative checkout quote", successEnvelope(storefrontCheckoutQuoteSchema)),
    400: errorResponses[400],
    429: errorResponses[429],
    503: serviceUnavailableResponse,
    ...readErrors,
  },
});
app.openapi(quoteCheckoutRoute, async (c) => {
  noStore(c);
  const call = await checkoutCall(c, c.req.valid("param").contextId);
  return ok(c, await quoteContextCheckout(c, call, c.req.valid("json")));
});

const submitCheckoutRoute = createRoute({
  method: "post",
  path: "/{contextId}/checkout/submit",
  operationId: "storefront.checkout.submit",
  agent: { risk: "financial", idempotency: "required", revision: "required", limits: { response: 16_384 } },
  when: "Use when the buyer confirmed the quote and the order should be placed at it (a repeat with the same Idempotency-Key places it once).",
  tags: ["Storefront Agent Contexts"],
  summary: "Place the context's order at the reviewed revision and quote",
  request: { params: contextPathSchema, headers: checkoutIdempotencyHeadersSchema, body: jsonBody(checkoutSubmitBodySchema) },
  responses: {
    201: jsonResponse("Order created (or the committed order, replayed)", successEnvelope(storefrontCheckoutSubmitSchema)),
    400: errorResponses[400],
    401: errorResponses[401],
    403: errorResponses[403],
    404: errorResponses[404],
    409: conflictResponse,
    429: errorResponses[429],
    500: errorResponses[500],
    503: serviceUnavailableResponse,
  },
});
app.openapi(submitCheckoutRoute, async (c) => {
  noStore(c);
  const call = await checkoutCall(c, c.req.valid("param").contextId);
  return created(c, await submitContextCheckout(
    c, call, c.req.valid("json"), c.req.valid("header")["idempotency-key"],
    readStorefrontTrackingSignals(c.req.header(STOREFRONT_TRACKING_SIGNALS_HEADER)),
  ));
});

function beginContinuationRoute(path: string, operationId: string, risk: "security" | "financial", when: string, summary: string, bodySchema: z.ZodTypeAny) {
  return createRoute({
    method: "post",
    path,
    operationId,
    agent: {
      exposure: "continuation",
      risk,
      transport: "continuation",
      limits: { request: 16_384, response: 8192 },
      sensitive: true,
      continuation: { method: "POST", urlJsonPointer: "/data/browser/url", fieldsJsonPointer: "/data/browser/fields", sensitiveFields: ["continuationCode"] },
    },
    when,
    tags: ["Storefront Agent Contexts"],
    summary,
    request: { params: path.includes("{orderId}") ? orderPathSchema : contextPathSchema, body: jsonBody(bodySchema) },
    responses: { 201: jsonResponse("Secure storefront step started", successEnvelope(startedContinuationSchema)), ...mutationErrors },
  });
}

const beginCustomerAuthRoute = beginContinuationRoute(
  "/{contextId}/customer/auth",
  "storefront.customer_auth.begin",
  "security",
  "Use when the buyer must sign in: starts a hosted, secure sign-in for them to finish.",
  "Start secure customer authorization",
  z.object({}).strict(),
);
app.openapi(beginCustomerAuthRoute, async (c) => {
  noStore(c);
  const principal = requireStorefrontPrincipal(c);
  const params = c.req.valid("param");
  const continuation = await createAgentStorefrontContinuation(
    c.get("db"), principal.grantId, params.contextId, { kind: "customer_auth" },
  );
  const { bootstrapCode, ...view } = continuation;
  return created(c, {
    ...view,
    browser: continuationBootstrap(c.env, bootstrapCode),
    message: "Ask the customer to complete authorization in the secure storefront tab.",
  });
});

const customerAuthStatusRoute = createRoute({
  method: "get",
  path: "/{contextId}/customer/auth/{continuationId}",
  operationId: "storefront.customer_auth.status",
  agent: { exposure: "continuation" },
  when: "Use when checking whether the buyer finished signing in.",
  tags: ["Storefront Agent Contexts"],
  summary: "Get safe customer authorization status",
  request: { params: continuationStatusPathSchema },
  responses: {
    200: jsonResponse("Customer authorization status", successEnvelope(z.object({
      id: continuationIdSchema,
      kind: z.literal("customer_auth"),
      status: z.enum(["pending", "complete", "expired", "failed"]),
      expiresAt: z.string(),
      result: z.record(z.string(), z.unknown()).nullable(),
      message: z.string(),
    }))),
    ...readErrors,
  },
});
app.openapi(customerAuthStatusRoute, async (c) => {
  noStore(c);
  const principal = requireStorefrontPrincipal(c);
  const params = c.req.valid("param");
  const status = await getAgentStorefrontContinuationStatus(
    c.get("db"), principal.grantId, params.contextId, params.continuationId,
  );
  if (status.kind !== "customer_auth") throw new ForbiddenError("Continuation kind does not match customer authorization.");
  return ok(c, { ...status, kind: "customer_auth" as const });
});

const logoutCustomerRoute = createRoute({
  method: "post",
  path: "/{contextId}/customer/logout",
  operationId: "storefront.customer_auth.logout",
  agent: { risk: "security", revision: "required" },
  when: "Use when signing the buyer out of this session.",
  tags: ["Storefront Agent Contexts"],
  summary: "Revoke the bound customer session and clear context authority",
  request: { params: contextPathSchema, body: jsonBody(revisionBodySchema) },
  responses: {
    200: jsonResponse("Customer logged out", successEnvelope(z.object({ revision: revisionSchema, authenticated: z.literal(false) }))),
    ...mutationErrors,
  },
});
app.openapi(logoutCustomerRoute, async (c) => {
  noStore(c);
  const principal = requireStorefrontPrincipal(c);
  return ok(c, await logoutAgentStorefrontCustomer(
    c.get("db"), principal.grantId, c.req.valid("param").contextId, c.req.valid("json").revision,
  ));
});

const customerProfileRoute = createRoute({
  method: "get",
  path: "/{contextId}/customer/profile",
  operationId: "storefront.customer_profile.get",
  when: "Use when reading the signed-in buyer's profile.",
  tags: ["Storefront Agent Contexts"],
  summary: "Get the authorized customer profile",
  request: { params: contextPathSchema },
  responses: { 200: jsonResponse("Customer profile", successEnvelope(z.object({}).passthrough())), ...readErrors },
});
app.openapi(customerProfileRoute, async (c) => {
  noStore(c);
  const principal = requireStorefrontPrincipal(c);
  return ok(c, await getAgentStorefrontCustomerProfile(
    c.get("db"), principal.grantId, c.req.valid("param").contextId,
  ));
});

const updateCustomerProfileRoute = createRoute({
  method: "put",
  path: "/{contextId}/customer/profile",
  operationId: "storefront.customer_profile.update",
  when: "Use when changing the signed-in buyer's name.",
  tags: ["Storefront Agent Contexts"],
  summary: "Update the authorized customer's name",
  request: { params: contextPathSchema, body: jsonBody(profileUpdateSchema) },
  responses: { 200: jsonResponse("Updated customer profile", successEnvelope(z.object({}).passthrough())), ...mutationErrors },
});
app.openapi(updateCustomerProfileRoute, async (c) => {
  noStore(c);
  const principal = requireStorefrontPrincipal(c);
  return ok(c, await updateAgentStorefrontCustomerProfile(
    c.get("db"), principal.grantId, c.req.valid("param").contextId, c.req.valid("json"),
  ));
});

const customerAddressesRoute = createRoute({
  method: "post",
  path: "/{contextId}/customer/addresses",
  operationId: "storefront.customer_addresses.manage",
  when: "Use when listing or changing the signed-in buyer's saved addresses.",
  tags: ["Storefront Agent Contexts"],
  summary: "List or change the authorized customer's address book",
  description: "One action: list, create, update, set_default, set_default_billing or delete. Addresses follow their country's rules (GET /api/v1/address-rules/{countryCode}); a Bangladesh address sends the City/Thana/Area ids. Answers the address book, the default first.",
  request: { params: contextPathSchema, body: jsonBody(addressBookActionSchema) },
  responses: { 200: jsonResponse("The address book", successEnvelope(z.object({ addresses: z.array(customerAddressSchema) }))), ...mutationErrors },
});
app.openapi(customerAddressesRoute, async (c) => {
  noStore(c);
  const principal = requireStorefrontPrincipal(c);
  return ok(c, await manageAgentStorefrontCustomerAddresses(
    c.get("db"), principal.grantId, c.req.valid("param").contextId, c.req.valid("json"),
  ));
});

const listCustomerOrdersRoute = createRoute({
  method: "get",
  path: "/{contextId}/customer/orders",
  operationId: "storefront.orders.list",
  when: "Use when listing the signed-in buyer's orders.",
  tags: ["Storefront Agent Contexts"],
  summary: "List orders owned by the authorized customer",
  request: {
    params: contextPathSchema,
    query: z.object({ cursor: z.string().min(1).optional(), limit: z.coerce.number().int().min(1).max(50).optional() }),
  },
  responses: { 200: jsonResponse("Customer orders", successEnvelope(z.object({}).passthrough())), ...readErrors },
});
app.openapi(listCustomerOrdersRoute, async (c) => {
  noStore(c);
  const principal = requireStorefrontPrincipal(c);
  return ok(c, await listAgentStorefrontCustomerOrders(
    c.get("db"), principal.grantId, c.req.valid("param").contextId, c.req.valid("query"),
  ));
});

const getCustomerOrderRoute = createRoute({
  method: "get",
  path: "/{contextId}/customer/orders/{orderId}",
  operationId: "storefront.orders.get",
  when: "Use when reading one of the signed-in buyer's orders.",
  tags: ["Storefront Agent Contexts"],
  summary: "Get an order owned by the authorized customer",
  request: { params: orderPathSchema },
  responses: { 200: jsonResponse("Customer order", successEnvelope(z.object({}).passthrough())), ...readErrors },
});
app.openapi(getCustomerOrderRoute, async (c) => {
  noStore(c);
  const principal = requireStorefrontPrincipal(c);
  const params = c.req.valid("param") as { contextId: string; orderId: string };
  return ok(c, await getAgentStorefrontCustomerOrder(
    c.get("db"), principal.grantId, params.contextId, params.orderId,
  ));
});

const getReceiptRoute = createRoute({
  method: "get",
  path: "/{contextId}/orders/{orderId}/receipt",
  operationId: "storefront.receipt.get",
  when: "Use when reading the receipt of an order placed in this session.",
  tags: ["Storefront Agent Contexts"],
  summary: "Get a safe context-authorized order receipt",
  request: { params: orderPathSchema },
  responses: { 200: jsonResponse("Order receipt", successEnvelope(z.object({}).passthrough())), ...readErrors },
});
app.openapi(getReceiptRoute, async (c) => {
  noStore(c);
  const principal = requireStorefrontPrincipal(c);
  const params = c.req.valid("param") as { contextId: string; orderId: string };
  return ok(c, await getAgentStorefrontReceipt(
    c.get("db"), principal.grantId, params.contextId, params.orderId,
  ));
});

const createSupportRequestRoute = createRoute({
  method: "post",
  path: "/{contextId}/orders/{orderId}/support-requests",
  operationId: "storefront.orders.support_request.create",
  when: "Use when the buyer asks to cancel, return or get a refund on their order.",
  tags: ["Storefront Agent Contexts"],
  summary: "Submit a buyer support request for an authorized order",
  request: { params: orderPathSchema, body: jsonBody(supportRequestSchema) },
  responses: { 201: jsonResponse("Support request submitted", successEnvelope(z.object({}).passthrough())), ...mutationErrors },
});
app.openapi(createSupportRequestRoute, async (c) => {
  noStore(c);
  const principal = requireStorefrontPrincipal(c);
  const params = c.req.valid("param");
  const result = await createAgentStorefrontOrderSupportRequest(
    c.get("db"), principal.grantId, params.contextId, params.orderId, c.req.valid("json"),
  );
  await sendOrderSupportRequestNotification({
    db: c.get("db"),
    send: notificationSender(c),
    orderId: params.orderId,
    requestId: result.request.id,
    notificationType: "support_request_submitted",
    source: "agent-storefront-support-request",
    status: result.request.status,
    data: {
      supportRequestType: result.request.type,
      supportRequestTypeLabel: result.request.label,
      supportRequestStatus: result.request.status,
      supportRequestStatusLabel: getOrderSupportRequestStatusLabel(result.request.status),
    },
  });
  return created(c, result);
});

const beginOrderPaymentRoute = beginContinuationRoute(
  "/{contextId}/orders/{orderId}/payment",
  "storefront.orders.payment.begin",
  "financial",
  "Use when the buyer must pay an order online: starts a hosted payment.",
  "Start secure payment for an authorized order",
  z.object({}).strict(),
);
app.openapi(beginOrderPaymentRoute, async (c) => {
  noStore(c);
  const principal = requireStorefrontPrincipal(c);
  const params = c.req.valid("param") as { contextId: string; orderId: string };
  await getAgentStorefrontOrderAccess(c.get("db"), principal.grantId, params.contextId, params.orderId);
  const continuation = await createAgentStorefrontContinuation(
    c.get("db"), principal.grantId, params.contextId,
    { kind: "payment", orderId: params.orderId },
  );
  const { bootstrapCode, ...view } = continuation;
  return created(c, {
    ...view,
    browser: continuationBootstrap(c.env, bootstrapCode),
    message: "Complete payment in the secure storefront tab.",
  });
});

const paymentStatusRoute = createRoute({
  method: "get",
  path: "/{contextId}/payments/{continuationId}",
  operationId: "storefront.payment.status",
  agent: { exposure: "continuation" },
  when: "Use when checking whether a hosted payment completed.",
  tags: ["Storefront Agent Contexts"],
  summary: "Get safe hosted-payment status",
  request: { params: continuationStatusPathSchema },
  responses: { 200: jsonResponse("Payment status", successEnvelope(z.object({}).passthrough())), ...readErrors },
});
app.openapi(paymentStatusRoute, async (c) => {
  noStore(c);
  const principal = requireStorefrontPrincipal(c);
  const params = c.req.valid("param");
  const owned = await getAgentStorefrontContinuationStatus(
    c.get("db"), principal.grantId, params.contextId, params.continuationId,
  );
  if (owned.kind !== "payment") throw new ForbiddenError("Continuation kind does not match payment.");
  await refreshAgentStorefrontPaymentContinuation(c.get("db"), params.continuationId);
  const status = await getAgentStorefrontContinuationStatus(
    c.get("db"), principal.grantId, params.contextId, params.continuationId,
  );
  return ok(c, { ...status, kind: "payment" as const });
});

const beginPaymentRecoveryRoute = beginContinuationRoute(
  "/{contextId}/orders/{orderId}/payment-recovery",
  "storefront.payment_recovery.begin",
  "security",
  "Use when a buyer's online payment failed and they want to retry it.",
  "Start buyer-verified payment recovery",
  z.object({}).strict(),
);
app.openapi(beginPaymentRecoveryRoute, async (c) => {
  noStore(c);
  const principal = requireStorefrontPrincipal(c);
  const params = c.req.valid("param") as { contextId: string; orderId: string };
  const continuation = await createAgentStorefrontContinuation(
    c.get("db"), principal.grantId, params.contextId,
    { kind: "payment_recovery", orderId: params.orderId },
  );
  const { bootstrapCode, ...view } = continuation;
  return created(c, {
    ...view,
    browser: continuationBootstrap(c.env, bootstrapCode),
    message: "Ask the buyer to verify order access in the secure storefront tab.",
  });
});

const paymentRecoveryStatusRoute = createRoute({
  method: "get",
  path: "/{contextId}/payment-recoveries/{continuationId}",
  operationId: "storefront.payment_recovery.status",
  agent: { exposure: "continuation" },
  when: "Use when checking a payment recovery's status.",
  tags: ["Storefront Agent Contexts"],
  summary: "Get safe payment-recovery status",
  request: { params: continuationStatusPathSchema },
  responses: { 200: jsonResponse("Payment recovery status", successEnvelope(z.object({}).passthrough())), ...readErrors },
});
app.openapi(paymentRecoveryStatusRoute, async (c) => {
  noStore(c);
  const principal = requireStorefrontPrincipal(c);
  const params = c.req.valid("param");
  const status = await getAgentStorefrontContinuationStatus(
    c.get("db"), principal.grantId, params.contextId, params.continuationId,
  );
  if (status.kind !== "payment_recovery") throw new ForbiddenError("Continuation kind does not match payment recovery.");
  return ok(c, status);
});

const getContinuationStatusRoute = createRoute({
  method: "get",
  path: "/{contextId}/continuations/{continuationId}",
  operationId: "storefront.continuations.get",
  agent: { exposure: "continuation" },
  when: "Use when checking a hosted continuation's status (sign-in, payment).",
  tags: ["Storefront Agent Contexts"],
  summary: "Get safe storefront continuation status",
  request: { params: continuationPathSchema },
  responses: {
    200: jsonResponse("Safe continuation state", successEnvelope(z.object({
      id: continuationIdSchema,
      kind: z.enum(["customer_auth", "payment", "payment_recovery"]),
      status: z.enum(["pending", "complete", "expired", "failed"]),
      expiresAt: z.string(),
      result: z.record(z.string(), z.unknown()).nullable(),
      message: z.string(),
    }))),
    ...readErrors,
  },
});
app.openapi(getContinuationStatusRoute, async (c) => {
  noStore(c);
  const principal = requireStorefrontPrincipal(c);
  const params = c.req.valid("param");
  return ok(c, await getAgentStorefrontContinuationStatus(
    c.get("db"), principal.grantId, params.contextId, params.continuationId,
  ));
});

export { app as storefrontAgentContextRoutes };
