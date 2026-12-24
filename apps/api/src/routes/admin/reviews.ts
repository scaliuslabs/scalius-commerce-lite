// Dashboard review moderation routes, mounted at /admin/reviews (admin catalog
// family; Wave B design §7.2).
// Staff never author
// or edit buyer text: the only writes are status, reason, reply, settings and
// opening a private thread with the reviewer. Database triggers advance
// dependencies when a write changes what buyers see.
import { z } from "@hono/zod-openapi";
import { createRoute } from "../../openapi/route";
import { adminRouter } from "./admin-router";
import type { Context } from "hono";
import {
  getAdminReview,
  getAdminReviewSummary,
  getReviewSettingsForAdmin,
  listAdminReviews,
  moderateReviews,
  openReviewThread,
  saveReviewSettings,
  setReviewReply,
  type AdminReview,
} from "@scalius/core/modules/reviews";
import { storedObjectKeyUrl } from "@scalius/core/integrations/storage";
import { created, ok } from "../../utils/api-response";
import { conflictResponse, errorResponses, jsonBody, jsonResponse, successEnvelope } from "../../schemas/responses";
import {
  adminReviewListQuerySchema,
  adminReviewPageSchema,
  adminReviewSchema,
  adminReviewSummarySchema,
  moderateReviewsBodySchema,
  moderateReviewsResultSchema,
  reviewReplyBodySchema,
  reviewSettingsBodySchema,
  reviewSettingsSchema,
} from "../../schemas/reviews";

import { UnauthorizedError } from "../../utils/api-error";
import { requireStaffId } from "./request-actor";
import { PERMISSIONS } from "@scalius/core/auth/rbac/permissions";

const app = adminRouter();

const TAG = "Admin - Reviews";
const reviewParam = z.object({ id: z.string().trim().min(1).max(80) });
const writeResponses = { ...errorResponses, 409: conflictResponse };

function staffUserId(c: Context<{ Bindings: Env }>): string {
  return requireStaffId(c, "Sign in again to moderate reviews.");
}

function noStore(c: Context) {
  c.header("Cache-Control", "private, no-store");
}

function presentReview({ product, ...review }: AdminReview) {
  const { imageObjectKey, ...rest } = product;
  return { ...review, product: { ...rest, imageUrl: storedObjectKeyUrl(imageObjectKey, { source: "review product image" }) } };
}

app.openapi(createRoute({
  operationId: "dashboard.reviews.list",
  permission: PERMISSIONS.REVIEWS_VIEW,
  agent: { grantScope: "review_moderation" },
  when: "Use when listing product reviews to moderate: pending, published, rejected, by rating.",
  method: "get",
  path: "/",
  tags: [TAG],
  summary: "The review moderation queue, newest first (25 per page)",
  request: { query: adminReviewListQuerySchema },
  responses: { 200: jsonResponse("Reviews", successEnvelope(adminReviewPageSchema)), ...errorResponses },
}), async (c) => {
  noStore(c);
  const page = await listAdminReviews(c.get("db"), c.req.valid("query"));
  return ok(c, { items: page.items.map(presentReview), nextCursor: page.nextCursor });
});

app.openapi(createRoute({
  operationId: "dashboard.reviews.summary",
  permission: PERMISSIONS.REVIEWS_VIEW,
  agent: { grantScope: "review_moderation" },
  when: "Use when asked how many reviews are pending, published or rejected, or a product's rating.",
  method: "get",
  path: "/summary",
  tags: [TAG],
  summary: "Review counts per status, and one product's rating stats when asked",
  request: { query: z.object({ productId: z.string().trim().min(1).max(128).optional() }) },
  responses: { 200: jsonResponse("Counts", successEnvelope(adminReviewSummarySchema)), ...errorResponses },
}), async (c) => {
  noStore(c);
  return ok(c, await getAdminReviewSummary(c.get("db"), { productId: c.req.valid("query").productId }));
});

app.openapi(createRoute({
  operationId: "dashboard.reviews.settings_get",
  permission: PERMISSIONS.REVIEWS_VIEW,
  agent: { grantScope: "review_moderation" },
  when: "Use when reading review settings: on or off, moderation mode, review requests.",
  method: "get",
  path: "/settings",
  tags: [TAG],
  summary: "Review settings: on or off, moderation mode, review requests and block words",
  responses: { 200: jsonResponse("Settings", successEnvelope(reviewSettingsSchema)), ...errorResponses },
}), async (c) => {
  noStore(c);
  return ok(c, await getReviewSettingsForAdmin(c.get("db")));
});

app.openapi(createRoute({
  operationId: "dashboard.reviews.settings_update",
  permission: PERMISSIONS.REVIEWS_MODERATE,
  agent: { grantScope: "review_moderation", revision: "required" },
  when: "Use when changing review settings.",
  method: "put",
  path: "/settings",
  tags: [TAG],
  summary: "Save review settings against the revision the editor loaded",
  request: { body: jsonBody(reviewSettingsBodySchema) },
  responses: { 200: jsonResponse("Saved settings", successEnvelope(reviewSettingsSchema)), ...writeResponses },
}), async (c) => {
  noStore(c);
  const { expectedRevision, ...patch } = c.req.valid("json");
  const saved = await saveReviewSettings(c.get("db"), patch, expectedRevision);
  // Turning reviews on or off changes every product page and the store shape.

  return ok(c, saved);
});

app.openapi(createRoute({
  operationId: "dashboard.reviews.moderate",
  permission: PERMISSIONS.REVIEWS_MODERATE,
  agent: { grantScope: "review_moderation", idempotency: "required" },
  when: "Use when approving (publishing), rejecting or restoring up to 90 product reviews.",
  method: "post",
  path: "/moderate",
  tags: [TAG],
  summary: "Publish, reject (with a content reason) or restore up to 90 reviews",
  request: { body: jsonBody(moderateReviewsBodySchema) },
  responses: { 200: jsonResponse("Moderated", successEnvelope(moderateReviewsResultSchema)), ...writeResponses },
}), async (c) => {
  noStore(c);
  const body = c.req.valid("json");
  const result = await moderateReviews(c.get("db"), { reviews: body.reviews, action: body.action, reason: body.reason });

  return ok(c, { updated: result.updated, skipped: result.skipped });
});

app.openapi(createRoute({
  operationId: "dashboard.reviews.get",
  permission: PERMISSIONS.REVIEWS_VIEW,
  agent: { grantScope: "review_moderation" },
  when: "Use when reading one product review with its order and reply.",
  method: "get",
  path: "/{id}",
  tags: [TAG],
  summary: "One review with its product, order, reply and reviewer thread",
  request: { params: reviewParam },
  responses: { 200: jsonResponse("Review", successEnvelope(adminReviewSchema)), ...errorResponses },
}), async (c) => {
  noStore(c);
  return ok(c, presentReview(await getAdminReview(c.get("db"), c.req.valid("param").id)));
});

app.openapi(createRoute({
  operationId: "dashboard.reviews.reply",
  permission: PERMISSIONS.REVIEWS_MODERATE,
  agent: { grantScope: "review_moderation", revision: "required" },
  when: "Use when replying publicly to a product review (including a negative or low-rating one).",
  method: "put",
  path: "/{id}/reply",
  tags: [TAG],
  summary: "Set or remove the store's public reply (guarded by the review version)",
  request: { params: reviewParam, body: jsonBody(reviewReplyBodySchema) },
  responses: { 200: jsonResponse("The review", successEnvelope(adminReviewSchema)), ...writeResponses },
}), async (c) => {
  noStore(c);
  const body = c.req.valid("json");
  const result = await setReviewReply(c.get("db"), {
    reviewId: c.req.valid("param").id,
    body: body.body,
    version: body.version,
    userId: staffUserId(c),
  });

  return ok(c, presentReview(result.review));
});

app.openapi(createRoute({
  operationId: "dashboard.reviews.conversation",
  permission: { allOf: [PERMISSIONS.REVIEWS_MODERATE, PERMISSIONS.CONVERSATIONS_REPLY] },
  agent: { grantScope: "review_moderation" },
  when: "Use when contacting a reviewer privately about their review.",
  method: "post",
  path: "/{id}/conversation",
  tags: [TAG],
  summary: "Open (or reuse) the private conversation with the reviewer",
  request: { params: reviewParam },
  responses: { 201: jsonResponse("The review's thread", successEnvelope(z.object({ conversationId: z.string() }))), ...writeResponses },
}), async (c) => {
  noStore(c);
  staffUserId(c);
  return created(c, await openReviewThread(c.get("db"), c.req.valid("param").id));
});

export { app as adminReviewRoutes };
