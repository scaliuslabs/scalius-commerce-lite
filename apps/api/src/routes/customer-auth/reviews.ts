// Signed-in buyer review routes (Wave B design §7.1): the account's lines to
// review and its reviews, submit, and edit or withdraw. Mounted by ./index.ts.
// Only lines of orders the account owns; every write passes both limiters.
import { OpenAPIHono, z } from "@hono/zod-openapi";
import { createRoute } from "../../openapi/route";
import type { Context } from "hono";
import { readBuyerProductReviewState, type ReviewBuyer } from "@scalius/core/modules/reviews";
import { created, ok } from "../../utils/api-response";
import {
  conflictResponse,
  errorResponses,
  jsonBody,
  jsonResponse,
  serviceUnavailableResponse,
  successEnvelope,
} from "../../schemas/responses";
import {
  buyerProductReviewStateSchema,
  buyerReviewsResponseSchema,
  editReviewBodySchema,
  reviewWriteResponseSchema,
  submitReviewBodySchema,
} from "../../schemas/reviews";
import { patchBuyerReview, readBuyerReviewsResponse, submitBuyerReview } from "../shared/review-http";
import { UnauthorizedError } from "../../utils/api-error";
import { requireCustomerSession, setPrivateNoStoreHeaders } from "./shared";

const NOT_FOR_AGENTS = "A review is the buyer's own words about a delivered order line, written from the hosted account or receipt page; agents never read the buyer's review list or write, edit or withdraw a review.";

const app = new OpenAPIHono<{ Bindings: Env }>();

const writeResponses = { ...errorResponses, 409: conflictResponse, 503: serviceUnavailableResponse };
const writeEnvelope = successEnvelope(reviewWriteResponseSchema);

async function customerBuyer(c: Context<{ Bindings: Env }>): Promise<ReviewBuyer> {
  const { session } = await requireCustomerSession(c);
  if (!session.customerId) throw new UnauthorizedError("Customer profile is incomplete. Please log in again.");
  return { kind: "customer", customerId: session.customerId };
}

app.openapi(createRoute({
  agent: { exposure: "excluded", principals: ["customer"], sensitive: true, reason: NOT_FOR_AGENTS },
  method: "get",
  path: "/reviews",
  tags: ["Customer Auth"],
  summary: "The account's delivered items waiting for a review, and its reviews",
  responses: { 200: jsonResponse("Reviews", successEnvelope(buyerReviewsResponseSchema)), ...errorResponses },
}), async (c) => {
  setPrivateNoStoreHeaders(c);
  return ok(c, await readBuyerReviewsResponse(c, await customerBuyer(c)));
});

app.openapi(createRoute({
  agent: { exposure: "excluded", principals: ["customer"], sensitive: true, reason: NOT_FOR_AGENTS },
  method: "get",
  path: "/reviews/products/{productId}",
  tags: ["Customer Auth"],
  summary: "Whether the account can review this product, and its review when it has one (product page call to action)",
  request: { params: z.object({ productId: z.string().trim().min(1).max(128) }) },
  responses: { 200: jsonResponse("Review state", successEnvelope(buyerProductReviewStateSchema)), ...errorResponses },
}), async (c) => {
  setPrivateNoStoreHeaders(c);
  const buyer = await customerBuyer(c);
  return ok(c, await readBuyerProductReviewState(c.get("db"), buyer, c.req.valid("param").productId));
});

app.openapi(createRoute({
  agent: { exposure: "excluded", principals: ["customer"], sensitive: true, reason: NOT_FOR_AGENTS, idempotency: "required" },
  method: "post",
  path: "/reviews",
  tags: ["Customer Auth"],
  summary: "Review a delivered item (one review per product; a repeat purchase edits it)",
  request: { body: jsonBody(submitReviewBodySchema) },
  responses: {
    200: jsonResponse("This line already had its review (idempotent retry)", writeEnvelope),
    201: jsonResponse("Review submitted", writeEnvelope),
    ...writeResponses,
  },
}), async (c) => {
  setPrivateNoStoreHeaders(c);
  const result = await submitBuyerReview(c, await customerBuyer(c), c.req.valid("json"));
  return result.created ? created(c, result) : ok(c, result);
});

app.openapi(createRoute({
  agent: { exposure: "excluded", principals: ["customer"], sensitive: true, reason: NOT_FOR_AGENTS, revision: "required" },
  method: "patch",
  path: "/reviews/{id}",
  tags: ["Customer Auth"],
  summary: "Edit or withdraw one of the account's reviews (guarded by its version)",
  request: { params: z.object({ id: z.string().trim().min(1).max(80) }), body: jsonBody(editReviewBodySchema) },
  responses: { 200: jsonResponse("The review", writeEnvelope), ...writeResponses },
}), async (c) => {
  setPrivateNoStoreHeaders(c);
  return ok(c, await patchBuyerReview(c, await customerBuyer(c), c.req.valid("param").id, c.req.valid("json")));
});

export { app as customerReviewRoutes };
