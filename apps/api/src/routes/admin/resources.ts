// The stable app API's resources (operation-registry/README.md), mounted at
// /admin/resources: resource-shaped reads that return exactly the sealed
// representation a webhook delivery carries (`EVENT_REPRESENTATION_SCHEMAS`,
// built only in events/representations.ts), and the writes an app makes on
// orders, in integer minor units. Lists page by cursor in (updatedAt, id)
// order and stop early before a page passes the response budget, so a sync
// walks every change once without offsets or counts.
import { linePropertyInputSchema, linePurchaseOptionsInputSchema } from "../../schemas/order-lines";
import { orderBillingAddressInputSchema, orderBillingFieldsOf, orderShippingFieldsOf, postalAddressLinesInputSchema } from "../../schemas/postal-address";
import { boundedPage, boundedPageQuery, nextCursorSchema } from "../../utils/bounded-page";
import { createRoute, z } from "@hono/zod-openapi";
import { adminRouter } from "./admin-router";
import { MAX_LINE_QUANTITY, MAX_ORDER_LINES } from "@scalius/shared/order-limits";
import { LINE_PROPERTY_INPUT_LIMITS } from "@scalius/shared/line-properties";
import type { Context, MiddlewareHandler } from "hono";
import { and, asc, eq, gte, inArray, isNotNull, isNull, sql, type SQL, type SQLWrapper } from "drizzle-orm";
import { customerTagLinks, customers, INVENTORY_LOCATION_KINDS, INVENTORY_LOCATION_STATUSES, orders, productVariants, products, salesChannelLocations } from "@scalius/database/schema";
import { canViewLocationDetails, listInventoryLocations } from "@scalius/core/modules/inventory";
import { isoTimestampSchema } from "../../schemas/timestamps";
import { EVENT_REPRESENTATION_SCHEMAS } from "@scalius/shared/events";
import { MANUAL_FULFILLMENT_TYPES } from "@scalius/shared/fulfilment";
import { encodeListCursorOrNull, type ListCursorShape } from "@scalius/shared/pagination";
import { fromMinor, MAX_MINOR_AMOUNT } from "@scalius/shared/money";
import { keysetCondition, keysetOrderBy, readListCursor, type KeysetOrder } from "@scalius/core/utils/keyset";
import { inJsonArray } from "@scalius/core/utils/in-json-array";
import { NotFoundError, ValidationError } from "../../utils/api-error";
import { buildAppPaymentReviewHoldInsert, buildOrderEventInsert, createOrderSchema, manualOrderPaymentMethodSchema, pointOfSaleInputSchema, pointOfSaleQuoteInputSchema, quoteManualOrderPlacementSchema, orderEventIdForRequest, overdueOrderCondition, redeemedCodeCondition, releaseAppOrderHold } from "@scalius/core/modules/orders";
import { AppError } from "@scalius/core/errors";
import { recordOrderPayment, type RecordOrderPaymentInput } from "@scalius/core/modules/payments";
import type { Database } from "@scalius/database/client";
import { paymentTermsSchema, RECORDED_PAYMENT_VIAS } from "@scalius/shared/payment-terms";
import { placeManualOrder, quoteManualOrderPlacementOfRequest } from "./orders/create";
import { created, ok } from "../../utils/api-response";
import { errorResponses, conflictResponse, namedSharedSchema, serviceUnavailableResponse, successEnvelope } from "../../schemas/responses";
import {
  readCustomerRepresentations,
  readOrderFulfillmentRepresentations,
  readOrderPaymentRepresentations,
  readOrderReturnRepresentations,
  readOrderRepresentations,
  readOrderShipmentRepresentations,
  readPaymentRepresentation,
  readProductRepresentations,
  readReturnRepresentation,
  readShipmentRepresentation,
  readVariantRepresentation,
  readVariantRepresentations,
} from "../../events/representations";
import {
  createPriceList,
  deletePriceList,
  getPriceList,
  listPriceLists,
  listPriceListVariantsAfter,
  PRICE_LIST_WRITE_MAX_VARIANTS,
  setPriceListPrices,
  updatePriceList,
  type PriceListRecord,
} from "@scalius/core/modules/price-lists";
import { readStoreCurrency } from "@scalius/core/modules/markets";
import { getDecimalPlaces } from "@scalius/shared/currency";
import { MAX_PRICE_LIST_QUANTITY_BREAKS, MAX_PRICE_LISTS, PRICE_LIST_KINDS, PRICE_LIST_MIN_QUANTITY_MAX } from "@scalius/shared/market-pricing";
import { createPriceListSchema, scheduleInstant, updatePriceListSchema } from "../../schemas/price-lists";
import { assertContactFilterAllowed } from "./contact-access";
import { handOverOrderLines, type HandOverInput } from "./orders/fulfilments";
import { bookOrderShipment, createShipmentBodySchema } from "./orders-status";
import { idempotencyKeyHeaderSchema, scopedRequestKey } from "./idempotency";
import { optionalOrderRevisionSchema } from "./order-resource";
import { autoFulfilAfterResponse } from "../../background/auto-fulfil";
import { requestStaffId } from "./request-actor";
import { minorMoney } from "@scalius/shared/money-field";

const app = adminRouter();

const noStore: MiddlewareHandler = async (c, next) => {
  await next();
  c.header("Cache-Control", "private, no-store");
};
app.use("*", noStore);

const OrderResource = namedSharedSchema(EVENT_REPRESENTATION_SCHEMAS.order, "OrderResource");
const ProductResource = namedSharedSchema(EVENT_REPRESENTATION_SCHEMAS.product, "ProductResource");
const VariantResource = namedSharedSchema(EVENT_REPRESENTATION_SCHEMAS.variant, "VariantResource");
const CustomerResource = namedSharedSchema(EVENT_REPRESENTATION_SCHEMAS.customer, "CustomerResource");
const FulfillmentResource = namedSharedSchema(EVENT_REPRESENTATION_SCHEMAS.fulfillment, "FulfillmentResource");
const ShipmentResource = namedSharedSchema(EVENT_REPRESENTATION_SCHEMAS.shipment, "ShipmentResource");
const PaymentResource = namedSharedSchema(EVENT_REPRESENTATION_SCHEMAS.payment, "PaymentResource");
const ReturnResource = namedSharedSchema(EVENT_REPRESENTATION_SCHEMAS.return, "ReturnResource");

/** A page stops before its JSON passes this, so a list always fits an app or agent result (64 KiB). */
const PAGE_BYTE_BUDGET = 56 * 1024;
const DEFAULT_PAGE = 20;
const MAX_PAGE = 50;

const idParam = z.object({ id: z.string().min(1).max(128) });
const readResponses = { 400: errorResponses[400], 401: errorResponses[401], 403: errorResponses[403], 404: errorResponses[404], 429: errorResponses[429], 500: errorResponses[500] };

const pageQuery = {
  cursor: z.string().max(1024).optional().openapi({ description: "The `nextCursor` of the page before; leave it out for the first page." }),
  limit: z.coerce.number().int().min(1).max(MAX_PAGE).default(DEFAULT_PAGE)
    .openapi({ description: "At most this many records; a page may hold fewer to stay within the response budget." }),
  updatedSince: z.string().datetime({ offset: true }).optional()
    .openapi({ description: "Only records updated at or after this ISO 8601 time: keep the last `updatedAt` you saw to resume a sync." }),
};

/** Records one `ids` filter names: one bound list within D1's 100 parameters. */
export const LIST_IDS_MAX = 90;

/** The ids of an `ids` filter, unique, in the order sent; null when it names none, more than 90 or an id over 128 characters. */
export function parseListIds(value: string): string[] | null {
  const ids = [...new Set(value.split(",").map((id) => id.trim()).filter((id) => id.length > 0))];
  if (ids.length === 0 || ids.length > LIST_IDS_MAX || ids.some((id) => id.length > 128)) return null;
  return ids;
}

/**
 * `ids`: read these records (comma-separated, at most 90), still in the
 * list's order and pages; ids that match nothing are left out. Bound as one
 * JSON value (`inJsonArray`), however many it names.
 */
export const listIdsQuery = z.string().trim().min(1).max(LIST_IDS_MAX * 129)
  .refine((value) => parseListIds(value) !== null, { message: `Send 1 to ${LIST_IDS_MAX} comma-separated ids, each 1 to 128 characters.` })
  .optional()
  .openapi({ description: `Only these records: up to ${LIST_IDS_MAX} comma-separated ids. Ids that match nothing are left out; the rest page in the list's order.` });

/**
 * The list's trash filter. Beside a filter that names the rows (an `ids`
 * list, an order's discount code) it is written `+deleted_at`: without
 * planner statistics (D1 keeps none) SQLite would otherwise walk a
 * deleted_at-led index instead of seeking the named rows.
 */
function trashFilter(column: SQLWrapper, trashed: boolean, namedRows: boolean): SQL {
  if (!namedRows) return trashed ? isNotNull(column) : isNull(column);
  return trashed ? sql`+${column} IS NOT NULL` : sql`+${column} IS NULL`;
}

/** The `ids` filter as one condition on the list's id column (the query schema already refused a bad list). */
export function idsCondition(column: Parameters<typeof inJsonArray>[0], value: string | undefined): SQL | null {
  const ids = value === undefined ? null : parseListIds(value);
  return ids ? inJsonArray(column, ids) : null;
}

/** An order's fulfilments, shipments, payments or returns: read whole (in creation order) and cut into cursor pages. */
const ORDER_CHILD_BOUND = 100;
const orderChildQuery = z.object(boundedPageQuery(ORDER_CHILD_BOUND));

/** One page of an order's children, oldest first (`createdAt`, then `id`). */
function orderChildPage<T extends { id: string; createdAt: string }>(name: string, items: readonly T[], query: { cursor?: string; limit: number }) {
  return boundedPage(items, {
    name,
    cursor: query.cursor,
    limit: query.limit,
    id: (item) => item.id,
    sort: { kind: "text", value: (item) => item.createdAt },
  });
}

function seconds(iso: string): number {
  return Math.floor(Date.parse(iso) / 1000);
}

const UPDATED_ORDER = (column: KeysetOrder["column"], id: KeysetOrder["id"]): KeysetOrder => ({ column, id, direction: "asc" });
const CURSOR_SHAPE: ListCursorShape = { sort: "updatedAt", direction: "asc", kinds: ["number"] };

/**
 * One page of a resource list: the page's ids in (updatedAt, id) order, then
 * their representations in one batched read, cut before the response budget.
 */
async function resourcePage<T extends { id: string; updatedAt: string }>(
  options: {
    order: KeysetOrder;
    cursor: string | undefined;
    limit: number;
    where: SQL[];
    ids: (where: SQL | undefined, limit: number) => Promise<{ id: string }[]>;
    load: (ids: string[]) => Promise<T[]>;
  },
): Promise<{ items: T[]; nextCursor: string | null }> {
  const where = [...options.where];
  if (options.cursor) where.push(keysetCondition(options.order, readListCursor(options.cursor, CURSOR_SHAPE)));
  const rows = await options.ids(where.length > 0 ? and(...where) : undefined, options.limit + 1);
  const more = rows.length > options.limit;
  const items = await options.load(rows.slice(0, options.limit).map((row) => row.id));
  const kept: T[] = [];
  let bytes = 0;
  const encoder = new TextEncoder();
  for (const item of items) {
    const size = encoder.encode(JSON.stringify(item)).byteLength + 1;
    if (kept.length > 0 && bytes + size > PAGE_BYTE_BUDGET) break;
    kept.push(item);
    bytes += size;
  }
  const last = kept.at(-1);
  const cut = more || kept.length < items.length;
  return {
    items: kept,
    nextCursor: cut && last
      ? encodeListCursorOrNull({ sort: CURSOR_SHAPE.sort, direction: "asc", values: [seconds(last.updatedAt)], id: last.id })
      : null,
  };
}

// ─── Orders ──────────────────────────────────────────────────────────────────

const ordersQuery = z.object({
  ...pageQuery,
  status: z.string().min(1).max(64).optional(),
  paymentStatus: z.string().min(1).max(64).optional(),
  fulfillmentStatus: z.string().min(1).max(64).optional(),
  ids: listIdsQuery,
  customerId: z.string().min(1).max(128).optional(),
  orderNumber: z.coerce.number().int().positive().optional(),
  email: z.string().trim().email().max(254).optional()
    .openapi({ description: "The buyer's email, matched whole. Needs read_customer_emails." }),
  phone: z.string().trim().regex(/^\+[1-9]\d{6,14}$/u, "Use the E.164 number, such as +8801712345678.").optional()
    .openapi({ description: "The buyer's phone in E.164, matched whole. Needs read_customer_phones." }),
  trashed: z.enum(["true", "false"]).optional().openapi({ description: "true lists trashed orders instead." }),
  overdue: z.enum(["true"]).optional().openapi({
    description: "true lists only overdue invoices: deferred (net terms) orders whose `paymentTerms.dueAt` has passed with money still due.",
  }),
  discountCode: z.string().trim().min(1).max(64).optional().openapi({
    description: "Only orders that redeemed this discount code at checkout (case and surrounding spaces ignored): an affiliate's or a campaign's orders. A code matches the orders of the discount that holds it now; each order's `discountApplications` names the codes it used.",
  }),
});

app.openapi(createRoute({
  operationId: "dashboard.resources.orders.list",
  method: "get",
  path: "/orders",
  tags: ["App API - Orders"],
  summary: "List orders, least recently updated first",
  description: "Orders as webhooks carry them (OrderResource), in (updatedAt, id) order. Start a sync with updatedSince and follow nextCursor. Contact filters need the matching read_customer_* scope; `discountCode` lists the orders that redeemed a code.",
  request: { query: ordersQuery },
  responses: {
    200: { description: "A page of orders", content: { "application/json": { schema: successEnvelope(z.object({ orders: z.array(OrderResource), nextCursor: nextCursorSchema })) } } },
    ...readResponses,
  },
}), async (c) => {
  const query = c.req.valid("query");
  if (query.email) assertContactFilterAllowed(c, "email", "email");
  if (query.phone) assertContactFilterAllowed(c, "phone", "phone");
  const db = c.get("db");
  const where: SQL[] = [trashFilter(orders.deletedAt, query.trashed === "true", query.ids !== undefined || query.discountCode !== undefined)];
  if (query.updatedSince) where.push(gte(sql`${orders.updatedAt}`, seconds(query.updatedSince)));
  if (query.status) where.push(eq(orders.status, query.status as typeof orders.$inferSelect.status));
  if (query.paymentStatus) where.push(eq(orders.paymentStatus, query.paymentStatus as typeof orders.$inferSelect.paymentStatus));
  if (query.fulfillmentStatus) where.push(eq(orders.fulfillmentStatus, query.fulfillmentStatus as typeof orders.$inferSelect.fulfillmentStatus));
  const orderIds = idsCondition(orders.id, query.ids);
  if (orderIds) where.push(orderIds);
  if (query.customerId) where.push(eq(orders.customerId, query.customerId));
  if (query.orderNumber) where.push(eq(orders.orderNumber, query.orderNumber));
  if (query.email) where.push(sql`lower(trim(${orders.customerEmail})) = ${query.email.toLowerCase()}`);
  if (query.phone) where.push(eq(orders.customerPhone, query.phone));
  if (query.overdue === "true") where.push(overdueOrderCondition());
  if (query.discountCode) where.push(redeemedCodeCondition(query.discountCode));
  const order = UPDATED_ORDER(orders.updatedAt, orders.id);
  const page = await resourcePage({
    order,
    cursor: query.cursor,
    limit: query.limit,
    where,
    ids: (condition, limit) => db.select({ id: orders.id }).from(orders).where(condition).orderBy(...keysetOrderBy(order)).limit(limit).all(),
    load: (ids) => readOrderRepresentations(db, ids),
  });
  return ok(c, { orders: page.items, nextCursor: page.nextCursor });
});

app.openapi(createRoute({
  operationId: "dashboard.resources.orders.get",
  method: "get",
  path: "/orders/{id}",
  tags: ["App API - Orders"],
  summary: "Get an order",
  description: "The order as webhooks carry it: totals and lines in integer minor units of `currency`.",
  request: { params: idParam },
  responses: {
    200: { description: "The order", content: { "application/json": { schema: successEnvelope(z.object({ order: OrderResource })) } } },
    ...readResponses,
  },
}), async (c) => {
  const [order] = await readOrderRepresentations(c.get("db"), [c.req.valid("param").id]);
  if (!order) throw new NotFoundError("Order not found");
  return ok(c, { order });
});

// ─── Placing an order ────────────────────────────────────────────────────────

const optionalText = (max: number) => z.string().trim().max(max).nullable().optional();

/** The order's addresses: the one stable address shape; the recipient comes from the contact (shipping) or `name` (billing). */
const addressInputSchema = postalAddressLinesInputSchema;

const orderCreateObject = z.object({
  customerId: z.string().trim().min(1).max(128).optional().openapi({
    description: "File the order under this customer: its name, phone and email become the order's contact, so the app needs no contact scope. Send this or contact.",
  }),
  contact: z.object({
    name: z.string().trim().min(3).max(100),
    email: z.string().trim().email().max(254).nullable().optional(),
    phone: z.string().trim().min(7).max(16).nullable().optional().openapi({ description: "Required for a cash-on-delivery order." }),
  }).strict().optional(),
  items: z.array(z.object({
    productId: z.string().min(1).max(180),
    variantId: z.string().min(1).max(180),
    quantity: z.number().int().min(1).max(MAX_LINE_QUANTITY),
    unitPriceMinor: minorMoney(z.number().int().min(0).max(MAX_MINOR_AMOUNT)).optional().openapi({
      description: "A unit price set by hand (a quote, an agreed renewal price), in minor units of the store currency at its price increment; it replaces the catalogue price and the order's timeline records it.",
    }),
    properties: z.array(linePropertyInputSchema).max(LINE_PROPERTY_INPUT_LIMITS.entries).optional().openapi({
      description: "Buyer inputs the line carries, as checkout takes them: the product's own and the active apps' line inputs under `<app id>.<key>` (a renewal copies the order line's own).",
    }),
    purchaseOptions: linePurchaseOptionsInputSchema,
  }).strict()).min(1).max(MAX_ORDER_LINES),
  shippingMethodId: z.string().trim().min(1).max(180).nullable().optional().openapi({ description: "The delivery or pickup method; a physical line needs one with an address, or a pickup method." }),
  shippingAddress: addressInputSchema.nullable().optional().openapi({ description: "Where it ships; none for pickup, digital and service orders." }),
  billingAddress: orderBillingAddressInputSchema.nullable().optional().openapi({ description: "Omit or null when the shipping address bills." }),
  shippingMinor: minorMoney(z.number().int().min(0).max(MAX_MINOR_AMOUNT)).openapi({ description: "The delivery charge, in minor units of the store currency." }),
  discountMinor: minorMoney(z.number().int().min(0).max(MAX_MINOR_AMOUNT)).optional().openapi({ description: "An order discount set by hand, in minor units of the store currency." }),
  paymentMethod: manualOrderPaymentMethodSchema.default("cod").openapi({
    description: "How the buyer pays: `cod` (cash on delivery) or `net_terms` (an invoice paid later by its due date: the order is placed unpaid, its stock reserved, and its payments are recorded with payments.create).",
  }),
  paymentTerms: paymentTermsSchema.optional().openapi({
    description: "An invoice's terms, `{ kind: \"net\", days }` (1 to 365): the order is due that many days after it is placed. Only with `net_terms`; omitted, the store's net days (Settings → Payments).",
  }),
  attributes: z.record(z.string().max(120), z.string().max(500)).optional().openapi({ description: "Checkout attributes the store's apps declare (`<app id>.<key>`); unknown keys are dropped." }),
  notes: optionalText(500),
  channelSource: z.string().trim().max(64).nullable().optional().openapi({ description: "Where it came in; an app's order defaults to the app's id." }),
  salesChannelId: z.string().trim().min(1).max(160).nullable().optional().openapi({
    description: "The sales channel it sells from; omitted, the online store. An in-person sale names one: an app sells from its own channel (`<app id>:<channel>`, declared in its manifest).",
  }),
  pointOfSale: pointOfSaleInputSchema.optional().openapi({
    description: "An in-person sale (channel `pos`): handed over at the counter of `locationId`, one of the sales channel's locations, whose stock it takes; paid by its `tenders` as it is placed (each recorded as a payment of its `via`; only cash gives change, `changeMinor` on the order's `pointOfSale`), and attributed to `staffMemberId` (staff.list). Send no delivery method or address, `shippingMinor: 0`, and no paymentMethod or paymentTerms. Refused before anything is written when the tenders do not cover the total (422 `pos_tender_short`, `pos_change_without_cash`) or the location lacks the units (409 `inventory_location_shortfall`).",
  }),
  expectedTotalMinor: minorMoney(z.number().int().min(0).max(MAX_MINOR_AMOUNT)).optional().openapi({
    description: "The total a quote (orders.quote) showed, in minor units: an order that would total anything else now (a price, a discount or tax changed since) is refused with 409 `manual_order_total_changed` and nothing is written.",
  }),
}).strict().openapi({
  // A cash on delivery order for a customer on file: customerId or contact, never both.
  example: {
    customerId: "cust_example",
    items: [{ productId: "prod_example", variantId: "var_example", quantity: 1 }],
    shippingMethodId: "ship_example",
    shippingAddress: { countryCode: "BD", line1: "House 12, Road 5", placeIds: { city: "place_city_example", zone: "place_zone_example" } },
    shippingMinor: 6000,
    paymentMethod: "cod",
  },
});

/** An in-person sale's own rule: a channel, nothing delivered, paid by its tenders. */
const pointOfSaleBodyRule = (value: { pointOfSale?: unknown; salesChannelId?: string | null; paymentTerms?: unknown; paymentMethod?: string; shippingMinor: number; shippingMethodId?: string | null; shippingAddress?: unknown }) =>
  !value.pointOfSale || Boolean(value.salesChannelId && !value.paymentTerms && value.paymentMethod !== "net_terms"
    && value.shippingMinor === 0 && !value.shippingMethodId && !value.shippingAddress);
const pointOfSaleBodyIssue = {
  message: "An in-person sale names its salesChannelId and sends no delivery method, address, charge or payment terms.",
  path: ["pointOfSale"],
};

const orderCreateBody = orderCreateObject.refine((value) => Boolean(value.customerId) !== Boolean(value.contact), {
  message: "Send customerId or contact, not both.",
  path: ["customerId"],
}).refine((value) => !value.paymentTerms || value.paymentMethod === "net_terms", {
  message: "paymentTerms goes with paymentMethod net_terms.",
  path: ["paymentTerms"],
}).refine(pointOfSaleBodyRule, pointOfSaleBodyIssue);

const orderQuoteBody = orderCreateObject.omit({ contact: true, expectedTotalMinor: true }).extend({
  customerId: z.string().trim().min(1).max(128).optional().openapi({
    description: "The customer it would be for: a tax-exempt customer pays no tax. No contact is needed to price an order.",
  }),
  pointOfSale: pointOfSaleQuoteInputSchema.optional().openapi({
    description: "An in-person sale, as orders.create takes it; `tenders` may be empty or not cover the total yet (the quote says what is still due).",
  }),
}).strict().refine(pointOfSaleBodyRule, pointOfSaleBodyIssue);

type OrderPricedBody = z.infer<typeof orderQuoteBody> | z.infer<typeof orderCreateBody>;

/** The manual-order core's input from a stable order body: everything the order is priced by (no request key or contact). */
function manualOrderInputOfBody(c: Context, body: OrderPricedBody) {
  const appPrincipal = c.get("pluginPrincipal");
  // An app sells in person only from a channel it declared.
  if (body.pointOfSale && appPrincipal && !body.salesChannelId?.startsWith(`${appPrincipal.pluginId}:`)) {
    throw new AppError(403, "pos_sales_channel_not_owned", "An app sells in person from its own sales channel (declare it in the manifest's salesChannels).", {
      salesChannelId: body.salesChannelId ?? null,
    });
  }
  return {
    input: {
      customerId: body.customerId ?? null,
      ...orderShippingFieldsOf(body.shippingAddress ?? null),
      ...orderBillingFieldsOf(body.billingAddress ?? null),
      notes: body.notes ?? null,
      discountMinor: body.discountMinor ?? null,
      shippingMinor: body.shippingMinor,
      items: body.items.map((item) => ({
        productId: item.productId,
        variantId: item.variantId,
        quantity: item.quantity,
        ...(item.properties ? { properties: item.properties } : {}),
        ...(item.unitPriceMinor !== undefined ? { unitPriceMinor: item.unitPriceMinor } : {}),
        ...(item.purchaseOptions?.length ? { purchaseOptions: item.purchaseOptions } : {}),
      })),
      shippingMethodId: body.shippingMethodId ?? null,
      channelSource: body.channelSource ?? (appPrincipal ? appPrincipal.pluginId.replace(/[^a-z0-9]+/gu, "_") : null),
      salesChannelId: body.salesChannelId ?? null,
      ...(body.attributes ? { attributes: body.attributes } : {}),
      channel: body.pointOfSale ? "pos" as const : appPrincipal ? "app" as const : "admin" as const,
      // An in-person sale is paid by its tenders: the core records its method (`manual`).
      ...(body.pointOfSale ? {} : { paymentMethod: body.paymentMethod }),
      ...(body.pointOfSale ? { pointOfSale: body.pointOfSale } : {}),
      ...(body.paymentTerms ? { paymentTermsDays: body.paymentTerms.days } : {}),
    },
  };
}

const invalidOrder = (issues: z.core.$ZodIssue[]) => new ValidationError(issues[0]?.message ?? "Check the order.", {
  issues: issues.map((issue) => ({ path: issue.path.filter((key) => typeof key !== "symbol"), message: issue.message })),
});

/** A UUID the order-create attempt table takes, derived from the caller's Idempotency-Key (random without one). */
async function orderRequestKey(c: Context, key: string | undefined): Promise<string> {
  if (!key) return crypto.randomUUID();
  const hex = (await scopedRequestKey(c, "dashboard.resources.orders.create", key)).slice(4, 36);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

app.openapi(createRoute({
  operationId: "dashboard.resources.orders.create",
  method: "post",
  path: "/orders",
  tags: ["App API - Orders"],
  summary: "Place an order for a customer",
  description: "Places a confirmed order the way staff do, with the store's apps' checkout functions applied: stock is reserved, tax and app discounts are priced, and the order is attributed to the app (channel `app`) or to staff. With `pointOfSale` it is an in-person sale (channel `pos`): paid by its tenders, handed over at the counter and delivered, its stock taken at that location. Amounts are minor units of the store currency. Send an Idempotency-Key: a repeat returns the first order (and finishes a sale a lost response left part-done).",
  request: {
    headers: idempotencyKeyHeaderSchema,
    body: { required: true, content: { "application/json": { schema: orderCreateBody } } },
  },
  responses: {
    201: { description: "The order", content: { "application/json": { schema: successEnvelope(z.object({ order: OrderResource })) } } },
    ...errorResponses,
    409: conflictResponse,
    503: serviceUnavailableResponse,
  },
}), async (c) => {
  const body = c.req.valid("json");
  const db = c.get("db");
  const { input } = manualOrderInputOfBody(c, body);
  const customer = body.customerId
    ? await db.select({ name: customers.name, email: customers.email, phone: customers.phone })
      .from(customers).where(and(eq(customers.id, body.customerId), isNull(customers.deletedAt))).get()
    : null;
  if (body.customerId && !customer) throw new NotFoundError("Customer not found");
  const contact = customer
    ? { name: customer.name, email: customer.email ?? null, phone: (customer.phone as string | null) || null }
    : { name: body.contact!.name, email: body.contact!.email ?? null, phone: body.contact!.phone ?? null };
  if (!contact.phone) {
    throw new ValidationError(body.pointOfSale
      ? "An in-person sale needs the buyer's phone (or a customerId)."
      : body.paymentMethod === "net_terms"
      ? "An invoice order needs the buyer's phone."
      : "A cash-on-delivery order needs the buyer's phone.", { issues: [{ path: body.customerId ? ["customerId"] : ["contact", "phone"], message: "The buyer's phone is required." }] });
  }
  const parsed = createOrderSchema.safeParse({
    ...input,
    requestKey: await orderRequestKey(c, c.req.valid("header")["idempotency-key"]),
    customerName: contact.name,
    customerPhone: contact.phone,
    customerEmail: contact.email,
    ...(body.expectedTotalMinor !== undefined ? { expectedTotalMinor: body.expectedTotalMinor } : {}),
  });
  if (!parsed.success) throw invalidOrder(parsed.error.issues);
  const { response } = await placeManualOrder(c, parsed.data);
  const [order] = await readOrderRepresentations(db, [response.id]);
  if (!order) throw new NotFoundError("Order not found");
  return created(c, { order });
});

const OrderQuoteResource = z.object({
  currency: z.string().length(3),
  lines: z.array(z.object({
    productId: z.string(),
    variantId: z.string(),
    title: z.string(),
    quantity: z.number().int().min(1),
    unitPriceMinor: minorMoney(z.number().int().min(0)).openapi({ description: "Each unit as the order would charge it: the catalogue or market price, app prices and add-ons." }),
    totalMinor: z.number().int().min(0),
  })),
  subtotalMinor: z.number().int().min(0),
  discountMinor: minorMoney(z.number().int().min(0)).openapi({ description: "Every discount: the one set by hand and the store's apps'." }),
  shippingMinor: minorMoney(z.number().int().min(0)),
  taxMinor: minorMoney(z.number().int().min(0)),
  totalMinor: z.number().int().min(0),
  taxLabel: z.string(),
  pricesIncludeTax: z.boolean(),
  appDiscounts: z.array(z.object({
    appId: z.string(),
    title: z.string(),
    amountMinor: minorMoney(z.number().int().min(0)).openapi({ description: "Off the items." }),
    shippingMinor: minorMoney(z.number().int().min(0)).openapi({ description: "Off delivery." }),
  })),
  pointOfSale: z.object({
    locationId: z.string(),
    tenderedMinor: z.number().int().min(0),
    changeMinor: z.number().int().min(0).openapi({ description: "Cash to give back once the tenders cover the total." }),
    dueMinor: z.number().int().min(0).openapi({ description: "What the tenders given so far leave unpaid." }),
  }).nullable().openapi({ description: "An in-person sale: its counter and what its tenders pay; null otherwise." }),
}).openapi("OrderQuoteResource");

app.openapi(createRoute({
  operationId: "dashboard.resources.orders.quote",
  method: "post",
  path: "/orders/quote",
  tags: ["App API - Orders"],
  summary: "Price an order without placing it",
  description: "Prices an order exactly as orders.create would place it now, through the same path (channel, an in-person sale's counter, the store's apps' checkout functions, discounts and tax) and with the same refusals before a write (an archived or unlinked counter, an unknown cashier, a counter short of the units, change without cash), and writes nothing: a till shows the total before it takes money. A sale's tenders may be empty or short (`pointOfSale.dueMinor`). Send the quoted `totalMinor` as orders.create's `expectedTotalMinor` so a total that moved since is refused rather than charged. Amounts are minor units of the store currency.",
  request: { body: { required: true, content: { "application/json": { schema: orderQuoteBody } } } },
  responses: {
    200: { description: "The quote", content: { "application/json": { schema: successEnvelope(z.object({ quote: OrderQuoteResource })) } } },
    ...errorResponses,
    409: conflictResponse,
    503: serviceUnavailableResponse,
  },
}), async (c) => {
  const { input } = manualOrderInputOfBody(c, c.req.valid("json"));
  const parsed = quoteManualOrderPlacementSchema.safeParse(input);
  if (!parsed.success) throw invalidOrder(parsed.error.issues);
  return ok(c, { quote: await quoteManualOrderPlacementOfRequest(c, parsed.data) });
});

// ─── An app's own hold ───────────────────────────────────────────────────────

const releaseHoldBody = z.object({
  expectedRevision: z.number().int().min(1).openapi({
    description: "The order `revision` you read; a change since is refused with 409 `order_revision_conflict` and the hold stays. Releasing a released hold answers it again whatever the revision.",
  }),
}).strict();

app.openapi(createRoute({
  operationId: "dashboard.resources.orders.release_hold",
  method: "post",
  path: "/orders/{id}/release-hold",
  tags: ["App API - Orders"],
  summary: "Release the hold your app placed on an order",
  description: "Releases the hold the calling app placed with `ctx.orders.hold` (a company approver said yes in the app's portal), under the order's revision, which advances. Only that hold: another app's, staff's and the platform's review holds stay with staff. Once no hold is open the order is shipped, handed over and moved on again, and its gift cards and downloads go out when it is paid. Only an app calls it.",
  request: {
    params: idParam,
    headers: idempotencyKeyHeaderSchema,
    body: { required: true, content: { "application/json": { schema: releaseHoldBody } } },
  },
  responses: {
    200: {
      description: "The order, with whether the hold was already released",
      content: { "application/json": { schema: successEnvelope(z.object({ order: OrderResource, replayed: z.boolean() })) } },
    },
    ...errorResponses,
    409: conflictResponse,
  },
}), async (c) => {
  const appPrincipal = c.get("pluginPrincipal");
  if (!appPrincipal) throw new AppError(403, "app_principal_required", "Only an app releases its own hold here; staff release holds on the order page.");
  const db = c.get("db");
  const orderId = c.req.valid("param").id;
  const result = await releaseAppOrderHold(db, {
    orderId,
    pluginId: appPrincipal.pluginId,
    expectedVersion: c.req.valid("json").expectedRevision,
  });
  // The last open hold gone: a settled order's gift cards and downloads go out now.
  if (!result.replayed) await autoFulfilAfterResponse(c, db, orderId, "app-hold-released");
  const [order] = await readOrderRepresentations(db, [orderId]);
  if (!order) throw new NotFoundError("Order not found");
  return ok(c, { order, replayed: result.replayed });
});

const recordPaymentHeaders = z.object({
  "idempotency-key": idempotencyKeyHeaderSchema.shape["idempotency-key"].unwrap().openapi({
    description: "Required: one key records one payment; a repeat returns the first result.",
  }),
});

const recordPaymentBody = z.object({
  amountMinor: minorMoney(z.number().int().min(1).max(MAX_MINOR_AMOUNT), "order").openapi({
    description: "What was received, in minor units of the order's `currency`; at most its `balanceDueMinor`.",
  }),
  via: z.enum(RECORDED_PAYMENT_VIAS).openapi({ description: "How it was received." }),
  reference: z.string().trim().max(120).nullable().optional().openapi({ description: "The bank, cheque or transfer reference." }),
  note: z.string().trim().max(500).nullable().optional(),
  expectedRevision: optionalOrderRevisionSchema,
  allowOpenAttempt: z.boolean().optional().openapi({
    description: "Record it, for the amount given, even though the buyer has a payment page open for the order that could still be paid: the order's open payment pages are cancelled at their provider in the same write, whether or not one was open when you read the order. If the buyer still pays on one, that payment is applied to what the order then owes when it is exactly that; on an order already paid in full it is refunded automatically (a late payment, with a timeline line; the order shows it as received until the refund lands); any other amount is left on the order for staff to reconcile, never counted. Without it, an open page (one the buyer touched within the last 24 hours, or a provider still processing a payment on one), or a payment being set up or charged right now, refuses the payment with 409 `payment_in_progress` (`details.paymentAttemptId`, `details.status`); one being set up or charged is refused either way.",
  }),
}).strict();

/** A recorded payment's request, from its validated body and header (the route and its prepare). */
export async function recordPaymentRequest(
  c: Context,
  db: Database,
  orderId: string,
  body: z.infer<typeof recordPaymentBody>,
  headerKey: string,
): Promise<RecordOrderPaymentInput> {
  const appPrincipal = c.get("pluginPrincipal");
  const actingStaffId = requestStaffId(c);
  const recordedBy = appPrincipal ? `app:${appPrincipal.pluginId}` : `staff:${actingStaffId ?? "unknown"}`;
  return {
    orderId,
    amountMinor: body.amountMinor,
    via: body.via,
    reference: body.reference ?? null,
    note: body.note ?? null,
    recordedBy,
    requestKey: await scopedRequestKey(c, "dashboard.resources.payments.create", headerKey),
    ...(body.expectedRevision !== undefined ? { expectedVersion: body.expectedRevision } : {}),
    ...(body.allowOpenAttempt ? { allowOpenAttempt: true } : {}),
    // The timeline line commits with the payment, once per payment: in the
    // order's currency (the dashboard words it, like a cash collection).
    timelineLine: async ({ paymentId, currency, landed }) => ({ statement: buildOrderEventInsert(db, {
      id: await orderEventIdForRequest(orderId, "payment_recorded", paymentId),
      orderId,
      kind: "payment_recorded",
      actorId: actingStaffId,
      data: {
        amount: fromMinor(body.amountMinor, currency.decimalPlaces),
        via: body.via,
        reference: body.reference ?? null,
        ...(appPrincipal ? { appId: appPrincipal.pluginId } : {}),
      },
    }, landed) }),
    // An app's word moves no money: gift cards and downloads wait for staff.
    ...(appPrincipal ? {
      reviewHold: ({ paymentId, landed }) => buildAppPaymentReviewHoldInsert(db, {
        orderId,
        paymentId,
        pluginId: appPrincipal.pluginId,
        appName: appPrincipal.pluginName,
        landed,
      }),
    } : {}),
  };
}

app.openapi(createRoute({
  operationId: "dashboard.resources.payments.create",
  method: "post",
  path: "/orders/{id}/payments",
  tags: ["App API - Orders"],
  summary: "Record a payment against an invoice order",
  description: "Records money received for a deferred (net terms) order: a bank transfer, cheque or cash against its invoice. No provider is called. The order's paid amount and payment status advance in the same write, `payment.updated` (and `order.paid` once nothing is due) follow, and a refund of it is a manual settlement. When an app records it on an order with gift cards or downloads still owed, the order is held for staff review in the same write: they are handed over once staff release the hold. Send an Idempotency-Key: a repeat returns the first payment.",
  request: {
    params: idParam,
    headers: recordPaymentHeaders,
    body: { required: true, content: { "application/json": { schema: recordPaymentBody } } },
  },
  responses: {
    201: { description: "The recorded payment", content: { "application/json": { schema: successEnvelope(z.object({ payment: PaymentResource })) } } },
    ...errorResponses,
    409: conflictResponse,
  },
}), async (c) => {
  const db = c.get("db");
  const orderId = c.req.valid("param").id;
  const result = await recordOrderPayment(db, await recordPaymentRequest(c, db, orderId, c.req.valid("json"), c.req.valid("header")["idempotency-key"]));
  const payment = await readPaymentRepresentation(db, result.paymentId);
  if (!payment) throw new NotFoundError("Payment not found");
  // Paid in full settles the order: hand over its automatic lines (downloads, gift cards).
  if (!result.replayed && result.paymentStatus === "paid") await autoFulfilAfterResponse(c, db, orderId, "recorded-payment");
  return created(c, { payment });
});

async function requireOrderCurrency(c: Context, orderId: string): Promise<string> {
  const row = await c.get("db").select({ currency: orders.currencyCode }).from(orders).where(eq(orders.id, orderId)).get();
  if (!row) throw new NotFoundError("Order not found");
  return row.currency;
}

app.openapi(createRoute({
  operationId: "dashboard.resources.payments.list",
  method: "get",
  path: "/orders/{id}/payments",
  tags: ["App API - Orders"],
  summary: "List an order's payments and refunds",
  description: "Every payment and refund of the order, oldest first, in integer minor units of `currency` (and of `settlementCurrency` as settled).",
  request: { params: idParam, query: orderChildQuery },
  responses: {
    200: { description: "The payments", content: { "application/json": { schema: successEnvelope(z.object({ payments: z.array(PaymentResource), nextCursor: nextCursorSchema })) } } },
    ...readResponses,
  },
}), async (c) => {
  const orderId = c.req.valid("param").id;
  await requireOrderCurrency(c, orderId);
  const page = orderChildPage("payments", await readOrderPaymentRepresentations(c.get("db"), orderId), c.req.valid("query"));
  return ok(c, { payments: page.items, nextCursor: page.nextCursor });
});

app.openapi(createRoute({
  operationId: "dashboard.resources.fulfillments.list",
  method: "get",
  path: "/orders/{id}/fulfillments",
  tags: ["App API - Orders"],
  summary: "List an order's fulfilments",
  description: "Every hand-over of the order (sent, picked up, performed, voided), oldest first, with its lines.",
  request: { params: idParam, query: orderChildQuery },
  responses: {
    200: { description: "The fulfilments", content: { "application/json": { schema: successEnvelope(z.object({ fulfillments: z.array(FulfillmentResource), nextCursor: nextCursorSchema })) } } },
    ...readResponses,
  },
}), async (c) => {
  const orderId = c.req.valid("param").id;
  await requireOrderCurrency(c, orderId);
  const page = orderChildPage("fulfillments", await readOrderFulfillmentRepresentations(c.get("db"), orderId), c.req.valid("query"));
  return ok(c, { fulfillments: page.items, nextCursor: page.nextCursor });
});

const minorAmount = minorMoney(z.number().int().min(0).max(MAX_MINOR_AMOUNT));

const fulfillmentCreateBody = z.object({
  kind: z.enum(MANUAL_FULFILLMENT_TYPES).openapi({
    description: "`ship`: sent with your own rider or carrier. `pickup`: the buyer collected it. `service`: the service was performed.",
  }),
  lines: z.array(z.object({
    orderItemId: z.string().min(1).max(180),
    quantity: z.number().int().min(1).max(MAX_LINE_QUANTITY),
  })).min(1).max(MAX_ORDER_LINES).optional().openapi({ description: "Which units to hand over; part of a line is fine. Omit for every unit of this kind not handed over yet." }),
  tracking: z.object({
    courierName: z.string().trim().max(120).optional(),
    trackingId: z.string().trim().max(180).optional(),
    trackingUrl: z.string().trim().url().optional(),
    note: z.string().trim().max(500).optional(),
    amountMinor: minorAmount.optional().openapi({ description: "What the delivery cost, in minor units of the order's currency." }),
  }).strict().optional().openapi({ description: "Parcel details; only for `ship`." }),
  cashReceivedMinor: minorAmount.optional().openapi({
    description: "Cash on delivery taken in the same action (`pickup`/`service`), in minor units of the order's currency. Must equal the balance due.",
  }),
}).strict();

/** The app API hand-over, from its validated body and header (the route and its prepare). */
export async function resourceHandOver(c: Context, body: z.infer<typeof fulfillmentCreateBody>, headerKey: string | undefined): Promise<HandOverInput> {
  return {
    requestKey: await scopedRequestKey(c, "dashboard.resources.fulfillments.create", headerKey),
    kind: body.kind,
    lines: body.lines?.map((line) => ({ orderItemId: line.orderItemId, quantity: line.quantity })),
    tracking: body.tracking && {
      courierName: body.tracking.courierName,
      trackingId: body.tracking.trackingId,
      trackingUrl: body.tracking.trackingUrl,
      note: body.tracking.note,
      shipmentAmountMinor: body.tracking.amountMinor,
    },
    cashReceivedMinor: body.cashReceivedMinor,
  };
}

app.openapi(createRoute({
  operationId: "dashboard.resources.fulfillments.create",
  method: "post",
  path: "/orders/{id}/fulfillments",
  tags: ["App API - Orders"],
  summary: "Hand over order lines",
  description: "Marks units sent, picked up or performed. A repeat with the same Idempotency-Key returns the first fulfilment and acts once. The last ship line makes the order shipped; the last pickup or service line, with the money settled, makes it delivered.",
  request: {
    params: idParam,
    headers: idempotencyKeyHeaderSchema,
    body: { required: true, content: { "application/json": { schema: fulfillmentCreateBody } } },
  },
  responses: {
    201: { description: "The fulfilment and the order after it", content: { "application/json": { schema: successEnvelope(z.object({ fulfillment: FulfillmentResource, order: OrderResource })) } } },
    ...errorResponses,
    409: conflictResponse,
    503: serviceUnavailableResponse,
  },
}), async (c) => {
  const orderId = c.req.valid("param").id;
  const body = c.req.valid("json");
  await requireOrderCurrency(c, orderId);
  const result = await handOverOrderLines(c, orderId, await resourceHandOver(c, body, c.req.valid("header")["idempotency-key"]));
  const db = c.get("db");
  const [fulfillments, [order]] = await Promise.all([
    readOrderFulfillmentRepresentations(db, orderId),
    readOrderRepresentations(db, [orderId]),
  ]);
  const fulfillment = fulfillments.find((candidate) => candidate.id === result.fulfillmentId);
  if (!fulfillment || !order) throw new NotFoundError("Fulfilment not found");
  return created(c, { fulfillment, order });
});

app.openapi(createRoute({
  operationId: "dashboard.resources.shipments.list",
  method: "get",
  path: "/orders/{id}/shipments",
  tags: ["App API - Orders"],
  summary: "List an order's shipments",
  description: "Every courier or own-rider parcel of the order, oldest first, with its tracking and cost in minor units of `currency`.",
  request: { params: idParam, query: orderChildQuery },
  responses: {
    200: { description: "The shipments", content: { "application/json": { schema: successEnvelope(z.object({ shipments: z.array(ShipmentResource), nextCursor: nextCursorSchema })) } } },
    ...readResponses,
  },
}), async (c) => {
  const orderId = c.req.valid("param").id;
  await requireOrderCurrency(c, orderId);
  const page = orderChildPage("shipments", await readOrderShipmentRepresentations(c.get("db"), orderId), c.req.valid("query"));
  return ok(c, { shipments: page.items, nextCursor: page.nextCursor });
});

app.openapi(createRoute({
  operationId: "dashboard.resources.shipments.create",
  method: "post",
  path: "/orders/{id}/shipments",
  tags: ["App API - Orders"],
  summary: "Book a courier for an order",
  description: "Books the named courier (an app courier `<app id>:<provider id>` or a built-in one) for the whole order. Send an Idempotency-Key: a repeat returns the first booking instead of booking twice.",
  request: {
    params: idParam,
    headers: idempotencyKeyHeaderSchema,
    body: { required: true, content: { "application/json": { schema: createShipmentBodySchema } } },
  },
  responses: {
    201: { description: "The shipment", content: { "application/json": { schema: successEnvelope(z.object({ shipment: ShipmentResource })) } } },
    ...errorResponses,
    409: conflictResponse,
    503: serviceUnavailableResponse,
  },
}), async (c) => {
  const orderId = c.req.valid("param").id;
  const { shipment: booked } = await bookOrderShipment(c, orderId, c.req.valid("json"));
  const shipment = await readShipmentRepresentation(c.get("db"), booked.id);
  if (!shipment) throw new NotFoundError("Shipment not found");
  return created(c, { shipment });
});

app.openapi(createRoute({
  operationId: "dashboard.resources.shipments.get",
  method: "get",
  path: "/shipments/{id}",
  tags: ["App API - Orders"],
  summary: "Get a shipment",
  request: { params: idParam },
  responses: {
    200: { description: "The shipment", content: { "application/json": { schema: successEnvelope(z.object({ shipment: ShipmentResource })) } } },
    ...readResponses,
  },
}), async (c) => {
  const shipment = await readShipmentRepresentation(c.get("db"), c.req.valid("param").id);
  if (!shipment) throw new NotFoundError("Shipment not found");
  return ok(c, { shipment });
});

// ─── Returns ─────────────────────────────────────────────────────────────────
// Item returns as webhooks carry them (`return.*`); the dashboard's return
// screens and their writes stay on /admin/orders/{id}/returns (beta).

app.openapi(createRoute({
  operationId: "dashboard.resources.returns.list",
  method: "get",
  path: "/orders/{id}/returns",
  tags: ["App API - Orders"],
  summary: "List an order's item returns",
  description: "Every return of the order (requested, approved, received, rejected or cancelled), oldest first, with its lines and quantities.",
  request: { params: idParam, query: orderChildQuery },
  responses: {
    200: { description: "The returns", content: { "application/json": { schema: successEnvelope(z.object({ returns: z.array(ReturnResource), nextCursor: nextCursorSchema })) } } },
    ...readResponses,
  },
}), async (c) => {
  const orderId = c.req.valid("param").id;
  await requireOrderCurrency(c, orderId);
  const page = orderChildPage("returns", await readOrderReturnRepresentations(c.get("db"), orderId), c.req.valid("query"));
  return ok(c, { returns: page.items, nextCursor: page.nextCursor });
});

app.openapi(createRoute({
  operationId: "dashboard.resources.returns.get",
  method: "get",
  path: "/returns/{id}",
  tags: ["App API - Orders"],
  summary: "Get an item return",
  description: "The return as webhooks carry it, with its lines and quantities.",
  request: { params: idParam },
  responses: {
    200: { description: "The return", content: { "application/json": { schema: successEnvelope(z.object({ return: ReturnResource })) } } },
    ...readResponses,
  },
}), async (c) => {
  const found = await readReturnRepresentation(c.get("db"), c.req.valid("param").id);
  if (!found) throw new NotFoundError("Return not found");
  return ok(c, { return: found });
});

// ─── Inventory locations ─────────────────────────────────────────────────────
// Where the store holds stock. A location's address is the store's own (not a
// buyer's: no protected-data markers), in the stable address fields; its
// details read null to a caller who may not see them (inventory.view or
// settings.general.view), as on the dashboard's list.

const InventoryLocationAddress = z.object({
  name: z.string().nullable(),
  phone: z.string().nullable(),
  company: z.string().nullable(),
  line1: z.string().nullable(),
  line2: z.string().nullable(),
  dependentLocality: z.string().nullable(),
  locality: z.string().nullable(),
  adminArea: z.string().nullable(),
  postalCode: z.string().nullable(),
  countryCode: z.string().length(2),
  placeIds: z.object({ city: z.string().nullable(), zone: z.string().nullable(), area: z.string().nullable() }),
}).openapi("InventoryLocationAddress");

const InventoryLocationResource = z.object({
  id: z.string(),
  name: z.string(),
  code: z.string(),
  kind: z.enum(INVENTORY_LOCATION_KINDS),
  isDefault: z.boolean(),
  status: z.enum(INVENTORY_LOCATION_STATUSES),
  position: z.number().int(),
  /** Advances with every change: the `expectedRevision` a write takes. */
  revision: z.number().int().min(1),
  address: InventoryLocationAddress.openapi({ description: "The store's address there; the street, city, postal code and phone read null without inventory.view or settings.general.view." }),
  createdAt: isoTimestampSchema,
  updatedAt: isoTimestampSchema,
}).openapi("InventoryLocationResource");

/** Locations one page holds by default (a store keeps a handful; more page by cursor). */
const LOCATION_BOUND = 100;

app.openapi(createRoute({
  operationId: "dashboard.resources.inventory_locations.list",
  method: "get",
  path: "/inventory-locations",
  tags: ["App API - Products"],
  summary: "List the store's inventory locations",
  description: "Where stock is held, active and archived, in the merchant's order (`position`, then `id`); `salesChannelId` lists only where one sales channel sells from. `variants.get` reads a SKU's units per location by these ids.",
  request: {
    query: z.object({
      ...boundedPageQuery(LOCATION_BOUND),
      status: z.enum(INVENTORY_LOCATION_STATUSES).optional().openapi({ description: "Only locations in this status." }),
      salesChannelId: z.string().trim().min(1).max(160).optional().openapi({
        description: "Only the locations this sales channel sells from (an in-person sale's counter is one of them; an app's own channel is `<app id>:<channel>`). An unknown channel lists none.",
      }),
    }),
  },
  responses: {
    200: { description: "The locations", content: { "application/json": { schema: successEnvelope(z.object({ locations: z.array(InventoryLocationResource), nextCursor: nextCursorSchema })) } } },
    ...readResponses,
  },
}), async (c) => {
  const query = c.req.valid("query");
  const details = canViewLocationDetails(c.get("adminPermissions"));
  const db = c.get("db");
  const [all, linked] = await Promise.all([
    listInventoryLocations(db, { includeArchived: true }),
    query.salesChannelId
      ? db.select({ locationId: salesChannelLocations.locationId }).from(salesChannelLocations).where(eq(salesChannelLocations.channelId, query.salesChannelId)).all()
      : Promise.resolve(null),
  ]);
  const channelLocations = linked ? new Set(linked.map((row) => row.locationId)) : null;
  const rows = all
    .filter((row) => !query.status || row.status === query.status)
    .filter((row) => !channelLocations || channelLocations.has(row.id))
    .sort((a, b) => a.position - b.position || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const page = boundedPage(rows, {
    name: "inventory_locations",
    cursor: query.cursor,
    limit: query.limit,
    id: (row) => row.id,
    sort: { kind: "number", value: (row) => row.position },
  });
  return ok(c, {
    locations: page.items.map((row): z.infer<typeof InventoryLocationResource> => ({
      id: row.id,
      name: row.name,
      code: row.code,
      kind: row.kind,
      isDefault: row.isDefault,
      status: row.status,
      position: row.position,
      revision: row.version,
      address: {
        name: null,
        phone: details ? row.phone ?? null : null,
        company: null,
        line1: details ? row.addressLine1 ?? null : null,
        line2: details ? row.addressLine2 ?? null : null,
        dependentLocality: null,
        locality: details ? row.city ?? null : null,
        adminArea: null,
        postalCode: details ? row.postalCode ?? null : null,
        countryCode: row.countryCode,
        placeIds: { city: null, zone: null, area: null },
      },
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
    })),
    nextCursor: page.nextCursor,
  });
});

// ─── Products and variants ───────────────────────────────────────────────────

const productsQuery = z.object({
  ...pageQuery,
  status: z.enum(["active", "draft", "trashed"]).optional().openapi({ description: "Omit for active and draft products." }),
  ids: listIdsQuery,
  sku: z.string().trim().min(1).max(100).optional().openapi({ description: "The product with this SKU (any case)." }),
  barcode: z.string().trim().min(1).max(50).optional().openapi({ description: "The product with a SKU of this barcode (any case)." }),
  categoryId: z.string().min(1).max(180).optional(),
  brandId: z.string().min(1).max(128).optional(),
});

app.openapi(createRoute({
  operationId: "dashboard.resources.products.list",
  method: "get",
  path: "/products",
  tags: ["App API - Products"],
  summary: "List products, least recently updated first",
  description: "Products with their live SKUs as webhooks carry them (ProductResource), prices in integer minor units of `currency`, in (updatedAt, id) order. Look one up by sku or barcode.",
  request: { query: productsQuery },
  responses: {
    200: { description: "A page of products", content: { "application/json": { schema: successEnvelope(z.object({ products: z.array(ProductResource), nextCursor: nextCursorSchema })) } } },
    ...readResponses,
  },
}), async (c) => {
  const query = c.req.valid("query");
  const db = c.get("db");
  const where: SQL[] = [];
  if (query.status === "trashed") where.push(trashFilter(products.deletedAt, true, query.ids !== undefined));
  else {
    where.push(trashFilter(products.deletedAt, false, query.ids !== undefined));
    if (query.status) where.push(eq(products.isActive, query.status === "active"));
  }
  if (query.updatedSince) where.push(gte(sql`${products.updatedAt}`, seconds(query.updatedSince)));
  const productIds = idsCondition(products.id, query.ids);
  if (productIds) where.push(productIds);
  if (query.categoryId) where.push(eq(products.categoryId, query.categoryId));
  if (query.brandId) where.push(eq(products.brandId, query.brandId));
  if (query.sku) {
    where.push(inArray(products.id, db.select({ id: productVariants.productId }).from(productVariants)
      .where(sql`lower(trim(${productVariants.sku})) = ${query.sku.toLowerCase()}`)));
  }
  if (query.barcode) {
    where.push(inArray(products.id, db.select({ id: productVariants.productId }).from(productVariants)
      .where(and(
        sql`lower(trim(${productVariants.barcode})) = ${query.barcode.toLowerCase()}`,
        sql`${productVariants.barcode} IS NOT NULL AND trim(${productVariants.barcode}) <> ''`,
      ))));
  }
  const order = UPDATED_ORDER(products.updatedAt, products.id);
  const page = await resourcePage({
    order,
    cursor: query.cursor,
    limit: query.limit,
    where,
    ids: (condition, limit) => db.select({ id: products.id }).from(products).where(condition).orderBy(...keysetOrderBy(order)).limit(limit).all(),
    load: (ids) => readProductRepresentations(db, ids),
  });
  return ok(c, { products: page.items, nextCursor: page.nextCursor });
});

app.openapi(createRoute({
  operationId: "dashboard.resources.products.get",
  method: "get",
  path: "/products/{id}",
  tags: ["App API - Products"],
  summary: "Get a product",
  description: "The product with its live SKUs as webhooks carry it; prices in integer minor units of `currency`.",
  request: { params: idParam },
  responses: {
    200: { description: "The product", content: { "application/json": { schema: successEnvelope(z.object({ product: ProductResource })) } } },
    ...readResponses,
  },
}), async (c) => {
  const [product] = await readProductRepresentations(c.get("db"), [c.req.valid("param").id]);
  if (!product) throw new NotFoundError("Product not found");
  return ok(c, { product });
});

app.openapi(createRoute({
  operationId: "dashboard.resources.variants.get",
  method: "get",
  path: "/variants/{id}",
  tags: ["App API - Products"],
  summary: "Get a SKU's stock",
  description: "The SKU's on-hand units in total and per location, as `variant.inventory_changed` carries it.",
  request: { params: idParam },
  responses: {
    200: { description: "The SKU", content: { "application/json": { schema: successEnvelope(z.object({ variant: VariantResource })) } } },
    ...readResponses,
  },
}), async (c) => {
  const variant = await readVariantRepresentation(c.get("db"), c.req.valid("param").id);
  if (!variant) throw new NotFoundError("Variant not found");
  return ok(c, { variant });
});

/** SKUs one lookup reads: one bound list within D1's 100 parameters. */
const VARIANT_LOOKUP_MAX = 90;

const variantLookupBody = z.object({
  skus: z.array(z.string().trim().min(1).max(100)).min(1).max(VARIANT_LOOKUP_MAX).optional()
    .openapi({ description: "SKU codes, any case. Send skus or barcodes." }),
  barcodes: z.array(z.string().trim().min(1).max(50)).min(1).max(VARIANT_LOOKUP_MAX).optional()
    .openapi({ description: "Barcodes (EAN, UPC, GTIN or the store's own), any case. Send skus or barcodes." }),
}).strict().refine((body) => (body.skus === undefined) !== (body.barcodes === undefined), "Send skus or barcodes, not both.");

app.openapi(createRoute({
  operationId: "dashboard.resources.variants.lookup",
  method: "post",
  path: "/variants/lookup",
  tags: ["App API - Products"],
  summary: "Find SKUs by their codes or barcodes",
  description: "Up to 90 SKU codes or barcodes (any case) in one read: each found SKU's stock in total and per location with its stockVersion, in the order asked; codes that match nothing are left out. A retired SKU is found too (`retiredAt`). A read: nothing changes.",
  request: {
    body: {
      required: true,
      content: { "application/json": { schema: variantLookupBody } },
    },
  },
  responses: {
    200: { description: "The SKUs found", content: { "application/json": { schema: successEnvelope(z.object({ variants: z.array(VariantResource) })) } } },
    ...readResponses,
  },
}), async (c) => {
  const { skus, barcodes } = c.req.valid("json");
  return ok(c, { variants: await readVariantRepresentations(c.get("db"), skus ? { skus } : { barcodes: barcodes! }) });
});

// ─── Customers ───────────────────────────────────────────────────────────────

const customersQuery = z.object({
  ...pageQuery,
  email: z.string().trim().email().max(254).optional()
    .openapi({ description: "The customer's email, matched whole. Needs read_customer_emails." }),
  phone: z.string().trim().regex(/^\+[1-9]\d{6,14}$/u, "Use the E.164 number, such as +8801712345678.").optional()
    .openapi({ description: "The customer's phone in E.164, matched whole. Needs read_customer_phones." }),
  ids: listIdsQuery,
  tag: z.string().trim().min(1).max(40).optional().openapi({ description: "Customers with this tag (any case)." }),
  trashed: z.enum(["true", "false"]).optional().openapi({ description: "true lists trashed and merged customers instead." }),
});

app.openapi(createRoute({
  operationId: "dashboard.resources.customers.list",
  method: "get",
  path: "/customers",
  tags: ["App API - Customers"],
  summary: "List customers, least recently updated first",
  description: "Customers as webhooks carry them (CustomerResource), in (updatedAt, id) order. Contact fields read null and contact filters are refused without the matching read_customer_* scope.",
  request: { query: customersQuery },
  responses: {
    200: { description: "A page of customers", content: { "application/json": { schema: successEnvelope(z.object({ customers: z.array(CustomerResource), nextCursor: nextCursorSchema })) } } },
    ...readResponses,
  },
}), async (c) => {
  const query = c.req.valid("query");
  if (query.email) assertContactFilterAllowed(c, "email", "email");
  if (query.phone) assertContactFilterAllowed(c, "phone", "phone");
  const db = c.get("db");
  const where: SQL[] = [trashFilter(customers.deletedAt, query.trashed === "true", query.ids !== undefined)];
  if (query.updatedSince) where.push(gte(sql`${customers.updatedAt}`, seconds(query.updatedSince)));
  if (query.email) where.push(inArray(customers.email, [...new Set([query.email, query.email.toLowerCase()])]));
  if (query.phone) where.push(sql`${customers.phone} = ${query.phone}`);
  const customerIds = idsCondition(customers.id, query.ids);
  if (customerIds) where.push(customerIds);
  if (query.tag) {
    where.push(inArray(customers.id, db.select({ id: customerTagLinks.customerId }).from(customerTagLinks)
      .where(eq(customerTagLinks.tag, query.tag.toLowerCase().replace(/\s+/gu, " ")))));
  }
  const order = UPDATED_ORDER(customers.updatedAt, customers.id);
  const page = await resourcePage({
    order,
    cursor: query.cursor,
    limit: query.limit,
    where,
    ids: (condition, limit) => db.select({ id: customers.id }).from(customers).where(condition).orderBy(...keysetOrderBy(order)).limit(limit).all(),
    load: (ids) => readCustomerRepresentations(db, ids),
  });
  return ok(c, { customers: page.items, nextCursor: page.nextCursor });
});

app.openapi(createRoute({
  operationId: "dashboard.resources.customers.get",
  method: "get",
  path: "/customers/{id}",
  tags: ["App API - Customers"],
  summary: "Get a customer",
  description: "The customer as webhooks carry it, with tags and marketing consent. Contact fields read null without the matching read_customer_* scope.",
  request: { params: idParam },
  responses: {
    200: { description: "The customer", content: { "application/json": { schema: successEnvelope(z.object({ customer: CustomerResource })) } } },
    ...readResponses,
  },
}), async (c) => {
  const [customer] = await readCustomerRepresentations(c.get("db"), [c.req.valid("param").id]);
  if (!customer) throw new NotFoundError("Customer not found");
  return ok(c, { customer });
});

// ─── Price lists ─────────────────────────────────────────────────────────────
// A market's, a segment's or a sale's fixed prices (docs/MARKETS-DESIGN.md
// D5): the same core writes as the dashboard's editor, in minor units of the
// list's currency.

const PriceListResource = z.object({
  id: z.string(),
  name: z.string(),
  description: z.string().nullable(),
  kind: z.enum(PRICE_LIST_KINDS),
  marketId: z.string(),
  segmentId: z.string().nullable(),
  status: z.enum(["draft", "active"]),
  state: z.enum(["draft", "scheduled", "active", "expired"]).openapi({ description: "What the list does now: its status read with its schedule." }),
  startsAt: z.string().nullable().openapi({ format: "date-time" }),
  endsAt: z.string().nullable().openapi({ format: "date-time" }),
  priority: z.number().int(),
  revision: z.number().int().positive(),
  priceCount: z.number().int().min(0),
  variantCount: z.number().int().min(0),
  /** The market's currency: every price of the list is in it. */
  currency: z.string().length(3),
  priceIncrementMinor: z.number().int().positive().openapi({ description: "Every price is a multiple of this, in minor units of `currency`." }),
  createdAt: z.string().openapi({ format: "date-time" }),
  updatedAt: z.string().openapi({ format: "date-time" }),
}).openapi("PriceListResource");

function priceListResource(record: PriceListRecord): z.infer<typeof PriceListResource> {
  return {
    id: record.id,
    name: record.name,
    description: record.description,
    kind: record.kind,
    marketId: record.marketId,
    segmentId: record.segmentId,
    status: record.status,
    state: record.state,
    startsAt: record.startsAt?.toISOString() ?? null,
    endsAt: record.endsAt?.toISOString() ?? null,
    priority: record.priority,
    revision: record.revision,
    priceCount: record.priceCount,
    variantCount: record.variantCount,
    currency: record.currencyCode,
    priceIncrementMinor: record.priceIncrementMinor,
    createdAt: record.createdAt.toISOString(),
    updatedAt: record.updatedAt.toISOString(),
  };
}

const priceListEnvelope = successEnvelope(z.object({ priceList: PriceListResource }));
const priceListId = z.object({ id: z.string().min(1).max(64) });
const writeResponses = { ...errorResponses, 409: conflictResponse };

app.openapi(createRoute({
  operationId: "dashboard.resources.price_lists.list",
  method: "get",
  path: "/price-lists",
  tags: ["App API - Products"],
  summary: "List price lists, by name",
  description: "Every price list (a store keeps at most 100) with its market, segment, schedule state and how many SKUs it prices. `marketId` narrows to one market.",
  request: { query: z.object({ ...boundedPageQuery(MAX_PRICE_LISTS), marketId: z.string().min(1).max(64).optional() }) },
  responses: {
    200: { description: "Price lists", content: { "application/json": { schema: successEnvelope(z.object({ priceLists: z.array(PriceListResource), nextCursor: nextCursorSchema })) } } },
    ...readResponses,
  },
}), async (c) => {
  const { marketId, cursor, limit } = c.req.valid("query");
  // By name then id, compared as the cursor compares them.
  const lists = (await listPriceLists(c.get("db"), { marketId }))
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const page = boundedPage(lists, { name: "price_lists", cursor, limit, id: (list) => list.id, sort: { kind: "text", value: (list) => list.name } });
  return ok(c, { priceLists: page.items.map(priceListResource), nextCursor: page.nextCursor });
});

app.openapi(createRoute({
  operationId: "dashboard.resources.price_lists.get",
  method: "get",
  path: "/price-lists/{id}",
  tags: ["App API - Products"],
  summary: "Get a price list",
  request: { params: priceListId },
  responses: {
    200: { description: "The price list", content: { "application/json": { schema: priceListEnvelope } } },
    ...readResponses,
  },
}), async (c) => ok(c, { priceList: priceListResource(await getPriceList(c.get("db"), c.req.valid("param").id)) }));

app.openapi(createRoute({
  operationId: "dashboard.resources.price_lists.create",
  method: "post",
  path: "/price-lists",
  tags: ["App API - Products"],
  summary: "Create a price list",
  description: "A market list prices a non-backup market for every buyer; a sale list does too, between its start and end, only when it lowers the eligible price; an override list deliberately replaces other list prices; a segment list prices the signed-in members of one customer segment in a market. A new list is a draft until set active.",
  request: { body: { required: true, content: { "application/json": { schema: createPriceListSchema } } } },
  responses: {
    201: { description: "The new price list", content: { "application/json": { schema: priceListEnvelope } } },
    ...writeResponses,
  },
}), async (c) => {
  const { startsAt, endsAt, ...input } = c.req.valid("json");
  const priceList = await createPriceList(c.get("db"), {
    ...input,
    startsAt: scheduleInstant(startsAt) ?? null,
    endsAt: scheduleInstant(endsAt) ?? null,
  });
  return created(c, { priceList: priceListResource(priceList) });
});

app.openapi(createRoute({
  operationId: "dashboard.resources.price_lists.update",
  method: "patch",
  path: "/price-lists/{id}",
  tags: ["App API - Products"],
  summary: "Edit a price list under the revision you read",
  description: "Fields left out keep their value. `status: active` starts pricing (within its schedule); `draft` stops it. A stale expectedRevision is refused with 409.",
  request: { params: priceListId, body: { required: true, content: { "application/json": { schema: updatePriceListSchema } } } },
  responses: {
    200: { description: "The saved price list", content: { "application/json": { schema: priceListEnvelope } } },
    ...writeResponses,
  },
}), async (c) => {
  const { startsAt, endsAt, ...update } = c.req.valid("json");
  const priceList = await updatePriceList(c.get("db"), c.req.valid("param").id, {
    ...update,
    startsAt: scheduleInstant(startsAt),
    endsAt: scheduleInstant(endsAt),
  });
  return ok(c, { priceList: priceListResource(priceList) });
});

app.openapi(createRoute({
  operationId: "dashboard.resources.price_lists.delete",
  method: "delete",
  path: "/price-lists/{id}",
  tags: ["App API - Products"],
  summary: "Delete a price list and its prices",
  description: "Orders keep the prices they were placed at; the list's SKUs price by the next rule (another list, FX or the product price).",
  request: { params: priceListId, query: z.object({ expectedRevision: z.coerce.number().int().positive() }) },
  responses: {
    200: { description: "Deleted", content: { "application/json": { schema: successEnvelope(z.object({ id: z.string(), deleted: z.literal(true) })) } } },
    ...writeResponses,
  },
}), async (c) => {
  const { id } = c.req.valid("param");
  await deletePriceList(c.get("db"), id, c.req.valid("query").expectedRevision);
  return ok(c, { id, deleted: true as const });
});

const PriceListSku = z.object({
  variantId: z.string(),
  productId: z.string(),
  sku: z.string(),
  /** The store currency: the SKU's own price is in it. */
  baseCurrency: z.string().length(3),
  basePriceMinor: minorMoney(z.number().int()).openapi({ description: "The SKU's own product price, in minor units of `baseCurrency`." }),
  prices: z.array(z.object({
    currency: z.string().length(3),
    amountMinor: minorMoney(z.number().int(), "named"),
    compareAtMinor: minorMoney(z.number().int(), "named").nullable(),
    minQuantity: z.number().int(),
  })),
}).openapi("PriceListSku");

app.openapi(createRoute({
  operationId: "dashboard.resources.price_lists.prices_list",
  method: "get",
  path: "/price-lists/{id}/prices",
  tags: ["App API - Products"],
  summary: "One page of a price list's SKUs and their prices",
  description: "By product name then SKU, in minor units; follow nextCursor. `search` matches the product name or the SKU code.",
  request: {
    params: priceListId,
    query: z.object({
      cursor: pageQuery.cursor,
      limit: z.coerce.number().int().min(1).max(100).default(50),
      search: z.string().trim().max(120).optional(),
    }),
  },
  responses: {
    200: {
      description: "The page",
      content: { "application/json": { schema: successEnvelope(z.object({ prices: z.array(PriceListSku), nextCursor: nextCursorSchema })) } },
    },
    ...readResponses,
  },
}), async (c) => {
  const db = c.get("db");
  const { id } = c.req.valid("param");
  const query = c.req.valid("query");
  const after = query.cursor ? readListCursor(query.cursor, PRICE_LIST_CURSOR) : null;
  const [, page, store] = await Promise.all([
    getPriceList(db, id),
    listPriceListVariantsAfter(db, id, {
      limit: query.limit,
      search: query.search,
      after: after ? { productName: String(after.values[0]), variantId: after.id } : null,
    }),
    readStoreCurrency(db),
  ]);
  return ok(c, {
    nextCursor: page.next
      ? encodeListCursorOrNull({ sort: PRICE_LIST_CURSOR.sort, direction: "asc", values: [page.next.productName], id: page.next.variantId })
      : null,
    prices: page.items.map((item) => ({
      variantId: item.variantId,
      productId: item.productId,
      sku: item.sku,
      baseCurrency: store.code,
      basePriceMinor: item.basePriceMinor,
      prices: item.prices.map((price) => ({
        currency: price.currencyCode,
        amountMinor: price.amountMinor,
        compareAtMinor: price.compareAtMinor,
        minQuantity: price.minQuantity,
      })),
    })),
  });
});

/** A price list page's cursor: the last SKU's product name and id. */
const PRICE_LIST_CURSOR: ListCursorShape = { sort: "productName", direction: "asc", kinds: ["text"] };

const priceTierMinor = z.object({
  amountMinor: minorMoney(z.number().int().positive().max(MAX_MINOR_AMOUNT), "market").openapi({ description: "The price of one unit, in minor units of the list's currency, at its price increment." }),
  compareAtMinor: minorMoney(z.number().int().positive().max(MAX_MINOR_AMOUNT), "market").nullable().optional().openapi({ description: "The struck-through price, above the amount; null for none." }),
  minQuantity: z.number().int().min(1).max(PRICE_LIST_MIN_QUANTITY_MAX).default(1).openapi({ description: "1 is the list's price; a larger value is a quantity break from that many units." }),
});

app.openapi(createRoute({
  operationId: "dashboard.resources.price_lists.prices_set",
  method: "put",
  path: "/price-lists/{id}/prices",
  tags: ["App API - Products"],
  summary: "Set or remove SKU prices of a price list",
  description: "`set` replaces each named SKU's prices (its price for one unit and up to four quantity breaks); `remove` takes SKUs out. At most 100 SKUs per save. Amounts are minor units of the list's currency at its price increment; a stale expectedRevision is refused with 409.",
  request: {
    params: priceListId,
    body: {
      required: true,
      content: {
        "application/json": {
          schema: z.object({
            expectedRevision: z.number().int().positive(),
            set: z.array(z.object({
              variantId: z.string().min(1).max(180),
              prices: z.array(priceTierMinor).min(1).max(MAX_PRICE_LIST_QUANTITY_BREAKS),
            })).max(PRICE_LIST_WRITE_MAX_VARIANTS).default([]).openapi({ description: "Each SKU's whole set of prices (it replaces what the SKU had in the list)." }),
            remove: z.array(z.string().min(1).max(180)).max(PRICE_LIST_WRITE_MAX_VARIANTS).default([]).openapi({ description: "SKUs to take out of the list." }),
          }).strict(),
        },
      },
    },
  },
  responses: {
    200: { description: "The saved price list", content: { "application/json": { schema: priceListEnvelope } } },
    ...writeResponses,
  },
}), async (c) => {
  const db = c.get("db");
  const { id } = c.req.valid("param");
  const body = c.req.valid("json");
  const places = getDecimalPlaces((await getPriceList(db, id)).currencyCode);
  // The core takes the editor's major units; the conversion is exact for every safe minor amount.
  const priceList = await setPriceListPrices(db, id, {
    expectedRevision: body.expectedRevision,
    remove: body.remove,
    set: body.set.map((entry) => ({
      variantId: entry.variantId,
      prices: entry.prices.map((price) => ({
        amount: fromMinor(price.amountMinor, places),
        compareAt: price.compareAtMinor == null ? price.compareAtMinor : fromMinor(price.compareAtMinor, places),
        minQuantity: price.minQuantity,
      })),
    })),
  });
  return ok(c, { priceList: priceListResource(priceList) });
});

export { app as adminResourceRoutes };
