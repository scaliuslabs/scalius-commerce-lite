// One signed-in customer order: claim a receipt, detail, support requests and payment sessions.
import { deliveryPromiseSchema } from "../../schemas/delivery-promise";
import { checkoutAttributeAppsSchema } from "../../schemas/checkout-attribute-apps";
import { readCheckoutAttributeApps, readOrderCharges } from "@scalius/core/modules/order-kernel";
import { OpenAPIHono, z } from "@hono/zod-openapi";
import { createRoute } from "../../openapi/route";
import { claimGuestOrderToAccount } from "@scalius/core/modules/orders";
import { buyerUiOrderLines, getCustomerOrderDetailForOrder, getCustomerOwnedOrderForDetail, getCustomerPaymentSessionOrderForDetail } from "@scalius/core/modules/orders";
import { listOrderDiscountLines } from "@scalius/core/modules/promotions";
import { orderChargeSchema, orderDiscountLineSchema, presentOrderDiscountLines } from "../../schemas/storefront-discounts";
import { buyerOrderProgressSchema, buyerOrderTimelineSchema, parcelItemsSchema } from "../../schemas/order-tracking";
import {
    CUSTOMER_ORDER_SUPPORT_REQUEST_TYPES,
    getOrderSupportRequestStatusLabel,
} from "@scalius/core/modules/orders";
import { createCustomerOrderSupportRequest } from "@scalius/core/modules/conversations";
import { enforceBuyerWriteLimits } from "../../utils/conversation-http";
import { UnauthorizedError } from "../../utils/api-error";
import {
  jsonBody,
  jsonResponse,
  successEnvelope,
} from "../../schemas/responses";
import { nullableTimestampSchema } from "../../schemas/timestamps";
import { buyerOrderShippingAddressShape } from "../../schemas/entities";
import {
    buyerLineAddOnsSchema,
    buyerOrderFulfilmentSchema,
    orderAddOnTotalsSchema,
    orderFulfilmentShape,
    orderLineBundleSchema,
    orderLineFulfilmentShape,
    unitsToHandOverSchema,
} from "../../schemas/order-lines";
import { created, ok } from "../../utils/api-response";
import {
    createCustomerAccountPaymentSession,
    isPaymentSessionProcessingResult,
    resolvePaymentSessionRecovery,
    shownPaymentSchema,
} from "../payment/payment-session-create";
import { buyerOrderDetailViewSchema, buyerPaymentRecoverySchema, presentBuyerOrderDetailView } from "../shared/buyer-order-view";
import {
    acceptedPaymentSessionProcessing,
    paymentSessionProcessingResponse,
} from "../payment/payment-session-response";
import { sendOrderSupportRequestNotification } from "../../utils/order-notifications";
import { validateReceiptToken } from "../../utils/order-receipt-token";
import { requireCustomerSession } from "./shared";
import { returnableOrderLineSchema, supportRequestItemsSchema } from "../storefront-orders/shared";
import {
  composeOrderLineExtras,
  orderGiftCardTenderSchema,
  orderLineExtrasShape,
  presentOrderGiftCardTenders,
  withOrderLineExtras,
} from "../shared/order-line-extras";
import { notificationSender } from "../../background/notification-sender";
import { listActiveCheckoutRegistrations } from "@scalius/core/modules/plugins";
import { readStoreCurrency } from "@scalius/core/modules/markets";
import { buyerUiBlockSchema, PLUGIN_EXTENSION_RUN, readCheckoutAttributes } from "@scalius/shared/plugins";
import { createCheckoutAppFunctions, requestBuyerLanguage } from "../../plugins/checkout-functions";
import { getOptionalExecutionContext } from "../../utils/execution-context";

const app = new OpenAPIHono<{ Bindings: Env }>();

const claimCustomerOrderReceiptRoute = createRoute({
  agent: {
    exposure: "excluded",
    principals: ["customer"],
    idempotency: "supported",
    reason: "Browser-only account attachment requires both the private raw receipt proof and the live customer cookie; agent order ownership uses delegated immutable customer authority instead.",
  },
  method: "post",
  path: "/orders/{id}/claim-receipt",
  tags: ["Customer Auth"],
  summary: "Save a receipt-proven guest order to the authenticated customer account",
  request: {
    params: z.object({ id: z.string().trim().min(1).max(128) }),
    headers: z.object({
      "x-receipt-token": z.string().optional(),
    }),
    body: jsonBody(z.object({}).strict()),
  },
  responses: {
    200: jsonResponse("Order saved to the authenticated customer account", successEnvelope(z.object({
      orderId: z.string(),
      alreadyClaimed: z.boolean(),
    }))),
  },
  errors: [409],
});

app.openapi(claimCustomerOrderReceiptRoute, async (c) => {
  const { session } = await requireCustomerSession(c);
  if (!session.customerId) {
    throw new UnauthorizedError("Customer profile is incomplete. Please log in again.");
  }

  const orderId = c.req.valid("param").id;
  const receiptToken = c.req.valid("header")["x-receipt-token"];
  const db = c.get("db");
  await validateReceiptToken(db, orderId, receiptToken);
  // The account's PROVEN contacts decide, read from its row: never the session's copy of what was typed.
  const result = await claimGuestOrderToAccount(db, { orderId, customerId: session.customerId });

  return ok(c, {
    orderId: result.orderId,
    alreadyClaimed: result.alreadyClaimed,
  });
});

const customerRefundAttemptSchema = z.object({
  id: z.string(),
  orderId: z.string(),
  amount: z.number(),
  currency: z.string(),
  gateway: z.string(),
  status: z.string(),
  providerStatus: z.string().nullable(),
  active: z.boolean(),
  severity: z.enum(["info", "success", "warning", "danger"]),
  label: z.string(),
  message: z.string(),
  createdAt: nullableTimestampSchema,
  updatedAt: nullableTimestampSchema,
  nextProbeAt: nullableTimestampSchema,
  lastProbeAt: nullableTimestampSchema,
  refundedAt: nullableTimestampSchema,
  failedAt: nullableTimestampSchema,
});

const customerActiveRefundOperationSchema = z.object({
  active: z.literal(true),
  status: z.string(),
  severity: z.enum(["info", "success", "warning", "danger"]),
  label: z.string(),
  message: z.string(),
  amount: z.number(),
  currency: z.string(),
  gateway: z.string(),
  attemptCount: z.number(),
  nextProbeAt: nullableTimestampSchema,
  lastProbeAt: nullableTimestampSchema,
  providerStatus: z.string().nullable(),
});

const customerOrderSupportRequestTypeSchema = z.enum(CUSTOMER_ORDER_SUPPORT_REQUEST_TYPES);

const customerOrderSupportRequestSchema = z.object({
  id: z.string(),
  orderId: z.string(),
  customerId: z.string().nullable(),
  type: customerOrderSupportRequestTypeSchema,
  status: z.string(),
  active: z.boolean(),
  severity: z.enum(["info", "success", "warning", "danger"]),
  label: z.string(),
  actionLabel: z.string(),
  reason: z.string(),
  goodsAwaited: z.boolean(),
  submittedAt: nullableTimestampSchema,
  resolvedAt: nullableTimestampSchema,
  createdAt: nullableTimestampSchema,
  updatedAt: nullableTimestampSchema,
});

const customerOrderSupportRequestActionSchema = z.object({
  type: customerOrderSupportRequestTypeSchema,
  label: z.string(),
  description: z.string(),
  eligible: z.boolean(),
  disabledReason: z.string().nullable(),
  /** A return: the delivered lines to choose from. */
  returnableItems: z.array(returnableOrderLineSchema).optional(),
});

const customerOrderDetailSchema = z.object({
  buyerUi: z.array(buyerUiBlockSchema),
  /** The apps' checkout answers the buyer gave (`<app id>.<key>`: a delivery day and window), shown with `attributeApps`' words. */
  appAnswers: z.record(z.string(), z.string()),
  attributeApps: checkoutAttributeAppsSchema,
  order: z.object({
    id: z.string(),
    orderNumber: z.number().int().nullable(),
    invoiceNumber: z.number().nullable(),
    status: z.string(),
    totalAmount: z.number(),
    paidAmount: z.number(),
    balanceDue: z.number(),
    returnedNotCharged: z.number().openapi({ description: "What the items that came back before they were paid for were worth: no part of what the buyer pays." }),
    refundedAmount: z.number().openapi({ description: "Of the total, what refunds gave back: `paidAmount`, `balanceDue`, `returnedNotCharged` and this make the total." }),
    shippingCharge: z.number(),
    discountAmount: z.number().nullable(),
    currencyCode: z.string().nullable(),
    currencyDecimalPlaces: z.number().int(),
    subtotalAmountMinor: z.number().int().nullable(),
    shippingAmountMinor: z.number().int().nullable(),
    shippingMethodId: z.string().nullable(),
    shippingMethodName: z.string().nullable(),
    shippingMethodDescription: z.string().nullable(),
    shippingMethodBaseAmountMinor: z.number().int().nullable(),
    shippingFeeWaived: z.boolean().nullable(),
    discountAmountMinor: z.number().int().nullable(),
    taxAmountMinor: z.number().int(),
    totalAmountMinor: z.number().int().nullable(),
    taxLabel: z.string().nullable(),
    pricesIncludeTax: z.boolean(),
    paymentStatus: z.string(),
    paymentMethod: z.string(),
    /** An invoice's terms (pay later by its due date); null when the order is not paid by invoice. */
    paymentTerms: z.object({
      kind: z.literal("net"),
      days: z.number().int(),
      dueAt: z.string(),
      overdue: z.boolean(),
    }).nullable(),
    fulfillmentStatus: z.string(),
    expectedDelivery: deliveryPromiseSchema.nullable(),
    /** The shipping-address snapshot; null fields when nothing ships (pickup, service-only or digital orders). */
    ...buyerOrderShippingAddressShape,
    ...orderFulfilmentShape,
    /** The order thread, once the buyer or the store has written on it. */
    conversationId: z.string().nullable(),
    notes: z.string().nullable(),
    statusLabel: z.string(),
    customerName: z.string(),
    customerPhone: z.string().nullable().openapi({ description: "E.164; null for an order placed without a phone (only digital or service lines, Customer accounts opt-in)." }),
    createdAt: nullableTimestampSchema,
    updatedAt: nullableTimestampSchema,
  }).passthrough(),
  items: z.array(z.object({
    id: z.string(),
    productId: z.string(),
    variantId: z.string().nullable(),
    quantity: z.number(),
    price: z.number(),
    productName: z.string().nullable(),
    productSlug: z.string().nullable(),
    productImage: z.string().nullable(),
    variantLabel: z.string().nullable(),
    unitPrice: z.number(),
    lineTotal: z.number(),
    unitsTotalMinor: z.number().int().openapi({ description: "The row's units at their unit prices (`lineTotal` in minor units)." }),
    unitPriceMinor: z.number().int().nullable(),
    lineSubtotalMinor: z.number().int().nullable(),
    discountAmountMinor: z.number().int().nullable(),
    taxableAmountMinor: z.number().int().nullable(),
    taxAmountMinor: z.number().int(),
    ...orderLineFulfilmentShape,
    fulfillableQuantity: unitsToHandOverSchema,
    ...orderLineExtrasShape,
    /** The bundle the line was bought in: a store kit's lines name its SKU and product, so Buy again puts the kit back. */
    bundle: orderLineBundleSchema.nullable().optional(),
    addOns: buyerLineAddOnsSchema,
    createdAt: nullableTimestampSchema,
  }).passthrough()),
  /** Each handed-over action: a parcel sent, a pickup, a performed service. */
  fulfillments: z.array(buyerOrderFulfilmentSchema),
  shipments: z.array(z.object({
    id: z.string(),
    providerType: z.string(),
    providerName: z.string().nullable(),
    status: z.string(),
    rawStatus: z.string().nullable(),
    trackingId: z.string().nullable(),
    trackingUrl: z.string().nullable(),
    courierName: z.string().nullable(),
    note: z.string().nullable(),
    shipmentAmount: z.number().nullable(),
    isFinalShipment: z.boolean(),
    items: parcelItemsSchema,
    statusLabel: z.string(),
    lastChecked: nullableTimestampSchema,
    updatedAt: nullableTimestampSchema,
    createdAt: nullableTimestampSchema,
  }).passthrough()),
  payments: z.array(z.object({
    id: z.string(),
    amount: z.number(),
    currency: z.string(),
    paymentMethod: z.string(),
    paymentType: z.string(),
    status: z.string(),
    codReceiptUrl: z.string().nullable(),
    createdAt: nullableTimestampSchema,
    updatedAt: nullableTimestampSchema,
  }).passthrough()),
  refundAttempts: z.array(customerRefundAttemptSchema),
  activeRefundOperation: customerActiveRefundOperationSchema.nullable(),
  supportRequests: z.array(customerOrderSupportRequestSchema),
  supportRequestActions: z.array(customerOrderSupportRequestActionSchema),
  supportRequestIntro: z.string().nullable().openapi({ description: "The store's own words over the order's requests; null: the storefront shows its default in the page language." }),
  paymentPlan: z.object({
    totalAmount: z.number(),
    depositAmount: z.number(),
    balanceDue: z.number(),
    balanceDueDate: z.string().nullable(),
    status: z.string(),
    depositPaidAt: nullableTimestampSchema,
    balancePaidAt: nullableTimestampSchema,
    createdAt: nullableTimestampSchema,
    updatedAt: nullableTimestampSchema,
  }).passthrough().nullable(),
  cod: z.object({
    codStatus: z.string(),
    deliveryAttempts: z.number(),
    failureReason: z.string().nullable(),
    collectedAmount: z.number().nullable(),
    receiptUrl: z.string().nullable(),
    lastAttemptAt: nullableTimestampSchema,
    collectedAt: nullableTimestampSchema,
    updatedAt: nullableTimestampSchema,
  }).passthrough().nullable(),
  progress: buyerOrderProgressSchema,
  timeline: buyerOrderTimelineSchema,
  /** Each discount the order used: `amount` off the items, `shippingAmount` off delivery. */
  discounts: z.array(orderDiscountLineSchema),
  /** The charges apps added to the order, each a row under its own title. */
  charges: z.array(orderChargeSchema),
  paymentRecovery: buyerPaymentRecoverySchema,
  /** What the buyer is shown of the order, decided here: the receipt sends the same. */
  buyerView: buyerOrderDetailViewSchema,
  /** Gift cards still paying for the order, in commit order (released or refunded ones are left out). */
  giftCardTenders: z.array(orderGiftCardTenderSchema),
  /**
   * The apps' add-ons as rows of the money summary, from what the order's
   * lines froze, folded here in the buyer's language: the page draws them
   * as they are, after Subtotal (the items alone).
   */
  addOns: orderAddOnTotalsSchema,
});

const getCustomerOrderDetailRoute = createRoute({
  agent: {
    exposure: "excluded",
    principals: ["customer"],
    sensitive: true,
    reason: "Private customer-cookie order detail projection; use storefront.orders.get with delegated immutable customer ownership.",
  },
  method: "get",
  path: "/orders/{id}",
  tags: ["Customer Auth"],
  summary: "Get one authenticated customer order with timeline",
  request: {
    headers: z.object({
      "x-storefront-language": z.string().min(1).max(35).optional(),
      "x-storefront-locale": z.string().min(1).max(35).optional(),
    }),
    params: z.object({
      id: z.string(),
    }),
    query: z.object({
      buyerUi: z.enum(["run"]).optional().openapi({
        description: "`run`: the apps draw their blocks for the order's slots (`buyerUi`), one run per slot. Only the account order page's own read asks; absent (Buy again, an ownership check), no app runs and `buyerUi` is empty.",
      }),
    }),
  },
  responses: { 200: jsonResponse("Customer order detail", successEnvelope(customerOrderDetailSchema)) },
});

app.openapi(getCustomerOrderDetailRoute, async (c) => {

  const { session } = await requireCustomerSession(c);
  if (!session.customerId) {
    throw new UnauthorizedError("Customer profile is incomplete. Please log in again.");
  }

  const orderId = c.req.valid("param").id;
  const order = await getCustomerOwnedOrderForDetail(c.get("db"), session.customerId, orderId);
  const [detail, discountLines, paymentRecovery] = await Promise.all([
    getCustomerOrderDetailForOrder(c.get("db"), order, requestBuyerLanguage(null, c.req.header("x-storefront-language"))),
    listOrderDiscountLines(c.get("db"), orderId),
    resolvePaymentSessionRecovery(c, {
      orderId,
      proof: { kind: "customer_account", customerId: session.customerId },
      order: getCustomerPaymentSessionOrderForDetail(order),
    }),
  ]);
  const buyerView = presentBuyerOrderDetailView(order, "account", paymentRecovery, detail.activeRefundOperation !== null);
  const lineExtras = await composeOrderLineExtras(c.get("db"), {
    orderId,
    orderItemIds: detail.items.map((item) => item.id),
    audience: "buyer",
    currencyDecimalPlaces: order.currencyDecimalPlaces,
    // The signed-in buyer's own order: a message they may read shows (ids only); the receipt never does.
    deliveryMessages: true,
  });
  const giftCardTenders = await presentOrderGiftCardTenders(c.get("db"), orderId, order.currencyDecimalPlaces);
  const db = c.get("db");
  const apps = createCheckoutAppFunctions({
    env: c.env,
    // The buyer's language: every app word and function run speaks it.
    language: requestBuyerLanguage(null, c.req.header("x-storefront-language")),
    ctx: getOptionalExecutionContext(c) as ExecutionContext | undefined,
    db,
    registrations: await listActiveCheckoutRegistrations(db),
    buyerRequest: c.req.raw,
  });
  // The apps draw only when the account order page's own read asks (`buyerUi=run`).
  const buyerUi = apps.points.has(PLUGIN_EXTENSION_RUN) && c.req.valid("query").buyerUi === "run"
    ? await apps.buyerUi?.({
      targets: ["account.order", "order.line.after"],
      language: c.req.header("x-storefront-language"),
      locale: c.req.header("x-storefront-locale"),
      currency: order.currencyCode ?? (await readStoreCurrency(db)).code,
      attributes: readCheckoutAttributes(order.attributes),
      customer: { id: session.customerId },
      // Each row's facts: the per-line slot draws under each row.
      orderLines: buyerUiOrderLines(detail.items),
      order: {
        orderId,
        status: order.status,
        paymentStatus: order.paymentStatus,
        lines: detail.items.flatMap((item) => item.variantId
          ? [{ productId: item.productId, variantId: item.variantId, quantity: item.quantity }]
          : []),
      },
    }) ?? []
    : [];

  // The apps' answers the buyer gave, with their words (one read, only when there are answers).
  const appAnswers = readCheckoutAttributes(order.attributes);
  const attributeApps = await readCheckoutAttributeApps(db, appAnswers);
  return ok(c, {
    ...detail,
    buyerUi,
    appAnswers,
    attributeApps,
    giftCardTenders,
    items: detail.items.map((item) => withOrderLineExtras(item, lineExtras)),
    discounts: presentOrderDiscountLines(discountLines, order.currencyDecimalPlaces),
    charges: await readOrderCharges(db, order),
    paymentRecovery,
    buyerView,
  });
});

const createCustomerOrderSupportRequestRoute = createRoute({
  agent: {
    exposure: "excluded",
    principals: ["customer"],
    openWorld: true,
    sensitive: true,
    reason: "Customer-cookie support mutation is duplicated by storefront.orders.support_request.create, which preserves delegated ownership and notification delivery.",
  },
  method: "post",
  path: "/orders/{id}/support-requests",
  tags: ["Customer Auth"],
  summary: "Create an authenticated customer support request for an owned order",
  request: {
    params: z.object({
      id: z.string(),
    }),
    body: jsonBody(z.object({
      type: customerOrderSupportRequestTypeSchema,
      reason: z.string().trim().min(3).max(500),
      message: z.string().trim().max(1000).nullable().optional(),
      items: supportRequestItemsSchema.optional(),
    }).strict()),
  },
  responses: {
    201: jsonResponse("Customer support request created", successEnvelope(z.object({
      request: customerOrderSupportRequestSchema,
      supportRequests: z.array(customerOrderSupportRequestSchema),
      supportRequestActions: z.array(customerOrderSupportRequestActionSchema),
      supportRequestIntro: z.string(),
      conversationId: z.string(),
    }))),
  },
  errors: [409, 503],
});

app.openapi(createCustomerOrderSupportRequestRoute, async (c) => {

  const { session } = await requireCustomerSession(c);
  if (!session.customerId) {
    throw new UnauthorizedError("Customer profile is incomplete. Please log in again.");
  }

  const db = c.get("db");
  const orderId = c.req.valid("param").id;
  const body = c.req.valid("json");
  await enforceBuyerWriteLimits(c, "support-request", { customerId: session.customerId });
  const result = await createCustomerOrderSupportRequest(db, session.customerId, orderId, body);
  await sendOrderSupportRequestNotification({
    db,
    send: notificationSender(c),
    orderId,
    requestId: result.request.id,
    notificationType: "support_request_submitted",
    source: "customer-support-request",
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

/** Card gateways return `stripe` (browser confirmation); hosted gateways return `hosted` (redirect). */
const customerPaymentSessionSchema = z.object({
  gateway: z.string(),
  paymentType: z.enum(["full", "deposit", "balance"]),
  amount: z.number(),
  currency: z.string(),
  stripe: z.object({
    clientSecret: z.string().optional(),
    paymentIntentId: z.string().optional(),
    publishableKey: z.string(),
    amount: z.number(),
    currency: z.string(),
  }).optional(),
  hosted: z.object({
    gatewayUrl: z.string().optional(),
    sessionKey: z.string().optional(),
  }).optional(),
});

const createCustomerOrderPaymentSessionRoute = createRoute({
  agent: {
    exposure: "excluded",
    principals: ["customer"],
    risk: "financial",
    openWorld: true,
    sensitive: true,
    reason: "Returns provider client-secret or hosted-session material; use storefront.orders.payment.begin and storefront.payment.status with secure browser continuation.",
  },
  method: "post",
  path: "/orders/{id}/payment-session",
  tags: ["Customer Auth"],
  summary: "Create an authenticated customer payment session for an owned order",
  request: {
    params: z.object({
      id: z.string(),
    }),
    body: jsonBody(z.object({
      gateway: z.string().max(64).optional(),
      replaceExistingAttempt: z.boolean().optional(),
      shown: shownPaymentSchema,
    }).strict()),
  },
  responses: {
    200: jsonResponse("Customer payment session created", successEnvelope(customerPaymentSessionSchema)),
    202: paymentSessionProcessingResponse,
  },
  errors: [409, 503],
});

app.openapi(createCustomerOrderPaymentSessionRoute, async (c) => {

  const { session } = await requireCustomerSession(c);
  if (!session.customerId) {
    throw new UnauthorizedError("Customer profile is incomplete. Please log in again.");
  }

  const orderId = c.req.valid("param").id;
  const body = c.req.valid("json");
  const result = await createCustomerAccountPaymentSession(c, {
    orderId,
    customerId: session.customerId,
    shown: body.shown,
    ...(body.gateway ? { gateway: body.gateway } : {}),
    ...(body.replaceExistingAttempt !== undefined
      ? { replaceExistingAttempt: body.replaceExistingAttempt }
      : {}),
  });
  if (isPaymentSessionProcessingResult(result)) {
    return acceptedPaymentSessionProcessing(c, result);
  }

  return ok(c, result);
});

export { app as customerOrderRoutes };
