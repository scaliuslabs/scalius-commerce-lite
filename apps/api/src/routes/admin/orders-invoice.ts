import { z } from "@hono/zod-openapi";
import { createRoute } from "../../openapi/route";
import { ADD_ON_DETAILS_MAX, ADD_ON_ROWS_MAX, ADD_ON_TITLE_MAX } from "@scalius/shared/add-on-totals";
import { LINE_ADD_ONS_MAX } from "@scalius/shared/line-identity";
import { adminRouter } from "./admin-router";
import {
  recordOrderEvent,
  getInvoiceDocument,
  issueInvoice,
  MAX_PRINTABLE_INVOICE_BYTES,
  renderPrintableInvoice,
} from "@scalius/core/modules/orders";
import { readOrderMessageScope } from "@scalius/core/modules/notifications";
import { isAppPaymentMethod } from "@scalius/core/modules/payments";
import { CASH_DUE_PLACES } from "@scalius/shared/order-payment-methods";
import { requestPaymentProviders } from "../../plugins/providers/payment";
import { checkoutAttributeAppsSchema } from "../../schemas/checkout-attribute-apps";
import { NotFoundError } from "../../utils/api-error";
import { buyerText } from "@scalius/shared/buyer-text";
import { appOwnedField, protectedField as pii } from "../../schemas/protected";
import { ok } from "../../utils/api-response";
import {
  jsonBody,
  jsonResponse,
  successEnvelope,
} from "../../schemas/responses";
import { principalIdempotencyKey } from "./idempotency-key";
import { storeTimeZoneOf } from "../../utils/store-time-zone";
import { requestActorId, requestStaffId } from "./request-actor";
import { PERMISSIONS } from "@scalius/core/auth/rbac/permissions";

const app = adminRouter();

const nullableMoneySchema = z.number().nullable();
const orderItemSchema = z.object({
  id: z.string(),
  productId: z.string(),
  variantId: z.string().nullable(),
  quantity: z.number().int().positive(),
  price: z.number(),
  productName: z.string().nullable(),
  variantLabel: z.string().nullable(),
  buyerText: z.string().optional().openapi({ description: "The names the buyer read, when not these (JSON: `name`, `label`): the buyer's copy prints them." }),
  unitPriceMinor: nullableMoneySchema,
  lineSubtotalMinor: nullableMoneySchema,
  discountAmountMinor: nullableMoneySchema,
  taxableAmountMinor: nullableMoneySchema,
  taxAmountMinor: nullableMoneySchema,
  returnedQuantity: z.number().int().nonnegative().optional(),
});

/** One invoice line as frozen in the invoice snapshot. */
const invoiceItemSchema = orderItemSchema.extend({
  /** Buyer inputs printed under the line; absent on older invoices. An app reads only its own. */
  properties: appOwnedField("items", z.array(z.object({
    /** The entry's key, type and stored value (`presentLineEntry` writes the platform's words from them); absent on older invoices. */
    key: z.string().optional(),
    type: z.string().optional(),
    value: z.string().optional(),
    label: z.string(),
    displayValue: z.string(),
    /** Surcharge per unit in minor units; 0 when free. */
    priceMinor: z.number().int(),
  }))).optional(),
  /** What the apps charged on the line (snapshot version 7): its one place; absent on older invoices. */
  addOns: z.array(z.object({
    appId: z.string().nullable(),
    title: z.string(),
    totalMinor: z.number().int(),
    amountMinor: z.number().int().nullable(),
    per: z.enum(["unit", "bundle"]),
  })).max(2 * LINE_ADD_ONS_MAX).optional(),
});

/** The apps' add-ons as summary rows, frozen on issue (snapshot version 8); absent: none, or an older invoice. */
const invoiceAddOnRowsSchema = z.array(z.object({
  appId: z.string().nullable(),
  title: z.string(),
  amountMinor: z.number().int(),
  details: z.array(z.string().max(ADD_ON_TITLE_MAX)).max(ADD_ON_DETAILS_MAX).optional(),
  folded: z.literal(true).optional().openapi({ description: "Rows folded under the neutral label: print \"Add-ons\" in the invoice's language." }),
})).max(ADD_ON_ROWS_MAX).openapi({ description: "The apps' add-ons as their own rows after Subtotal (`addOnDocumentRows` prints them, as the receipt and the emails do)." });

const invoiceOrderSchema = z.object({
  id: z.string(),
  orderNumber: z.number().int().nullable().optional(),
  version: z.number().int().positive(),
  customerName: pii("name", z.string()),
  customerPhone: pii("phone", z.string().nullable().openapi({ description: "E.164; null for an order placed without a phone (only digital or service lines, Customer accounts opt-in)." })),
  customerEmail: pii("email", z.string().nullable()),
  customerId: z.string().nullable(),
  shippingAddress: pii("address", z.string().nullable()),
  /** The rest of the address snapshot; absent on invoices issued before 0113 (Bangladesh addresses). */
  shippingAddressLine2: pii("address", z.string().nullable()).optional(),
  shippingCountryCode: z.string().nullable().optional(),
  shippingDependentLocality: pii("address", z.string().nullable()).optional(),
  shippingLocality: buyerText(z.string().nullable()).optional(),
  shippingAdminArea: buyerText(z.string().nullable()).optional(),
  shippingPostalCode: buyerText(z.string().nullable()).optional(),
  shippingCompany: pii("address", z.string().nullable()).optional(),
  shippingName: pii("name", z.string().nullable()).optional(),
  shippingPhone: pii("phone", z.string().nullable()).optional(),
  /** The billing snapshot; absent on invoices issued before 0119 (no billing address). */
  billingSameAsShipping: z.boolean().optional(),
  billingName: pii("name", z.string().nullable()).optional(),
  billingCompany: pii("address", z.string().nullable()).optional(),
  billingAddress: pii("address", z.string().nullable()).optional(),
  billingAddressLine2: pii("address", z.string().nullable()).optional(),
  billingCountryCode: z.string().nullable().optional(),
  billingDependentLocality: pii("address", z.string().nullable()).optional(),
  billingLocality: buyerText(z.string().nullable()).optional(),
  billingAdminArea: buyerText(z.string().nullable()).optional(),
  billingPostalCode: buyerText(z.string().nullable()).optional(),
  city: z.string().nullable(),
  zone: z.string().nullable(),
  area: z.string().nullable(),
  cityName: z.string().nullable(),
  zoneName: z.string().nullable(),
  areaName: z.string().nullable(),
  totalAmount: z.number(),
  shippingCharge: z.number(),
  discountAmount: z.number().nullable(),
  currencyCode: z.string().nullable(),
  currencyDecimalPlaces: z.number().int(),
  subtotalAmountMinor: nullableMoneySchema,
  shippingAmountMinor: nullableMoneySchema,
  shippingMethodId: z.string().nullable(),
  shippingMethodName: z.string().nullable(),
  shippingMethodDescription: z.string().nullable(),
  shippingMethodBaseAmountMinor: nullableMoneySchema,
  shippingFeeWaived: z.boolean().nullable(),
  discountAmountMinor: nullableMoneySchema,
  taxAmountMinor: z.number(),
  totalAmountMinor: nullableMoneySchema,
  taxLabel: z.string().nullable(),
  pricesIncludeTax: z.boolean(),
  status: z.string(),
  paymentStatus: z.string().nullable(),
  paymentMethod: z.string().nullable(),
  fulfillmentStatus: z.string().nullable(),
  paidAmount: z.number().nullable(),
  balanceDue: z.number().nullable(),
  refundedAmount: z.number().optional(),
  discounts: z.array(z.object({
    name: z.string(),
    code: z.string().nullable(),
    kind: z.string().optional(),
    /** Everything this discount saved (items and delivery). */
    amount: z.number(),
    /** The part off delivery, shown on the delivery line; absent on older invoices. */
    shippingAmount: z.number().optional(),
  })).optional(),
  paymentTerms: z.object({
    kind: z.literal("net"),
    days: z.number().int().positive(),
    dueAt: z.string().openapi({ description: "ISO 8601 due date: placement plus the net days." }),
  }).nullable().optional().openapi({ description: "Net terms of an invoice paid later; null when the order is paid now, absent on invoices issued before terms were printed." }),
  /** The apps' checkout answers the buyer gave and their words; absent before snapshot version 6. */
  appAnswers: z.record(z.string(), z.string()).optional(),
  attributeApps: checkoutAttributeAppsSchema.optional(),
  addOnRows: invoiceAddOnRowsSchema.optional(),
  charges: z.array(z.object({ title: z.string(), amountMinor: z.number().int() })).optional().openapi({ description: "The charges apps added to the order (a cash fee, a gift box), each printed under its own title" }),
  taxExemption: z.object({ exemptionId: z.string().nullable() }).nullable().optional()
    .openapi({ description: "The buyer was tax-exempt when the order was priced (no tax charged), with their certificate or registration number; null when not, absent on invoices issued before exemptions were printed." }),
  createdAt: z.union([z.string(), z.number()]),
  updatedAt: z.union([z.string(), z.number()]),
  items: z.array(invoiceItemSchema),
});

const businessInfoSchema = z.object({
  companyName: z.string(),
  legalName: z.string(),
  addressLine1: z.string(),
  addressLine2: z.string(),
  city: z.string(),
  stateRegion: z.string(),
  postalCode: z.string(),
  country: z.string(),
  phone: z.string(),
  email: z.string(),
  taxId: z.string(),
  invoicePrefix: z.string(),
  invoiceFooterText: z.string(),
  invoiceLogoUrl: z.string(),
});

const invoiceDataSchema = z.object({
  status: z.enum(["draft", "issued"]),
  order: invoiceOrderSchema,
  invoiceNumber: z.string().nullable(),
  invoiceNum: z.number().int().positive().nullable(),
  businessInfo: businessInfoSchema,
  issuedAt: z.number().int().nullable(),
  contentHash: z.string().length(64).nullable(),
  renderVersion: z.enum(["invoice-v1", "invoice-v2"]).openapi({ description: "How it prints, as on the day it was issued: `invoice-v1` writes numbers and dates in the language of its words, `invoice-v2` as `buyerReader` does." }),
  orderVersion: z.number().int().positive(),
  /** Refunds made after the invoice was issued; the issued invoice itself never changes. */
  refundedSinceIssue: z.number().optional(),
  returnedNotCharged: z.number().optional().openapi({ description: "What the items that came back before they were paid for were worth: no part of what the buyer pays" }),
  returnedToRefund: z.number().optional().openapi({ description: "What was paid for items that came back and is not given back yet" }),
  orderClosedAs: z.enum(["cancelled", "returned"]).optional().openapi({ description: "The order was cancelled or came back since; nothing unpaid on it is due" }),
  payment: z.object({
    status: z.string().nullable(),
    paidMinor: z.number().int().openapi({ description: "What the store holds, less what it gave back" }),
    dueMinor: z.number().int().openapi({ description: "What the buyer still owes" }),
    duePlace: z.enum(CASH_DUE_PLACES).nullable().openapi({ description: "Where that is paid in cash; null when it is not" }),
    collectMinor: z.number().int().openapi({ description: "The cash its rider takes, for the packing slip and the parcel label" }),
  }).optional().openapi({ description: "What is paid and due on the order now, in minor units of its currency, also on an invoice issued before" }),
  accent: z.string().nullable().optional().openapi({ description: "The theme's colour, for the line under the letterhead" }),
  deliveryNote: pii("address", z.string()).optional().openapi({ description: "The buyer's note on the order, for the packing slip" }),
  refundedUnits: z.array(z.object({ itemId: z.string(), quantity: z.number().int().positive() })).optional()
    .openapi({ description: "Units refunded that never came back, by line: the packing slip leaves them out" }),
  sentUnits: z.array(z.object({ itemId: z.string(), quantity: z.number().int().positive() })).optional()
    .openapi({ description: "Units already handed over while others are left, by line: the packing slip leaves them out" }),
  skus: z.array(z.object({ itemId: z.string(), sku: z.string() })).optional()
    .openapi({ description: "Each line's SKU, for the packing slip; a line without one is left out" }),
  parcels: z.array(z.object({
    providerType: z.string().openapi({ description: "`manual`: the store's own rider, named by `courierName`" }),
    providerName: z.string().nullable(),
    courierName: z.string().nullable(),
    number: z.string().nullable().openapi({ description: "The tracking number, else the courier's own number of the parcel" }),
  })).optional()
    .openapi({ description: "The parcels that carry what the packing slip lists, without those called off; absent while items are left to pack, for these have no parcel yet" }),
  buyerReader: z.object({ language: z.string(), region: z.string().nullable() }).openapi({
    description: "Whose numbers, money and dates the buyer's copy writes: the language and country of the page the order was placed on (`de`, `DE`), also where its words are English.",
  }),
  buyerLanguage: z.enum(["en", "bn"]).openapi({
    description: "The language the buyer's copy prints in: the order's presence's, else the store's (as the buyer's emails speak it). A staff copy prints in the staff member's.",
  }),
  paymentMethodName: z.string().nullable().openapi({
    description: "The name an installed app gives the order's payment method (`SSLCommerz`); null for the platform's own methods and for an app that is gone.",
  }),
});

const paramsSchema = z.object({
  id: z.string().openapi({ description: "Order ID" }),
});
const invoiceOperationKeySchema = z.string().trim().min(8).max(200);
const invoiceIdempotencyHeadersSchema = z.object({
  "idempotency-key": invoiceOperationKeySchema.optional().openapi({
    description: "Standard retry key. May replace body.operationKey; if both are sent they must match.",
  }),
});

const getInvoiceRoute = createRoute({
  operationId: "dashboard.orders.invoice_get",
  permission: PERMISSIONS.ORDERS_VIEW,
  when: "Use when reading an order's invoice or invoice draft.",
  method: "get",
  path: "/{id}/invoice",
  tags: ["Admin - Orders"],
  summary: "Read an invoice or unnumbered draft without changing state",
  request: { params: paramsSchema },
  responses: { 200: jsonResponse("Immutable issued invoice or live unnumbered draft", successEnvelope(invoiceDataSchema)) },
  errors: [409, 503],
});

const issueInvoiceRoute = createRoute({
  operationId: "dashboard.orders.invoice_issue",
  permission: PERMISSIONS.ORDERS_ISSUE_INVOICE,
  agent: { idempotency: "required", revision: "required", batch: "forbidden" },
  when: "Use when a buyer wants an official invoice or VAT receipt for an order: issues a numbered one.",
  method: "post",
  path: "/{id}/invoice",
  tags: ["Admin - Orders"],
  summary: "Issue an immutable invoice with atomic monotonic numbering",
  request: {
    params: paramsSchema,
    headers: invoiceIdempotencyHeadersSchema,
    body: jsonBody(z.object({
      operationKey: invoiceOperationKeySchema.optional(),
      expectedOrderVersion: z.number().int().min(1),
    })),
  },
  responses: { 200: jsonResponse("Issued invoice or exact idempotent replay", successEnvelope(invoiceDataSchema)) },
  errors: [409, 503],
});

const printInvoiceRoute = createRoute({
  operationId: "dashboard.orders.invoice_print",
  permission: PERMISSIONS.ORDERS_VIEW,
  agent: {
    batch: "forbidden",
    artifact: {
      mediaTypes: ["text/html"],
      disposition: "attachment",
      filenamePolicy: "content-disposition",
      maxArtifactBytes: MAX_PRINTABLE_INVOICE_BYTES,
      delivery: "authenticated-handle",
    },
  },
  when: "Use when printing or downloading an order's invoice or receipt (PDF, paper).",
  method: "get",
  path: "/{id}/invoice/print",
  tags: ["Admin - Orders"],
  summary: "Render a bounded self-contained printable invoice artifact",
  request: {
    params: paramsSchema,
    query: z.object({
      language: z.enum(["en", "bn"]).optional().openapi({
        description: "The language to print in: the staff member's for a staff copy. Absent: the buyer's copy, in the order's language (`buyerLanguage`).",
      }),
    }),
  },
  responses: {
    200: {
      description: "Private printable HTML invoice",
      content: { "text/html": { schema: z.string() } },
    },
  },
  errors: [409, 503],
});

/** What the buyer's invoice speaks (`readOrderMessageScope`): its words' language, and whose numbers it writes. */
async function buyerOf(db: Parameters<typeof readOrderMessageScope>[0], orderId: string) {
  const { language, reader, storeCountry } = await readOrderMessageScope(db, orderId);
  return { buyer: { buyerLanguage: language, buyerReader: reader }, storeCountry };
}

/** The app's own name for its payment method: whoever prints the paper, with or without the payment settings right, reads the same. */
async function appMethodName(c: Parameters<typeof requestPaymentProviders>[0], method: string | null): Promise<string | null> {
  if (!method || !isAppPaymentMethod(method)) return null;
  return (await requestPaymentProviders(c, method)).get(method)?.label ?? null;
}

/** The invoice as its page and its paper read it: with what the order is today. */
async function invoiceAnswer(c: Parameters<typeof requestPaymentProviders>[0], id: string) {
  const db = c.get("db");
  const [document, { buyer }] = await Promise.all([getInvoiceDocument(db, id), buyerOf(db, id)]);
  if (!document) throw new NotFoundError("Order not found");
  return { ...document, ...buyer, paymentMethodName: await appMethodName(c, document.order.paymentMethod) };
}

app.openapi(getInvoiceRoute, async (c) => {
  const id = c.req.valid("param").id;
  return ok(c, await invoiceAnswer(c, id));
});

app.openapi(issueInvoiceRoute, async (c) => {
  const actingStaffId = requestStaffId(c);
  const { operationKey: bodyOperationKey, ...payload } = c.req.valid("json");
  const operationKey = await principalIdempotencyKey(
    c,
    "dashboard.orders.invoice_issue",
    c.req.valid("header")["idempotency-key"],
    bodyOperationKey,
    "operationKey",
  );
  const document = await issueInvoice(
    c.get("db"),
    c.req.valid("param").id,
    { ...payload, operationKey },
    requestActorId(c),
  );
  await recordOrderEvent(c.get("db"), {
    orderId: c.req.valid("param").id,
    kind: "invoice_issued",
    actorId: actingStaffId,
    data: { number: document.invoiceNumber },
  });
  return ok(c, await invoiceAnswer(c, c.req.valid("param").id));
});

app.openapi(printInvoiceRoute, async (c) => {
  const id = c.req.valid("param").id;
  const requested = c.req.valid("query").language;
  const [document, { buyer, storeCountry }] = await Promise.all([getInvoiceDocument(c.get("db"), id), buyerOf(c.get("db"), id)]);
  if (!document) throw new NotFoundError("Order not found");
  const basename = (document.invoiceNumber ?? `draft-${document.order.id}`)
    .replace(/[^a-zA-Z0-9._-]/g, "-")
    .slice(0, 100);
  const artifact = renderPrintableInvoice(document, {
    // A staff copy names the items as the store does, and writes its numbers the store's way.
    ...(requested ? { language: requested } : { language: buyer.buyerLanguage, numbers: buyer.buyerReader, buyerNames: true }),
    timeZone: storeTimeZoneOf(c.env),
    country: storeCountry,
    phoneCountry: storeCountry,
    paymentMethodName: await appMethodName(c, document.order.paymentMethod),
  });
  const artifactBytes = new TextEncoder().encode(artifact).byteLength;
  return c.html(artifact, 200, {
    "Cache-Control": "private, no-store",
    "Content-Disposition": `attachment; filename="invoice-${basename}.html"`,
    "Content-Length": String(artifactBytes),
    // Its one picture is the store's own logo.
    "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; img-src https: http:; base-uri 'none'; frame-ancestors 'none'; form-action 'none'",
    "Referrer-Policy": "no-referrer",
    "X-Artifact-Bytes": String(artifactBytes),
    "X-Content-Type-Options": "nosniff",
  });
});

export { app as adminOrdersInvoiceRoutes };
