// The payment page (`/pay`): what an order is for, what it owes and which
// online methods take it now. Opened by the link staff sent, or by the
// buyer's own receipt; both are checked by the payment session route's own
// rules (`resolvePaymentSessionRecovery`).
//
// Whoever holds a link may be paying for someone else, so the view carries
// only what they need: first name, items, amounts, and the address and phone
// masked. Storefront server only; the token travels in the body, never in a
// URL, and is never logged.
import { OpenAPIHono, z } from "@hono/zod-openapi";
import { createRoute } from "../../openapi/route";
import { eq } from "drizzle-orm";
import { media, orderItems, currentLineEntries, orders } from "@scalius/database/schema";
import { maskPhone } from "@scalius/core/modules/notifications";
import { refundedOfTotalMinor } from "@scalius/shared/order-summary-rows";
import { buyerLineNames, foldBuyerOrderLines, orderLineOrder, orderPaymentPlanStatusSql, readOrderCharges, refundedMinorSql, returnedNotChargedMinorSql } from "@scalius/core/modules/order-kernel";
import { isPayLinkToken, orderLineTypesSql, parseOrderLineTypes, readPayLink, startCheckoutOver } from "@scalius/core/modules/orders";
import { orderMoneyAmounts, orderMoneySelection } from "@scalius/core/modules/orders/browser";
import { publishedMediaObjectKey } from "@scalius/core/modules/media-references";
import { storedObjectKeyUrl } from "@scalius/core/integrations/storage";
import { allowsCashOnDelivery } from "@scalius/shared/fulfilment";
import { fromMinor } from "@scalius/shared/money";
import { cashDuePlace } from "@scalius/shared/order-payment-methods";
import { authMiddleware } from "../../middleware/auth";
import { successEnvelope } from "../../schemas/responses";
import { ok } from "../../utils/api-response";
import { refuseClosedOrder, validateReceiptToken } from "../../utils/order-receipt-token";
import { NotFoundError } from "../../utils/api-error";
import { resolvePaymentSessionRecovery, type PaymentSessionProof } from "../payment/payment-session-create";
import { buyerPaymentRecoverySchema, cashDueSchema } from "../shared/buyer-order-view";
import { firstNameOf } from "./shared";

const app = new OpenAPIHono<{ Bindings: Env }>();

const payOrderSchema = z.object({
  id: z.string(),
  orderNumber: z.number().int().nullable(),
  firstName: z.string().nullable().openapi({ description: "First name only." }),
  status: z.string(),
  paymentStatus: z.string(),
  paymentMethod: z.string().openapi({ description: "The order's own method (`cod`, `net_terms` or a gateway); it stays so until an online payment lands." }),
  address: z.string().nullable().openapi({ description: "The delivery area without the street line; null when nothing ships." }),
  shippingCountryCode: z.string().nullable().openapi({ description: "The country it is sent to; null when nothing ships." }),
  linesTakeCash: z.boolean().openapi({ description: "Whether cash at the hand-over may pay for every line (never for a key, a download or a gift card)." }),
  phone: z.string().nullable().openapi({ description: "The last four digits of the phone, masked." }),
  currencyCode: z.string(),
  subtotal: z.number(),
  shipping: z.number(),
  discount: z.number(),
  charges: z.array(z.object({ title: z.string(), amount: z.number() })).openapi({ description: "Charges installed apps added to the order, each under its own title." }),
  tax: z.number(),
  total: z.number(),
  paid: z.number(),
  balanceDue: z.number(),
  cashDue: cashDueSchema,
  returnedNotCharged: z.number().openapi({ description: "What the items that came back before they were paid for were worth: no part of what the buyer pays." }),
  refunded: z.number().openapi({ description: "Of the total, what refunds gave back: `paid`, `balanceDue`, `returnedNotCharged` and this make the total." }),
  items: z.array(z.object({
    productName: z.string().nullable(),
    variantLabel: z.string().nullable(),
    quantity: z.number().int(),
    productImage: z.string().nullable(),
  })),
}).openapi("PaymentLinkOrder");

app.use("/payment-view", authMiddleware);
app.openapi(createRoute({
  agent: {
    exposure: "excluded",
    principals: ["internal"],
    risk: "security",
    reason: "Service-authenticated storefront proxy for the payment page; it takes a raw payment-link or receipt token.",
  },
  method: "post",
  path: "/payment-view",
  tags: ["Orders"],
  summary: "What an order owes and the online methods that take it, for the payment page",
  request: {
    body: {
      required: true,
      content: {
        "application/json": {
          schema: z.object({
            token: z.string().min(1).max(2048).openapi({ description: "A payment link's token, or the order's receipt token." }),
            orderId: z.string().min(1).max(80).optional().openapi({ description: "The order to read. Without it a link's token answers only which order it opens; a receipt token needs it." }),
          }).strict(),
        },
      },
    },
  },
  responses: {
    200: {
      description: "The link's state, and the order when it is open",
      content: {
        "application/json": {
          schema: successEnvelope(z.object({
            link: z.enum(["active", "expired", "off"]),
            orderId: z.string().nullable(),
            order: z.union([payOrderSchema, z.null()]),
            payment: buyerPaymentRecoverySchema.nullable(),
          })),
        },
      },
    },
  },
  errors: [503],
}), async (c) => {
  const db = c.get("db");
  c.header("Cache-Control", "private, no-cache, no-store, must-revalidate");
  const { token, orderId: receiptOrderId } = c.req.valid("json");
  let orderId: string;
  let proof: PaymentSessionProof;
  if (isPayLinkToken(token)) {
    const link = await readPayLink(db, token);
    if (!link || (receiptOrderId && receiptOrderId !== link.orderId)) throw new NotFoundError("Payment link not found");
    if (link.state !== "active") return ok(c, { link: link.state, orderId: null, order: null, payment: null });
    // The link's own address only passes the buyer on to the page, which reads the order.
    if (!receiptOrderId) return ok(c, { link: "active" as const, orderId: link.orderId, order: null, payment: null });
    orderId = link.orderId;
    proof = { kind: "pay_link", token };
  } else {
    if (!receiptOrderId) throw new NotFoundError("Payment link not found");
    await validateReceiptToken(db, receiptOrderId, token);
    orderId = receiptOrderId;
    proof = { kind: "receipt", receiptToken: token };
  }

  const [order, items] = await Promise.all([
    db.select({
      id: orders.id,
      orderNumber: orders.orderNumber,
      customerName: orders.customerName,
      customerPhone: orders.customerPhone,
      requiresShipping: orders.requiresShipping,
      shippingCountryCode: orders.shippingCountryCode,
      shippingLocality: orders.shippingLocality,
      cityName: orders.cityName,
      zoneName: orders.zoneName,
      paymentMethod: orders.paymentMethod,
      paymentTermsDays: orders.paymentTermsDays,
      paymentPlanStatus: orderPaymentPlanStatusSql(orderId),
      shippingMethodKind: orders.shippingMethodKind,
      currencyCode: orders.currencyCode,
      subtotalAmountMinor: orders.subtotalAmountMinor,
      taxAmountMinor: orders.taxAmountMinor,
      pricesIncludeTax: orders.pricesIncludeTax,
      deletedAt: orders.deletedAt,
      lineTypes: orderLineTypesSql(),
      returnedMinor: returnedNotChargedMinorSql(),
      refundedMinor: refundedMinorSql(),
      ...orderMoneySelection(orders),
    }).from(orders).where(eq(orders.id, orderId)).get(),
    db.select({
      id: orderItems.id,
      variantId: orderItems.variantId,
      properties: currentLineEntries,
      unitPriceMinor: orderItems.unitPriceMinor,
      ...buyerLineNames(),
      quantity: orderItems.quantity,
      imageKey: publishedMediaObjectKey(),
      imageStatus: media.status,
    }).from(orderItems).leftJoin(media, eq(media.id, orderItems.productImageMediaId)).where(eq(orderItems.orderId, orderId)).orderBy(...orderLineOrder()),
  ]);
  if (!order || order.deletedAt) return refuseClosedOrder(db, orderId, "Payment link not found");
  const payment = await resolvePaymentSessionRecovery(c, { orderId, proof });
  const money = orderMoneyAmounts(order);
  const places = order.currencyDecimalPlaces;
  return ok(c, {
    link: "active" as const,
    orderId,
    order: {
      id: order.id,
      orderNumber: order.orderNumber ?? null,
      firstName: firstNameOf(order.customerName),
      status: order.status,
      paymentStatus: order.paymentStatus,
      paymentMethod: order.paymentMethod,
      address: order.requiresShipping
        ? [order.zoneName, order.shippingLocality ?? order.cityName].filter(Boolean).join(", ") || null
        : null,
      shippingCountryCode: order.requiresShipping ? order.shippingCountryCode : null,
      linesTakeCash: allowsCashOnDelivery(parseOrderLineTypes(order.lineTypes)),
      phone: order.customerPhone ? maskPhone(order.customerPhone) : null,
      currencyCode: order.currencyCode,
      subtotal: fromMinor(order.subtotalAmountMinor ?? 0, places),
      shipping: money.shippingCharge,
      discount: money.discountAmount ?? 0,
      charges: (await readOrderCharges(db, order)).map((charge) => ({ title: charge.title, amount: fromMinor(charge.amountMinor, places) })),
      tax: fromMinor(order.taxAmountMinor, places),
      total: money.totalAmount,
      paid: money.paidAmount,
      balanceDue: money.balanceDue,
      cashDue: cashDuePlace({ ...order, due: money.balanceDue }),
      returnedNotCharged: fromMinor(order.returnedMinor, places),
      refunded: fromMinor(refundedOfTotalMinor(order), places),
      // A kit's item split into two lines is one row.
      items: foldBuyerOrderLines(items).map((item) => ({
        productName: item.productName,
        variantLabel: item.variantLabel,
        quantity: item.quantity,
        productImage: item.imageKey && (item.imageStatus === "ready" || item.imageStatus === "trashed")
          ? storedObjectKeyUrl(item.imageKey, { source: "order line image" })
          : null,
      })),
    },
    payment,
  });
});

app.use("/start-over", authMiddleware);
app.openapi(createRoute({
  agent: {
    exposure: "excluded",
    principals: ["internal"],
    risk: "security",
    reason: "Service-authenticated storefront proxy: it takes the raw receipt token of the browser that placed the order.",
  },
  method: "post",
  path: "/start-over",
  tags: ["Orders"],
  summary: "End an unpaid online checkout so its buyer can pay another way or change the cart",
  request: {
    body: {
      required: true,
      content: {
        "application/json": {
          schema: z.object({
            orderId: z.string().min(1).max(80),
            receiptToken: z.string().min(1).max(2048).openapi({ description: "The order's receipt token; a payment link's token does not do." }),
          }).strict(),
        },
      },
    },
  },
  responses: {
    200: {
      description: "Whether the checkout ended",
      content: {
        "application/json": {
          schema: successEnvelope(z.object({
            ended: z.boolean().openapi({ description: "False: it is no longer unpaid, or its payment is being started or completed; the payment page says which." }),
          })),
        },
      },
    },
  },
}), async (c) => {
  const db = c.get("db");
  c.header("Cache-Control", "private, no-cache, no-store, must-revalidate");
  const { orderId, receiptToken } = c.req.valid("json");
  await validateReceiptToken(db, orderId, receiptToken);
  return ok(c, { ended: await startCheckoutOver(db, orderId) });
});

export { app as payLinkRoutes };
