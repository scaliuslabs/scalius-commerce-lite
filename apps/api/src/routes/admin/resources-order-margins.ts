// What each order earned, in the stable app API (`order_margins.list`,
// operation-registry/README.md), mounted at /admin/resources: for an accounts
// app. The figures are the Profit by product report's (core analytics/reports/order-margins.ts).
// Costs are the merchant's: it needs "View product costs" beside the orders
// (an app: read_orders and read_product_costs), and no event carries them.
import { z } from "@hono/zod-openapi";
import { gte, isNull, sql, type SQL } from "drizzle-orm";
import { orders } from "@scalius/database/schema";
import { ORDER_MARGINS_ORDER, orderMarginsSettled, readOrderMargins } from "@scalius/core/modules/analytics";
import { keysetCondition } from "@scalius/core/utils/keyset";
import { PERMISSIONS } from "@scalius/core/auth/rbac/permissions";
import { createRoute } from "../../openapi/route";
import { adminRouter } from "./admin-router";
import { jsonResponse, successEnvelope } from "../../schemas/responses";
import { isoTimestampSchema, nullableIsoTimestampSchema } from "../../schemas/timestamps";
import { nextCursorSchema } from "../../utils/bounded-page";
import { ok } from "../../utils/api-response";
import { epochSeconds, keysetRowsPage, resourcePageQueryWith, updatedSeconds } from "../../utils/resource-page";
import { inJsonArray } from "@scalius/core/utils/in-json-array";

const app = adminRouter();
const ORDERS_PER_PAGE = 50;

const minor = (description: string) => z.number().int().openapi({ description });

const OrderMarginResource = z.object({
  orderId: z.string(),
  orderNumber: z.number().int().nullable(),
  placedAt: nullableIsoTimestampSchema.openapi({ description: "When it was placed; null while it waits for its first payment, or when the store does not know." }),
  updatedAt: isoTimestampSchema,
  counted: z.boolean().openapi({ description: "False for an unfinished or cancelled order: it sold nothing, so its sales, costs and units are 0 and it has no lines. What a courier or a payment provider charged for it all the same is still said." }),
  currency: z.string().openapi({ description: "The store's currency when the order was placed: every amount here is in it. An order in another currency is converted at the rate its checkout locked." }),
  netSalesMinor: minor("The goods after discounts, returned goods and money given back; without tax. Money given back that names no item is taken off here and off no line, so the lines may add up to more."),
  shippingMinor: minor("The delivery charge the buyer paid, less what was given back of it; without tax."),
  chargesMinor: minor("What apps charged beside goods and delivery (a fee for cash on delivery, a gift box), less what was given back of it; without tax."),
  taxMinor: minor("The tax of what was kept."),
  revenueMinor: minor("All the order brought in, without tax: goods, delivery and the apps' charges, after discounts, returned goods and money given back. Work out a profit from this, never from its parts: a later version may add to them. 0 for an order that is not `counted`."),
  costMinor: minor("What the kept units cost, as each item's cost stood when it was sold: only the units with a known cost (`unitsCosted`)."),
  unitsKept: z.number().int().openapi({ description: "Units that cost the store something. A sold unit does unless it is back on the shelf, or never left: one that came back damaged, or was refunded and never sent back, still counts, and so does one still to be sent." }),
  unitsCosted: z.number().int().openapi({ description: "Those of `unitsKept` whose cost was known when they were sold. Fewer than `unitsKept`: `costMinor` is not the whole cost." }),
  courierChargeMinor: z.number().int().nullable().openapi({ description: "What couriers charged for the order's parcels, as they answered the bookings, with what they keep for collecting cash when they say so. Null: some parcel left whose charge nobody said (the store's own rider, a courier that names none). 0: no parcel left, or they were free. A booking that was refused or cancelled counts as no parcel." }),
  paymentFeesMinor: z.number().int().nullable().openapi({ description: "What payment providers kept of the order's payments. Null: a provider took money and has not said its fee, or said it in a currency with no known rate. 0: nothing went through a provider (cash, a payment recorded by hand, a gift card, nothing paid yet), or it was free. The fee of a disputed payment is not in it, as it is not in the store's own profit report." }),
  lines: z.array(z.object({
    orderItemId: z.string(),
    productId: z.string(),
    variantId: z.string().nullable(),
    quantity: z.number().int(),
    returnedQuantity: z.number().int().openapi({ description: "Units whose sale was taken back: those of accepted returns; all of them once the whole order was returned or refunded." }),
    unitsKept: z.number().int().openapi({ description: "The line's part of the order's `unitsKept`: a sold unit counts unless it is back on the shelf, or never left. The line cost `unitCostMinor` times this." }),
    netSalesMinor: minor("The line after its discount and its returned units; without tax."),
    unitCostMinor: z.number().int().nullable().openapi({ description: "What one unit cost when it was sold; null when the item had no cost then." }),
  })).openapi({ description: "The goods and services sold. A gift card is no sale until it is spent, so its line is not here." }),
}).openapi("OrderMarginResource");

app.openapi(createRoute({
  operationId: "dashboard.resources.order_margins.list",
  permission: { allOf: [PERMISSIONS.ORDERS_VIEW, PERMISSIONS.PRODUCTS_VIEW_COSTS] },
  when: "Use when an accounts app or a sync reads what each order earned: its net sales, product costs, courier charges and payment fees.",
  method: "get",
  path: "/order-margins",
  tags: ["App API - Orders"],
  summary: "List what each order earned, least recently updated first",
  description: "Sales, costs, courier charges and payment fees of each order (OrderMarginResource) in the store's currency, by the rules of the store's own Profit by product report, in (updatedAt, id) order. Start a sync with updatedSince, follow nextCursor, and keep the last `updatedAt` you saw for the next one: whatever changes an order's figures moves its `updatedAt`. An order that changed within the last few seconds is left for the next read, so that none is missed; `ids` reads it at once. A checkout that ended unpaid was never an order and is not listed. It carries no buyer data.",
  request: {
    query: z.object({
      ...resourcePageQueryWith(ORDERS_PER_PAGE, ORDERS_PER_PAGE),
      ids: z.string().trim().min(1).max(ORDERS_PER_PAGE * 129)
        .refine((value) => { const ids = idsOf(value); return ids.length > 0 && ids.length <= ORDERS_PER_PAGE && ids.every((id) => id.length <= 128); }, { message: `Send 1 to ${ORDERS_PER_PAGE} comma-separated ids, each 1 to 128 characters.` })
        .optional()
        .openapi({ description: `Only these orders: up to ${ORDERS_PER_PAGE} comma-separated ids. Ids that match nothing are left out.` }),
    }),
  },
  responses: { 200: jsonResponse("A page of order margins", successEnvelope(z.object({ margins: z.array(OrderMarginResource), nextCursor: nextCursorSchema }))) },
}), async (c) => {
  const query = c.req.valid("query");
  const where: SQL[] = [];
  if (query.ids === undefined) where.push(isNull(orders.deletedAt), orderMarginsSettled());
  // Beside named rows `+deleted_at` keeps the planner on the ids (resources.ts trashFilter).
  else where.push(inJsonArray(orders.id, idsOf(query.ids)), sql`+${orders.deletedAt} IS NULL`);
  if (query.updatedSince) where.push(gte(sql`${orders.updatedAt}`, epochSeconds(query.updatedSince)));
  const page = await keysetRowsPage({
    shape: { sort: "updatedAt", direction: "asc", kinds: ["number"] },
    after: (cursor) => keysetCondition(ORDER_MARGINS_ORDER, cursor),
    cursor: query.cursor,
    limit: query.limit,
    where,
    rows: (condition, limit) => readOrderMargins(c.get("db"), condition, limit),
    load: (margins) => margins,
    position: (margin) => ({ values: [updatedSeconds(margin.updatedAt)], id: margin.orderId }),
    key: { row: (margin) => margin.orderId, item: (margin) => margin.orderId },
  });
  return ok(c, { margins: page.items, nextCursor: page.nextCursor });
});

function idsOf(value: string): string[] {
  return [...new Set(value.split(",").map((part) => part.trim()).filter(Boolean))];
}

export { app as adminResourceOrderMarginRoutes };
