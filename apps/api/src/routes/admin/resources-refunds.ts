// Refunds in the stable app API (operation-registry/README.md), mounted at
// /admin/resources: the dashboard's refund command (orders-refund.ts,
// `executeOrderRefund`) in integer minor units of the order's currency, with
// the order lines it is for. A refund is a record (`order_refunds`, 0172):
// `refund.created` when it is claimed and `refund.updated` when it settles,
// both carrying its lines, so a marketplace splitter or a subscription app
// knows whose lines the money was for. An app needs the Sensitive
// `write_refunds`; the money goes back through the payments it came from
// (or one store-credit gift card), never anywhere the app names.
import { z } from "@hono/zod-openapi";
import { createRoute } from "../../openapi/route";
import { adminRouter } from "./admin-router";
import { orders } from "@scalius/database/schema";
import { eq } from "drizzle-orm";
import { created, ok } from "../../utils/api-response";
import { NotFoundError } from "../../utils/api-error";
import { errorResponses, successEnvelope } from "../../schemas/responses";
import { readOrderRefundRepresentations, readRefundRepresentation } from "../../events/representations";
import { executeOrderRefund } from "./orders-refund";
import { boundedPage, boundedPageQuery, nextCursorSchema } from "../../utils/bounded-page";
import { APP_REFUND, RefundResource } from "../../openapi/operation-registry/operations/refunds";
import { validatedRequest } from "../../openapi/operation-registry/define";
import { PERMISSIONS } from "@scalius/core/auth/rbac/permissions";

/** An order's refunds per page (and by default): an order's refunds are few. */
const REFUNDS_PAGE_BOUND = 100;

const app = adminRouter();

app.use("*", async (c, next) => {
  await next();
  c.header("Cache-Control", "private, no-store");
});

const idParam = z.object({ id: z.string().min(1).max(128) });
const readResponses = { 400: errorResponses[400], 401: errorResponses[401], 403: errorResponses[403], 404: errorResponses[404], 429: errorResponses[429], 500: errorResponses[500] };

app.openapi(APP_REFUND.route, async (c) => {
  const { result } = await executeOrderRefund(c, await APP_REFUND.input(c, c.get("db"), validatedRequest(c)));
  const refund = result.orderRefundId ? await readRefundRepresentation(c.get("db"), result.orderRefundId) : null;
  if (!refund) throw new NotFoundError("Refund not found");
  return created(c, { refund });
});

app.openapi(createRoute({
  operationId: "dashboard.resources.refunds.list",
  permission: PERMISSIONS.ORDERS_VIEW,
  // Refunds (routes/admin/resources-refunds.ts): the dashboard refund command
  // in minor units with the order lines it is for; claimed before any
  // provider call, one refund per required Idempotency-Key.
  when: "Use when reading an order's refunds with their lines and status in minor units.",
  method: "get",
  path: "/orders/{id}/refunds",
  tags: ["App API - Orders"],
  summary: "List an order's refunds",
  description: "Every refund made on the order with a refund command, oldest first: its money in integer minor units of `currency`, its status, the order lines it is for and the refund payments it became.",
  request: { params: idParam, query: z.object(boundedPageQuery(REFUNDS_PAGE_BOUND)) },
  responses: {
    200: { description: "The refunds", content: { "application/json": { schema: successEnvelope(z.object({ refunds: z.array(RefundResource), nextCursor: nextCursorSchema })) } } },
    ...readResponses,
  },
}), async (c) => {
  const orderId = c.req.valid("param").id;
  const db = c.get("db");
  const order = await db.select({ id: orders.id }).from(orders).where(eq(orders.id, orderId)).get();
  if (!order) throw new NotFoundError("Order not found");
  const query = c.req.valid("query");
  const page = boundedPage(await readOrderRefundRepresentations(db, orderId), {
    name: "refunds",
    cursor: query.cursor,
    limit: query.limit,
    id: (refund) => refund.id,
    sort: { kind: "text", value: (refund) => refund.createdAt },
  });
  return ok(c, { refunds: page.items, nextCursor: page.nextCursor });
});

export { app as adminResourceRefundRoutes };
