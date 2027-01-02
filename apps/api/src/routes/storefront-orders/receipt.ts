// Order lookup OTP, the guest receipt, and the account-owner receipt proof.
import { checkoutAttributeAppsSchema } from "../../schemas/checkout-attribute-apps";
import { buyerLineNames, buyerLineUnitPrice, foldBuyerOrderLines, orderLineOrder, pricedForMethodSql, readOrderCharges, readCheckoutAttributeApps, returnedNotChargedMinorSql, unitsLeftSql } from "@scalius/core/modules/order-kernel";
import { OpenAPIHono, z } from "@hono/zod-openapi";
import { refundedOfTotalMinor } from "@scalius/shared/order-summary-rows";
import { createRoute } from "../../openapi/route";
import { orders, orderItems, currentLineEntries, media } from "@scalius/database/schema";
import { listOrderDiscountLines } from "@scalius/core/modules/promotions";
import { orderChargeSchema, orderDiscountLineSchema, presentOrderDiscountLines } from "../../schemas/storefront-discounts";
import { and, eq, isNull, sql } from "drizzle-orm";
import {
  getCustomerBySession,
  listOrderCodeOptions,
  readCustomerIdentity,
} from "@scalius/core/modules/customers";
import { buyerOrderShippingAddress, issueAccountOwnerReceipt, orderReferenceKey, orderShippingAddressSelection } from "@scalius/core/modules/orders";
import { buyerOrderShippingAddressShape } from "../../schemas/entities";
import {
  buyerOrderView,
} from "@scalius/shared/buyer-order-view";
import {
  buyerOrderFacts,
  buyerOrderViewSelection,
  getBuyerOrderTracking,
  getCustomerPaymentSessionOrderForDetail,
  orderLineTypesSql,
  presentBuyerPaymentTerms,
} from "@scalius/core/modules/orders";
import { checkoutHoldExpiredSql, paymentHeldSql } from "@scalius/core/modules/payments";
import { resolvePaymentSessionRecovery } from "../payment/payment-session-create";
import {
  buyerOrderDetailViewSchema,
  buyerOrderViewSchema,
  buyerPaymentRecoverySchema,
  presentBuyerOrderDetailView,
} from "../shared/buyer-order-view";
import { buyerOrderTrackingSchema } from "../../schemas/order-tracking";
import {
  findOrderByReferenceAndContact,
  ORDER_LOOKUP_NOT_FOUND_MESSAGE,
  sendOrderLookupOtp,
  verifyOrderLookupOtp,
  getReceiptOrderSupportRequestStateForOrder,
  findOrderConversationId,
  listBuyerOrderFulfilments,
} from "@scalius/core/modules/orders";
import {
  orderMoneyAmounts,
  orderMoneySelection,
  buyerUiOrderLines,
  presentBuyerLineAddOns,
  presentOrderLineFulfilment,
  presentOrderPickup,
  presentShippingMethodKind,
} from "@scalius/core/modules/orders/browser";
import { buyerOrderAddOnTotals } from "@scalius/shared/add-on-folding";
import {
  buyerLineAddOnsSchema,
  buyerLineIdsSchema,
  buyerOrderFulfilmentSchema,
  orderAddOnTotalsSchema,
  orderFulfilmentShape,
  orderLineBundleSchema,
  orderLineFulfilmentShape,
  unitsToHandOverSchema,
} from "../../schemas/order-lines";
import { readDeliveryPromise } from "@scalius/shared/delivery-promise";
import { fromMinor } from "@scalius/shared/money";
import { deliveryPromiseSchema } from "../../schemas/delivery-promise";
import { buyerUiBlockSchema, PLUGIN_EXTENSION_RUN, readCheckoutAttributes } from "@scalius/shared/plugins";
import { listActiveCheckoutRegistrations } from "@scalius/core/modules/plugins";
import { readStoreCurrency } from "@scalius/core/modules/markets";
import { createCheckoutAppFunctions, requestBuyerLanguage } from "../../plugins/checkout-functions";
import { getOptionalExecutionContext } from "../../utils/execution-context";
import { storedObjectKeyUrl } from "@scalius/core/integrations/storage";
import { publishedMediaObjectKey } from "@scalius/core/modules/media-references";
import { CUSTOMER_AUTH_OTP_CHANNELS } from "@scalius/shared/customer-auth-policy";
import { NotFoundError, RateLimitError, UnauthorizedError } from "../../utils/api-error";
import { isWithinRateLimit } from "../../utils/rate-limit";
import { getCredentialEncryptionKey, getCustomerSessionHashKey } from "../../utils/encryption-key";
import { requestAppProviders } from "../../plugins/providers/app-providers";
import { refuseClosedOrder, validateReceiptToken } from "../../utils/order-receipt-token";
import { ok } from "../../utils/api-response";
import {
  successEnvelope,
} from "../../schemas/responses";
import { authMiddleware } from "../../middleware/auth";
import { getTrustedClientIp } from "../../utils/client-ip";
import {
  composeOrderLineExtras,
  orderGiftCardTenderSchema,
  orderLineExtrasShape,
  presentOrderGiftCardTenders,
  withOrderLineExtras,
} from "../shared/order-line-extras";
import {
  firstNameOf,
  receiptSupportRequestSchema,
  receiptSupportRequestActionSchema,
  CUSTOMER_SESSION_HEADER,
  getCustomerSessionTokenFromRequest,
} from "./shared";
import { afterResponse } from "../../background/after-response";
import { codeMessage, sendAuthOtp, sendAuthOtpLater } from "../../background/otp-sender";
import { codeSentSchema } from "../../schemas/code-sent";

const app = new OpenAPIHono<{ Bindings: Env }>();

const RECEIPT_TOKEN_HEADER = "X-Receipt-Token";

function getReceiptTokenFromHeader(c: { req: { header: (name: string) => string | undefined } }): string | undefined {
  const token = c.req.header(RECEIPT_TOKEN_HEADER)?.trim();
  return token || undefined;
}

const unixToDate = (timestamp: number | null): Date | null => {
  if (!timestamp) return null;
  return new Date(timestamp * 1000);
};

const orderReceiptSchema = z.object({
  buyerUi: z.array(buyerUiBlockSchema),
  /** The apps' checkout answers the buyer gave (`<app id>.<key>`: a delivery day and window), shown with `attributeApps`' words. */
  appAnswers: z.record(z.string(), z.string()),
  attributeApps: checkoutAttributeAppsSchema,
  id: z.string(),
  /** Short per-store order number shown as "#1001"; null only for orders placed before numbering. */
  orderNumber: z.number().int().nullable(),
  customerName: z.string(),
  /** The phone the courier calls (null: placed without one). The receipt is proof-gated, so the buyer sees their own contact. */
  customerPhone: z.string().nullable(),
  customerEmail: z.string().nullable(),
  /** True when the order is saved to a customer account. */
  accountLinked: z.boolean(),
  /** The shipping-address snapshot; null fields when nothing ships (pickup, service-only or digital orders). */
  ...buyerOrderShippingAddressShape,
  ...orderFulfilmentShape,
  /** Each handed-over action: a parcel sent, a pickup, a performed service. */
  fulfillments: z.array(buyerOrderFulfilmentSchema),
  /** The order thread, once the buyer or the store has written on it. */
  conversationId: z.string().nullable(),
  totalAmount: z.number(),
  shippingCharge: z.number(),
  discountAmount: z.number().nullable(),
  currencyCode: z.string().nullable(),
  currencyDecimalPlaces: z.number().int(),
  subtotalAmountMinor: z.number().int().nullable(),
  shippingAmountMinor: z.number().int().nullable(),
  shippingMethodId: z.string().nullable(),
  shippingMethodName: z.string().nullable(),
  shippingMethodDescription: z.string().nullable(),
  /** The delivery days promised when the order got its delivery method; null when none were. */
  expectedDelivery: deliveryPromiseSchema.nullable(),
  shippingMethodBaseAmountMinor: z.number().int().nullable(),
  shippingFeeWaived: z.boolean().nullable(),
  discountAmountMinor: z.number().int().nullable(),
  /** Each discount the order used: `amount` off the items, `shippingAmount` off delivery. */
  discounts: z.array(orderDiscountLineSchema),
  charges: z.array(orderChargeSchema),
  /** The buyer's order note. */
  notes: z.string().nullable(),
  /** Where the order is: shown when the receipt is opened to track it. */
  tracking: buyerOrderTrackingSchema,
  taxAmountMinor: z.number().int(),
  totalAmountMinor: z.number().int().nullable(),
  taxLabel: z.string().nullable(),
  pricesIncludeTax: z.boolean(),
  status: z.string(),
  paymentMethod: z.string().nullable(),
  paymentStatus: z.string(),
  paidAmount: z.number(),
  balanceDue: z.number(),
  returnedNotCharged: z.number().openapi({ description: "What the items that came back before they were paid for were worth: no part of what the buyer pays." }),
  refundedAmount: z.number().openapi({ description: "Of the total, what refunds gave back: `paidAmount`, `balanceDue`, `returnedNotCharged` and this make the total." }),
  /** An invoice's terms (pay later by its due date); null when the order is not paid by invoice. */
  paymentTerms: z.object({
    kind: z.literal("net"),
    days: z.number().int(),
    dueAt: z.string(),
    overdue: z.boolean(),
  }).nullable(),
  /** Gift cards still paying for the order, in commit order (released or refunded ones are left out). */
  giftCardTenders: z.array(orderGiftCardTenderSchema),
  /** The apps' add-ons as summary rows, from the order's real lines: the page draws them as they are. */
  addOns: orderAddOnTotalsSchema,
  createdAt: z.string().nullable(),
  updatedAt: z.string().nullable(),
  items: z.array(z.object({
    id: z.string(),
    lineIds: buyerLineIdsSchema,
    productId: z.string(),
    variantId: z.string().nullable(),
    quantity: z.number(),
    price: z.number(),
    productName: z.string().nullable(),
    productImage: z.string().nullable(),
    variantLabel: z.string().nullable(),
    unitPriceMinor: z.number().int().nullable(),
    lineSubtotalMinor: z.number().int().nullable(),
    discountAmountMinor: z.number().int().nullable(),
    taxableAmountMinor: z.number().int().nullable(),
    taxAmountMinor: z.number().int(),
    ...orderLineFulfilmentShape,
    fulfillableQuantity: unitsToHandOverSchema,
    ...orderLineExtrasShape,
    /** The kit or app bundle the row was bought in: a kit's items are the rows sharing its `id`. Null for a plain line. */
    bundle: orderLineBundleSchema.nullable(),
    addOns: buyerLineAddOnsSchema,
  })),
  supportRequests: z.array(receiptSupportRequestSchema),
  supportRequestActions: z.array(receiptSupportRequestActionSchema),
  supportRequestIntro: z.string(),
  /** What the buyer is shown of the order, decided here: the account order page sends the same. */
  buyerView: buyerOrderDetailViewSchema,
  /**
   * The payment the buyer may make (methods, type, amount), or why none would
   * be accepted; null when the read asked to omit it (`paymentRecovery=omit`:
   * the receipt's status poll), and then `buyerView.paymentAction` is null.
   */
  paymentRecovery: buyerPaymentRecoverySchema.nullable(),
});

// ─── Track your order (public lookup) ──────────────────────────────────────
// The order number alone shows nothing (audit R2 F5). With the last 4 digits
// of the order's phone, or its email, it opens a status view: first name,
// items, totals and tracking; no address, phone, email or surname. Order
// numbers are guessable, so every miss (number or contact) is the same 404,
// each buyer IP and each order get a strict budget, and an order's day takes 20
// misses from everywhere before only a code opens it. Full details,
// requests, downloads and messages need a code through a channel the merchant
// chose, sent to a contact saved on the order.

const orderLookupReferenceSchema = z.string().trim().min(1).max(64)
  .openapi({ description: 'Order number ("#1001") or order id' });
const orderLookupContactSchema = z.string().trim().min(1).max(254)
  .openapi({ description: "The last 4 digits of the phone number on the order, or its email" });

const orderCodeOptionSchema = z.object({
  channel: z.enum(CUSTOMER_AUTH_OTP_CHANNELS),
  destination: z.string().openapi({ description: 'Masked contact on the order ("01•••••678")' }),
});

const orderLookupStatusSchema = z.object({
  orderNumber: z.number().int().nullable(),
  /** First name only; nothing else that identifies the buyer. */
  firstName: z.string().nullable(),
  status: z.string(),
  paymentStatus: z.string(),
  /** The payment method id ("cod"), so the page words an unpaid balance as the receipt does ("Due on delivery"). */
  paymentMethod: z.string().nullable(),
  createdAt: z.string().nullable(),
  requiresShipping: z.boolean(),
  shippingMethodKind: z.string().nullable(),
  shippingMethodName: z.string().nullable(),
  /** The delivery days promised when the order got its delivery method; null when none were. */
  expectedDelivery: deliveryPromiseSchema.nullable(),
  currencyCode: z.string().nullable(),
  currencyDecimalPlaces: z.number().int(),
  subtotal: z.number(),
  shipping: z.number(),
  discount: z.number(),
  tax: z.number(),
  total: z.number(),
  paid: z.number(),
  balanceDue: z.number(),
  returnedNotCharged: z.number().openapi({ description: "What the items that came back before they were paid for were worth: no part of what the buyer pays." }),
  refunded: z.number().openapi({ description: "Of the total, what refunds gave back: `paid`, `balanceDue`, `returnedNotCharged` and this make the total." }),
  items: z.array(z.object({
    productName: z.string().nullable(),
    variantLabel: z.string().nullable(),
    quantity: z.number().int(),
    productImage: z.string().nullable(),
  })),
  tracking: buyerOrderTrackingSchema,
  /** Where a code to open the full order can go: the store's chosen channels that reach this order. */
  codeOptions: z.array(orderCodeOptionSchema),
  /** The order's status and payment words, as the receipt and the account say them. */
  buyerView: buyerOrderViewSchema,
});

async function enforceOrderLookupRateLimit(env: Env, reference: string): Promise<void> {
  // Per order as well as per address (the route class, runtime/route-limits.ts):
  // guessing an order's contact from many addresses stays slow. Keyed by the
  // order the text resolves to, never by how it is spelled.
  if (!(await isWithinRateLimit(env, "RL_STRICT", "order-lookup-order", orderReferenceKey(reference)))) {
    throw new RateLimitError("Too many order lookups.", 60);
  }
}

const orderLookupStatusRoute = createRoute({
  agent: {
    exposure: "excluded",
    principals: ["internal"],
    risk: "security",
    reason: "Service-authenticated storefront proxy for the Track-your-order status view; it needs the order number plus the last 4 phone digits or the email, behind per-IP and per-order limits.",
  },
  method: "post",
  path: "/lookup/status",
  tags: ["Orders"],
  summary: "Status view of an order by its number and the last 4 phone digits or email",
  request: {
    body: {
      required: true,
      content: {
        "application/json": {
          schema: z.object({ reference: orderLookupReferenceSchema, contact: orderLookupContactSchema }).strict(),
        },
      },
    },
  },
  responses: {
    200: {
      description: "Where the order is",
      content: { "application/json": { schema: successEnvelope(z.object({ order: orderLookupStatusSchema })) } },
    },
  },
});

// Storefront-server only: the storefront forwards the buyer's IP for the limit.
app.use("/lookup/status", authMiddleware);
app.openapi(orderLookupStatusRoute, async (c) => {
  const db = c.get("db");
  const { reference, contact } = c.req.valid("json");
  await enforceOrderLookupRateLimit(c.env, reference);

  const found = await findOrderByReferenceAndContact(db, {
    reference,
    contact,
    encryptionKey: getCredentialEncryptionKey(c.env as unknown as Record<string, unknown>),
  });
  const order = await db
    .select({
      id: orders.id,
      orderNumber: orders.orderNumber,
      customerName: orders.customerName,
      fulfillmentStatus: orders.fulfillmentStatus,
      paymentMethod: orders.paymentMethod,
      requiresShipping: orders.requiresShipping,
      shippingMethodKind: orders.shippingMethodKind,
      shippingMethodName: orders.shippingMethodName,
      expectedDelivery: orders.expectedDelivery,
      currencyCode: orders.currencyCode,
      subtotalAmountMinor: orders.subtotalAmountMinor,
      taxAmountMinor: orders.taxAmountMinor,
      pricesIncludeTax: orders.pricesIncludeTax,
      paymentTermsDays: orders.paymentTermsDays,
      pickupReadyAt: orders.pickupReadyAt,
      ...orderMoneySelection(orders),
      returnedMinor: returnedNotChargedMinorSql(),
      ...buyerOrderViewSelection(),
      holdExpired: checkoutHoldExpiredSql(),
      createdAt: sql<number>`CAST(${orders.createdAt} AS INTEGER)`,
    })
    .from(orders)
    .where(eq(orders.id, found.id))
    .get();
  if (!order) throw new NotFoundError(ORDER_LOOKUP_NOT_FOUND_MESSAGE);

  const [items, { tracking }, identity] = await Promise.all([
    db
      .select({
        id: orderItems.id,
        variantId: orderItems.variantId,
        properties: currentLineEntries,
        unitPriceMinor: orderItems.unitPriceMinor,
        ...buyerLineNames(),
        quantity: orderItems.quantity,
        productImageObjectKey: publishedMediaObjectKey(),
        productImageStatus: media.status,
      })
      .from(orderItems)
      .leftJoin(media, eq(media.id, orderItems.productImageMediaId))
      .where(eq(orderItems.orderId, order.id))
      .orderBy(...orderLineOrder()),
    getBuyerOrderTracking(db, order),
    readCustomerIdentity(db),
  ]);
  const money = orderMoneyAmounts(order);
  const places = order.currencyDecimalPlaces;
  return ok(c, {
    order: {
      orderNumber: order.orderNumber ?? null,
      firstName: firstNameOf(order.customerName),
      status: order.status,
      paymentStatus: order.paymentStatus,
      paymentMethod: order.paymentMethod ?? null,
      createdAt: unixToDate(order.createdAt)?.toISOString() || null,
      requiresShipping: order.requiresShipping,
      shippingMethodKind: presentShippingMethodKind(order.shippingMethodKind),
      shippingMethodName: order.shippingMethodName,
      expectedDelivery: readDeliveryPromise(order.expectedDelivery),
      currencyCode: order.currencyCode,
      currencyDecimalPlaces: places,
      subtotal: fromMinor(order.subtotalAmountMinor ?? 0, places),
      shipping: money.shippingCharge,
      discount: money.discountAmount,
      tax: fromMinor(order.taxAmountMinor, places),
      total: money.totalAmount,
      paid: money.paidAmount,
      balanceDue: money.balanceDue,
      returnedNotCharged: fromMinor(order.returnedMinor, places),
      refunded: fromMinor(refundedOfTotalMinor(order), places),
      charges: (await readOrderCharges(db, order)).map((charge) => ({ title: charge.title, amount: fromMinor(charge.amountMinor, places) })),
      // A kit's item split into two lines is one row (`foldBuyerOrderLines`).
      items: foldBuyerOrderLines(items).map((item) => ({
        productName: item.productName,
        variantLabel: item.variantLabel,
        quantity: item.quantity,
        productImage:
          item.productImageObjectKey && (item.productImageStatus === "ready" || item.productImageStatus === "trashed")
            ? storedObjectKeyUrl(item.productImageObjectKey, { source: "order line image" })
            : null,
      })),
      // Request and refund notes can carry the buyer's words (labels only),
      // and entry ids carry the internal order id.
      tracking: {
        ...tracking,
        timeline: tracking.timeline.map((entry, index) => ({ ...entry, id: `t${index}`, details: null })),
      },
      codeOptions: listOrderCodeOptions(identity, found),
      // The weakest proof: the order's words without its disputes.
      buyerView: buyerOrderView(buyerOrderFacts(order), "lookup"),
    },
  });
});

const sendOrderLookupOtpRoute = createRoute({
  agent: {
    exposure: "excluded",
    risk: "security",
    openWorld: true,
    reason: "Public Track-your-order verification sends a code to the contact saved on an order; buyers complete it in the storefront page, not through agents.",
  },
  method: "post",
  path: "/lookup/send-otp",
  tags: ["Orders"],
  summary: "Send a code to the contact saved on an order, through a channel the store chose",
  request: {
    body: {
      required: true,
      content: {
        "application/json": {
          schema: z.object({
            reference: orderLookupReferenceSchema,
            contact: orderLookupContactSchema,
            channel: z.enum(CUSTOMER_AUTH_OTP_CHANNELS).optional(),
          }).strict(),
        },
      },
    },
  },
  responses: {
    200: {
      description: "Code sent; says where",
      content: {
        "application/json": {
          schema: successEnvelope(z.object({
            message: z.string(),
            sent: codeSentSchema,
            destination: z.string().nullable().openapi({ description: "Null once the order had too many wrong contacts today: the answer then says the same whether the contact was right or not." }),
            channel: z.enum(CUSTOMER_AUTH_OTP_CHANNELS).nullable(),
            resendAfterSeconds: z.number().int(),
          })),
        },
      },
    },
  },
  errors: [409, 503],
});

app.openapi(sendOrderLookupOtpRoute, async (c) => {
  const db = c.get("db");
  const body = c.req.valid("json");
  const env = c.env as unknown as Record<string, unknown>;

  const result = await sendOrderLookupOtp(db, {
    reference: body.reference,
    contact: body.contact,
    channel: body.channel,
    ip: getTrustedClientIp(c),
    emailEnv: env,
    encryptionKey: getCredentialEncryptionKey(env),
    credentialEncryptionKey: getCredentialEncryptionKey(env),
    appProviders: requestAppProviders(c),
  });
  const { otpDelivery, afterAnswer } = result;
  const answer = await sendAuthOtp(c, db, otpDelivery);
  if (afterAnswer) {
    await afterResponse(c, "Order code", async () => {
      const delivery = await afterAnswer();
      if (delivery) await sendAuthOtpLater(c, db, delivery);
    });
  }
  return ok(c, {
    message: afterAnswer ? result.message : codeMessage(answer, result.message),
    ...answer,
    destination: result.destination,
    channel: result.channel,
    resendAfterSeconds: result.resendAfterSeconds,
  });
});

const verifyOrderLookupOtpRoute = createRoute({
  agent: {
    exposure: "excluded",
    principals: ["internal"],
    risk: "security",
    sensitive: true,
    reason: "Service-authenticated storefront proxy accepts a raw OTP and returns a private receipt bearer for Track your order.",
  },
  method: "post",
  path: "/lookup/verify-otp",
  tags: ["Orders"],
  summary: "Verify an order lookup code and issue a private receipt proof",
  request: {
    body: {
      required: true,
      content: {
        "application/json": {
          schema: z.object({ reference: orderLookupReferenceSchema, code: z.string().trim().min(4).max(12) }).strict(),
        },
      },
    },
  },
  responses: {
    200: {
      description: "Verified",
      content: {
        "application/json": {
          schema: successEnvelope(z.object({
            orderId: z.string(),
            receiptToken: z.string(),
            expiresAt: z.number(),
          })),
        },
      },
    },
  },
});

app.use("/lookup/verify-otp", authMiddleware);
app.openapi(verifyOrderLookupOtpRoute, async (c) => {
  const body = c.req.valid("json");
  const result = await verifyOrderLookupOtp(c.get("db"), {
    reference: body.reference,
    code: body.code,
    encryptionKey: getCredentialEncryptionKey(c.env as unknown as Record<string, unknown>),
  });
  return ok(c, result);
});

const getOrderReceiptRoute = createRoute({
  agent: {
    exposure: "excluded",
    sensitive: true,
    reason: "Private receipt projection requires raw receipt-bearer authority; use storefront.receipt.get through the context-to-receipt grant.",
  },
  method: "get",
  path: "/receipt/{id}",
  tags: ["Orders"],
  summary: "Get minimal order receipt by ID and receipt token",
  request: {
    params: z.object({
      id: z.string(),
    }),
    headers: z.object({
      "x-storefront-language": z.string().min(1).max(35).optional(),
      "x-storefront-locale": z.string().min(1).max(35).optional(),
      [RECEIPT_TOKEN_HEADER]: z.string().optional(),
    }),
    query: z.object({
      paymentRecovery: z.enum(["include", "omit"]).optional().openapi({
        description: "`omit` skips deciding the payment the buyer may make (its gateway and settings reads): the status poll needs only the order's kind.",
      }),
      buyerUi: z.enum(["run"]).optional().openapi({
        description: "`run`: the apps draw their blocks for the receipt's slots (`buyerUi`), one run per slot. Only the page's own read asks; absent (a status poll, any other read), no app runs and `buyerUi` is empty.",
      }),
    }),
  },
  responses: {
    200: {
      description: "Minimal order receipt",
      content: {
        "application/json": {
          schema: successEnvelope(z.object({ order: orderReceiptSchema })),
        },
      },
    },
  },
  onlyErrors: [404],
});

app.openapi(getOrderReceiptRoute, async (c) => {
  const db = c.get("db");
  const id = c.req.valid("param").id;
  const token = getReceiptTokenFromHeader(c);


  await validateReceiptToken(db, id, token);
  // Proven above: the payment session route accepts the same proof.
  const receiptToken = token as string;

  const order = await db
    .select({
      id: orders.id,
      orderNumber: orders.orderNumber,
      customerId: orders.customerId,
      customerName: orders.customerName,
      customerPhone: orders.customerPhone,
      customerEmail: orders.customerEmail,
      accountOwnerCustomerId: orders.accountOwnerCustomerId,
      ...orderShippingAddressSelection(orders),
      ...orderMoneySelection(orders),
      currencyCode: orders.currencyCode,
      subtotalAmountMinor: orders.subtotalAmountMinor,
      shippingMethodId: orders.shippingMethodId,
      shippingMethodName: orders.shippingMethodName,
      expectedDelivery: orders.expectedDelivery,
      shippingMethodDescription: orders.shippingMethodDescription,
      shippingMethodBaseAmountMinor: orders.shippingMethodBaseAmountMinor,
      shippingFeeWaived: orders.shippingFeeWaived,
      shippingMethodKind: orders.shippingMethodKind,
      pickupAddress: orders.pickupAddress,
      pickupHours: orders.pickupHours,
      pickupReadyAt: orders.pickupReadyAt,
      requiresShipping: orders.requiresShipping,
      notes: orders.notes,
      attributes: orders.attributes,
      taxAmountMinor: orders.taxAmountMinor,
      taxLabel: orders.taxLabel,
      pricesIncludeTax: orders.pricesIncludeTax,
      status: orders.status,
      paymentMethod: orders.paymentMethod,
      paymentTermsDays: orders.paymentTermsDays,
      paymentDueAt: orders.paymentDueAt,
      fulfillmentStatus: orders.fulfillmentStatus,
      // What the payment session route reads, so the receipt offers a retry exactly when it would accept one.
      shopCurrency: orders.shopCurrency,
      fxLockedUntil: orders.fxLockedUntil,
      version: orders.version,
      deletedAt: orders.deletedAt,
      shipmentClaimId: orders.shipmentClaimId,
      shipmentClaimExpiresAt: orders.shipmentClaimExpiresAt,
      holdExpired: checkoutHoldExpiredSql(),
      paymentHeld: paymentHeldSql(id),
      pricedForMethod: pricedForMethodSql(id),
      lineTypes: orderLineTypesSql(),
      returnedMinor: returnedNotChargedMinorSql(),
      ...buyerOrderViewSelection(),
      createdAt: sql<number>`CAST(${orders.createdAt} AS INTEGER)`,
      updatedAt: sql<number>`CAST(${orders.updatedAt} AS INTEGER)`
    })
    .from(orders)
    .where(and(eq(orders.id, id), isNull(orders.deletedAt)))
    .get();

  if (!order) return refuseClosedOrder(db, id, "Order receipt not found");

  const [items, supportState, discountLines, { tracking, refundInFlight }] = await Promise.all([
    db
      .select({
        id: orderItems.id,
        productId: orderItems.productId,
        variantId: orderItems.variantId,
        quantity: orderItems.quantity,
        ...buyerLineNames(),
        productImageObjectKey: publishedMediaObjectKey(),
        productImageStatus: media.status,
        unitPriceMinor: orderItems.unitPriceMinor,
        lineSubtotalMinor: orderItems.lineSubtotalMinor,
        discountAmountMinor: orderItems.discountAmountMinor,
        taxableAmountMinor: orderItems.taxableAmountMinor,
        taxAmountMinor: orderItems.taxAmountMinor,
        fulfillmentType: orderItems.fulfillmentType,
        fulfilledQuantity: orderItems.fulfilledQuantity,
        fulfillableQuantity: unitsLeftSql(),
        properties: currentLineEntries,
        propertiesPriceMinor: orderItems.propertiesPriceMinor,
        baseUnitPriceMinor: orderItems.baseUnitPriceMinor,
      })
      .from(orderItems)
      .leftJoin(media, eq(media.id, orderItems.productImageMediaId))
      .where(eq(orderItems.orderId, id))
      .orderBy(...orderLineOrder()),
    getReceiptOrderSupportRequestStateForOrder(db, order),
    listOrderDiscountLines(db, id),
    getBuyerOrderTracking(db, order),
  ]);
  // Ledger and thread reads come after the first wave: at most six D1
  // connections per invocation.
  const [fulfillments, conversationId, registrations, paymentRecovery] = await Promise.all([
    listBuyerOrderFulfilments(db, id),
    findOrderConversationId(db, id),
    listActiveCheckoutRegistrations(db),
    c.req.valid("query").paymentRecovery === "omit"
      ? null
      : resolvePaymentSessionRecovery(c, {
        orderId: id,
        proof: { kind: "receipt", receiptToken },
        order: getCustomerPaymentSessionOrderForDetail(order),
      }),
  ]);
  const lineExtras = await composeOrderLineExtras(db, {
    orderId: id,
    orderItemIds: items.map((item) => item.id),
    audience: "buyer",
    currencyDecimalPlaces: order.currencyDecimalPlaces,
  });
  const charges = await readOrderCharges(db, order);
  const giftCardTenders = order.paidAmountMinor > 0
    ? await presentOrderGiftCardTenders(db, id, order.currencyDecimalPlaces)
    : [];

  // A kit's item split into two lines is one row (`foldBuyerOrderLines`), with its frozen facts.
  const rows = foldBuyerOrderLines(items, {
    sum: ["lineSubtotalMinor", "discountAmountMinor", "taxableAmountMinor", "taxAmountMinor", "fulfilledQuantity", "fulfillableQuantity"],
    perUnit: ["baseUnitPriceMinor"],
  }).map((row) => ({
    row,
    facts: presentOrderLineFulfilment({
      fulfillmentType: row.fulfillmentType,
      fulfilledQuantity: row.fulfilledQuantity,
      properties: row.properties,
      propertiesPriceMinor: row.propertiesPriceMinor,
      baseUnitPriceMinor: row.baseUnitPriceMinor,
    }, order.currencyDecimalPlaces),
  }));
  const money = orderMoneyAmounts(order);
  const apps = createCheckoutAppFunctions({
    env: c.env,
    // The buyer's language: every app word and function run speaks it.
    language: requestBuyerLanguage(null, c.req.header("x-storefront-language")),
    ctx: getOptionalExecutionContext(c) as ExecutionContext | undefined,
    db,
    registrations,
    buyerRequest: c.req.raw,
  });
  // The apps draw only when the page's own read asks (`buyerUi=run`): a status poll never runs one.
  const drawsApps = c.req.valid("query").buyerUi === "run";
  const buyerUi = apps.points.has(PLUGIN_EXTENSION_RUN) && drawsApps
    ? await apps.buyerUi?.({
      targets: ["order.confirmation", "account.order", "order.line.after"],
      language: c.req.header("x-storefront-language"),
      locale: c.req.header("x-storefront-locale"),
      currency: order.currencyCode ?? (await readStoreCurrency(db)).code,
      attributes: readCheckoutAttributes(order.attributes),
      order: {
        orderId: order.id,
        status: order.status,
        paymentStatus: order.paymentStatus,
        lines: items.flatMap((item) => item.variantId
          ? [{ productId: item.productId, variantId: item.variantId, quantity: item.quantity }]
          : []),
      },
      // Each row's facts: the per-line slot draws under each row.
      orderLines: buyerUiOrderLines(rows.map(({ row, facts }) => ({ ...row, properties: facts.properties }))),
      // Receipt proof authorizes this order, not the customer's account data.
      customer: null,
    }) ?? []
    : [];
  // The apps' answers the buyer gave, with their words (one read, only when there are answers).
  const appAnswers = readCheckoutAttributes(order.attributes);
  const attributeApps = await readCheckoutAttributeApps(db, appAnswers);
  return ok(c, {
    order: {
      buyerUi,
      appAnswers,
      attributeApps,
      id: order.id,
      orderNumber: order.orderNumber ?? null,
      customerName: order.customerName,
      customerPhone: order.customerPhone,
      customerEmail: order.customerEmail,
      accountLinked: order.accountOwnerCustomerId !== null,
      ...buyerOrderShippingAddress(order),
      requiresShipping: order.requiresShipping,
      shippingMethodKind: presentShippingMethodKind(order.shippingMethodKind),
      pickup: presentOrderPickup(order),
      fulfillments,
      conversationId,
      totalAmount: money.totalAmount,
      shippingCharge: money.shippingCharge,
      discountAmount: money.discountAmount,
      currencyCode: order.currencyCode,
      currencyDecimalPlaces: order.currencyDecimalPlaces,
      subtotalAmountMinor: order.subtotalAmountMinor,
      shippingAmountMinor: order.shippingAmountMinor,
      shippingMethodId: order.shippingMethodId,
      shippingMethodName: order.shippingMethodName,
      expectedDelivery: readDeliveryPromise(order.expectedDelivery),
      shippingMethodDescription: order.shippingMethodDescription,
      shippingMethodBaseAmountMinor: order.shippingMethodBaseAmountMinor,
      shippingFeeWaived: order.shippingFeeWaived,
      discountAmountMinor: order.discountAmountMinor,
      discounts: presentOrderDiscountLines(discountLines, order.currencyDecimalPlaces),
      charges,
      notes: order.notes?.trim() || null,
      tracking,
      taxAmountMinor: order.taxAmountMinor,
      totalAmountMinor: order.totalAmountMinor,
      taxLabel: order.taxLabel,
      pricesIncludeTax: order.pricesIncludeTax,
      status: order.status,
      paymentMethod: order.paymentMethod,
      paymentStatus: order.paymentStatus,
      paidAmount: money.paidAmount,
      balanceDue: money.balanceDue,
      returnedNotCharged: fromMinor(order.returnedMinor, order.currencyDecimalPlaces),
      refundedAmount: fromMinor(refundedOfTotalMinor(order), order.currencyDecimalPlaces),
      paymentTerms: presentBuyerPaymentTerms(order),
      giftCardTenders,
      // The summary's add-on rows from the real lines, before any fold (a split kit item's add-on once).
      addOns: buyerOrderAddOnTotals(items, order.subtotalAmountMinor ?? 0, requestBuyerLanguage(null, c.req.header("x-storefront-language"))),
      createdAt: unixToDate(order.createdAt)?.toISOString() || null,
      updatedAt: unixToDate(order.updatedAt)?.toISOString() || null,
      items: rows.map(({ row: {
        productImageObjectKey,
        productImageStatus,
        fulfillmentType: _fulfillmentType,
        fulfilledQuantity: _fulfilledQuantity,
        properties: _properties,
        propertiesPriceMinor: _propertiesPriceMinor,
        baseUnitPriceMinor: _baseUnitPriceMinor,
        unitsTotalMinor,
        bundle,
        addOns,
        ...item
      }, facts }) => withOrderLineExtras({
        ...item,
        ...facts,
        bundle,
        addOns: presentBuyerLineAddOns(addOns, order.currencyDecimalPlaces),
        price: buyerLineUnitPrice({ ...item, unitsTotalMinor }, order.currencyDecimalPlaces),
        productImage:
          productImageObjectKey &&
          (productImageStatus === "ready" || productImageStatus === "trashed")
            ? storedObjectKeyUrl(productImageObjectKey, { source: "order line image" })
            : null,
      }, lineExtras)),
      supportRequests: supportState.supportRequests,
      supportRequestActions: supportState.supportRequestActions,
      supportRequestIntro: supportState.supportRequestIntro,
      buyerView: presentBuyerOrderDetailView(order, "receipt", paymentRecovery, refundInFlight),
      paymentRecovery,
    },
  });
});

const createOwnerReceiptProofRoute = createRoute({
  agent: {
    exposure: "excluded",
    principals: ["internal"],
    risk: "security",
    sensitive: true,
    reason: "Service-authenticated storefront proxy trades a signed-in buyer's session for a private receipt bearer on their own order.",
  },
  method: "post",
  path: "/receipt/{id}/owner-proof",
  tags: ["Orders"],
  summary: "Issue a private receipt proof to the signed-in account that owns the order",
  request: {
    params: z.object({ id: z.string().trim().min(1).max(128) }),
    headers: z.object({ [CUSTOMER_SESSION_HEADER]: z.string().optional() }),
  },
  responses: {
    200: {
      description: "Receipt proof for the account owner",
      content: {
        "application/json": {
          schema: successEnvelope(z.object({
            orderId: z.string(),
            receiptToken: z.string(),
            expiresAt: z.number(),
          })),
        },
      },
    },
  },
});

// Storefront-server only (service JWT): the storefront keeps the proof in its
// httpOnly receipt cookie. Ownership is the account order page's rule.
app.use("/receipt/:id/owner-proof", authMiddleware);
app.openapi(createOwnerReceiptProofRoute, async (c) => {
  const db = c.get("db");
  const sessionToken = getCustomerSessionTokenFromRequest(c);
  const session = sessionToken
    ? await getCustomerBySession(db, sessionToken, getCustomerSessionHashKey(c.env as unknown as Record<string, unknown>))
    : null;
  if (!session?.customerId) throw new UnauthorizedError("Sign in to open this receipt.");

  return ok(c, await issueAccountOwnerReceipt(db, {
    customerId: session.customerId,
    orderId: c.req.valid("param").id,
  }));
});

export { app as receiptRoutes };
