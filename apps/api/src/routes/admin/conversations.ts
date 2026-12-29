import { presentStaffConversation, presentStaffSummaries, staffConversationTopics } from "../../utils/conversation-view";
// Dashboard inbox routes, mounted at /admin/conversations (Wave A §6.2).
// Conversation writes are private and do not affect public cache dependencies.
import { z } from "@hono/zod-openapi";
import { createRoute } from "../../openapi/route";
import { characterText } from "../../schemas/text";
import { adminRouter } from "./admin-router";
import type { Context } from "hono";
import {
  getOrCreateOrderThread,
  getStaffInboxSummary,
  getStaffOrderThread,
  getStaffThread,
  listStaffInbox,
  queryStaffInbox,
  listConversationAssignees,
  findConversationMessages,
  getConversationContext,
  replayConversationPost,
  markStaffRead,
  postConversationMessage,
  postStaffOrderMessage,
  readChannelContact,
  readThread,
  resolveConversationAttachment,
  stageConversationAttachment,
  updateStaffThread,
  type ConversationActor,
} from "@scalius/core/modules/conversations";
import { CONVERSATION_LIMITS, CONVERSATION_SUBJECT_TYPES, CONVERSATION_TOPIC_LIMITS, isConversationTopicKey } from "@scalius/shared/conversation";
import { created, ok } from "../../utils/api-response";
import {
  jsonBody,
  jsonResponse,
  successEnvelope,
} from "../../schemas/responses";
import { protectedField as pii } from "../../schemas/protected";
import {
  staffAttachmentPhotoContent,
  attachmentUploadRequest,
  attachmentUploadResponseSchema,
  staffMessagePageQuerySchema,
  conversationProductReferenceSchema,
  cartShareSchema,
  clientMessageKeySchema,
  conversationAttachmentIdSchema,
  conversationIdSchema,
  readBodySchema,
  staffConversationSummarySchema,
  staffTopicOptionSchema,
  staffConversationThreadSchema,
} from "../../schemas/conversations";
import {
  formText,
  readAttachmentImage,
  readAttachmentForm,
  serveConversationAttachment,
} from "../../utils/conversation-http";
import { adminConversationSavedReplyRoutes } from "./conversation-saved-replies";
import { validateConversationProductRefs, projectConversationProductCards } from "../../utils/conversation-products";
import { fromMinor } from "@scalius/shared/money";
import { getDecimalPlaces } from "@scalius/shared/currency";
import { NotFoundError, ValidationError } from "../../utils/api-error";
import { notificationSender } from "../../background/notification-sender";
import { requestAppProviders } from "../../plugins/providers/app-providers";
import { requireStaffId } from "./request-actor";
import { PERMISSIONS } from "@scalius/core/auth/rbac/permissions";

const NOT_FOR_AGENTS = "Conversation images are buyer media served as re-encoded files; they stay in the dashboard while agents read and answer the conversation text.";

const app = adminRouter();

function staffActor(c: Context<{ Bindings: Env }>): ConversationActor & { kind: "staff" } {
  return { kind: "staff", userId: requireStaffId(c, "Sign in again to use the inbox.") };
}

/** Whether the app that carries this chat is ready and takes photos now. */
async function chatTakesPhotos(c: Context<{ Bindings: Env }>, conversationId: string): Promise<boolean> {
  const contact = await readChannelContact(c.get("db"), conversationId);
  const choice = contact ? await requestAppProviders(c).resolve("messaging", contact.providerId) : null;
  return choice?.provider?.sendsPhotos === true;
}

const conversationParam = z.object({ id: conversationIdSchema });
/** A topic key filter (`topics` on the list names them); any key that is not a thread's topic lists nothing. */
const inboxTopicSchema = z.string().max(CONVERSATION_TOPIC_LIMITS.keyLength).refine(isConversationTopicKey, "Use one of the store's topic keys.").optional()
  .openapi({ description: "One of the store's topic keys (`topics` on this list): only conversations the buyer gave that topic" });
const orderParam = z.object({ orderId: z.string().trim().min(1).max(128) });
const threadEnvelope = successEnvelope(z.object({ conversation: staffConversationThreadSchema }));
/** A staff post: a public reply or an internal note, idempotent by `requestKey`. */
const staffPostBodySchema = z.object({
  body: characterText(CONVERSATION_LIMITS.bodyLength).optional(),
  products: z.array(conversationProductReferenceSchema).min(1).max(3).optional(),
  visibility: z.enum(["public", "internal"]),
  requestKey: clientMessageKeySchema,
  attachmentIds: z.array(conversationAttachmentIdSchema).max(CONVERSATION_LIMITS.attachmentsPerMessage).optional(),
}).strict();

app.openapi(createRoute({
  operationId: "dashboard.conversations.list",
  permission: PERMISSIONS.CONVERSATIONS_VIEW,
  agent: { grantScope: "customer_conversations" },
  when: "Use when asked who wrote to the shop or reading the inbox: customer messages, newest first, open ones, or those of one teammate.",
  method: "get",
  path: "/",
  tags: ["Admin - Conversations"],
  summary: "List inbox conversations (25 per page, newest activity first)",
  request: {
    query: z.object({
      status: z.enum(["open", "pending", "closed", "all"]).optional(),
      assignee: z.string().max(128).optional().openapi({ description: "`me`, `none` or a staff user id" }),
      subjectType: z.enum(CONVERSATION_SUBJECT_TYPES).optional().openapi({ description: "What the conversation is about: an order, a store question, a review or a warranty claim" }),
      topic: inboxTopicSchema,
      cursor: z.string().max(100).optional(),
    }),
  },
  responses: {
    200: jsonResponse("Inbox page", successEnvelope(z.object({ items: z.array(staffConversationSummarySchema), nextCursor: z.string().nullable(), topics: z.array(staffTopicOptionSchema) }))),
  },
}), async (c) => {
  const actor = staffActor(c);
  const db = c.get("db");
  const [page, topics] = await Promise.all([listStaffInbox(db, actor.userId, c.req.valid("query")), staffConversationTopics(db)]);
  return ok(c, { ...page, items: await presentStaffSummaries(db, page.items, topics), topics });
});

app.route("/", adminConversationSavedReplyRoutes);

const inboxQuerySchema = z.object({
  status: z.enum(["open", "pending", "closed", "all"]).optional(),
  assignee: z.string().max(128).optional(), subjectType: z.enum(CONVERSATION_SUBJECT_TYPES).optional(),
  topic: inboxTopicSchema,
  q: z.string().max(100).optional(), cursor: z.string().max(100).nullable().optional(),
  unread: z.boolean().optional(), sort: z.enum(["latest", "waiting_longest"]).optional(),
}).strict();
app.openapi(createRoute({
  operationId: "dashboard.conversations.query",
  permission: PERMISSIONS.CONVERSATIONS_VIEW,
  // POST reads: a search body keeps private text out of the URL.
  agent: { grantScope: "customer_conversations", risk: "read" },
  when: "Use when searching inbox message text.", method: "post", path: "/query", tags: ["Admin - Conversations"],
  summary: "Search private conversation text in bounded continuation windows",
  request: { body: jsonBody(inboxQuerySchema) },
  responses: { 200: jsonResponse("Search window", successEnvelope(z.object({
    items: z.array(staffConversationSummarySchema), nextCursor: z.string().nullable(), scanExhausted: z.boolean(),
    scanned: z.number().int(), topics: z.array(staffTopicOptionSchema),
  }))), },
}), async (c) => {
  const db = c.get("db");
  const [page, topics] = await Promise.all([queryStaffInbox(db, staffActor(c).userId, c.req.valid("json")), staffConversationTopics(db)]);
  return ok(c, { ...page, items: await presentStaffSummaries(db, page.items, topics), topics });
});

app.openapi(createRoute({
  operationId: "dashboard.conversations.assignees",
  permission: PERMISSIONS.CONVERSATIONS_REPLY,
  agent: { grantScope: "customer_conversations" },
  when: "Use when choosing which teammate an inbox conversation can be assigned to.", method: "get", path: "/assignees", tags: ["Admin - Conversations"],
  summary: "Teammates currently allowed to reply", request: { query: z.object({ cursor: z.string().max(128).optional() }) },
  responses: { 200: jsonResponse("Eligible teammates", successEnvelope(z.object({
    items: z.array(z.object({ id: z.string(), name: z.string() })), nextCursor: z.string().nullable(),
  }))), },
}), async (c) => { staffActor(c); return ok(c, await listConversationAssignees(c.get("db"), c.req.valid("query").cursor)); });

app.openapi(createRoute({
  operationId: "dashboard.conversations.search",
  permission: PERMISSIONS.CONVERSATIONS_VIEW,
  agent: { grantScope: "customer_conversations", risk: "read" },
  when: "Use when finding where a phrase appears in one conversation.", method: "post", path: "/{id}/search", tags: ["Admin - Conversations"],
  summary: "Find message positions without putting private text in a URL",
  request: { params: conversationParam, body: jsonBody(z.object({ q: z.string().min(1).max(100), cursor: z.number().int().positive().optional() }).strict()) },
  responses: { 200: jsonResponse("Message positions", successEnvelope(z.object({
    items: z.array(z.object({ seq: z.number().int() })), nextCursor: z.number().int().nullable(),
    scanned: z.number().int(), scanExhausted: z.boolean(),
  }))), },
}), async (c) => { staffActor(c); return ok(c, await findConversationMessages(c.get("db"), c.req.valid("param").id, c.req.valid("json"))); });

app.openapi(createRoute({
  operationId: "dashboard.conversations.context",
  permission: PERMISSIONS.CONVERSATIONS_VIEW,
  agent: { grantScope: "customer_conversations" },
  when: "Use when answering a customer message: their orders and shared cart.", method: "get", path: "/{id}/context", tags: ["Admin - Conversations"],
  summary: "Permission-gated buyer history and explicitly shared cart", request: { params: conversationParam },
  responses: { 200: jsonResponse("Context", successEnvelope(z.object({
    customer: z.object({
      id: z.string(),
      name: pii("name", z.string()),
      email: pii("email", z.string().nullable()),
      phone: pii("phone", z.string().nullable()),
    }).nullable(),
    customerDenied: z.boolean(), ordersDenied: z.boolean(), cartShare: cartShareSchema.nullable(),
    recentOrders: z.array(z.object({ id: z.string(), orderNumber: z.number().int().nullable().openapi({ description: "The order's number, unformatted: the reader writes it (#1001, #১০০১ in Bangla)." }), status: z.string(), paymentStatus: z.string(), total: z.object({ amount: z.number(), currency: z.string() }).nullable(), createdAt: z.number().int() })).nullable(),
  }))), },
}), async (c) => {
  const db = c.get("db");
  const context = await getConversationContext(db, c.req.valid("param").id, c.get("adminPermissions"));
  const products = context.cartShare ? await projectConversationProductCards(db, context.cartShare.lines.map((line) => ({ productId: line.productId, skuId: line.skuId, title: line.title ?? "", variantLabel: line.variantLabel ?? null })), { orderId: context.orderId }) : [];
  return ok(c, {
    customer: context.customer, customerDenied: context.customerDenied, ordersDenied: context.ordersDenied,
    recentOrders: context.recentOrders?.map(({ totalAmountMinor, currencyCode, ...order }) => ({ ...order, total: currencyCode ? { amount: fromMinor(totalAmountMinor, getDecimalPlaces(currencyCode)), currency: currencyCode } : null })) ?? null,
    cartShare: context.cartShare ? { ...context.cartShare, lines: context.cartShare.lines.map(({ productId, skuId, quantity }) => ({ productId, skuId, quantity })), products } : null,
  });
});

app.openapi(createRoute({
  operationId: "dashboard.conversations.summary",
  permission: PERMISSIONS.CONVERSATIONS_VIEW,
  agent: { grantScope: "customer_conversations" },
  when: "Use when asked how many messages are unread or not answered.",
  method: "get",
  path: "/summary",
  tags: ["Admin - Conversations"],
  summary: "Unread message total and open conversation counts",
  responses: {
    200: jsonResponse("Counts", successEnvelope(z.object({ unread: z.number().int(), open: z.number().int(), mineOpen: z.number().int(), unassignedOpen: z.number().int() }))),
  },
}), async (c) => {
  return ok(c, await getStaffInboxSummary(c.get("db"), staffActor(c).userId));
});

app.openapi(createRoute({
  operationId: "dashboard.conversations.attachment_upload",
  permission: PERMISSIONS.CONVERSATIONS_REPLY,
  agent: { exposure: "excluded", sensitive: true, reason: NOT_FOR_AGENTS },
  when: "Use when attaching an image to an inbox reply.",
  method: "post",
  path: "/attachments",
  tags: ["Admin - Conversations"],
  summary: "Upload one image (JPEG, PNG or WebP, 5 MB or less) for a conversation",
  description: "Multipart form with `file` and either `conversationId` or `orderId`. The image is stored without its metadata (no place, no date) and stays private.",
  request: { body: { required: true, ...attachmentUploadRequest } },
  responses: { 201: jsonResponse("Staged attachment", successEnvelope(attachmentUploadResponseSchema)) },
  errors: [409, 503],
}), async (c) => {
  const actor = staffActor(c);
  const db = c.get("db");
  const form = await readAttachmentForm(c);
  const conversationId = formText(form, "conversationId");
  const orderId = formText(form, "orderId");
  const thread = conversationId
    ? await readThread(db, conversationId)
    : orderId ? await getOrCreateOrderThread(db, orderId) : undefined;
  if (!conversationId && !orderId) throw new ValidationError("Say which conversation the image is for.");
  if (!thread) throw new NotFoundError("Conversation not found");
  const photo = await readAttachmentImage(form);
  const staged = await stageConversationAttachment(db, c.env.BUCKET, { conversationId: thread.id, actor, photo });
  return created(c, { attachmentId: staged.id, ...staged });
});

app.openapi(createRoute({
  operationId: "dashboard.conversations.order_get",
  permission: PERMISSIONS.CONVERSATIONS_VIEW,
  agent: { grantScope: "customer_conversations" },
  when: "Use when reading the conversation about one order.",
  method: "get",
  path: "/order/{orderId}",
  tags: ["Admin - Conversations"],
  summary: "The order's conversation, or null before anyone wrote",
  request: { params: orderParam, query: staffMessagePageQuerySchema },
  responses: { 200: jsonResponse("The order thread", successEnvelope(z.object({ conversation: staffConversationThreadSchema.nullable() }))) },
}), async (c) => {
  staffActor(c);
  return ok(c, {
    conversation: await (async () => { const thread = await getStaffOrderThread(c.get("db"), c.req.valid("param").orderId, c.req.valid("query")); return thread ? presentStaffConversation(c.get("db"), c.get("adminPermissions"), thread) : null; })(),
  });
});

app.openapi(createRoute({
  operationId: "dashboard.conversations.order_post",
  permission: PERMISSIONS.CONVERSATIONS_REPLY,
  agent: { grantScope: "customer_conversations", idempotency: "required" },
  when: "Use when telling or asking a customer something about one order (it is late, comes tomorrow): starts the thread when needed.",
  method: "post",
  path: "/order/{orderId}/messages",
  tags: ["Admin - Conversations"],
  summary: "Reply or add a note on an order's conversation (starts it when needed)",
  request: { params: orderParam, body: jsonBody(staffPostBodySchema) },
  responses: { 201: jsonResponse("Posted; the thread after the post", threadEnvelope) },
  errors: [409],
}), async (c) => {
  const actor = staffActor(c);
  const db = c.get("db");
  const body = c.req.valid("json");
  const thread = await getOrCreateOrderThread(db, c.req.valid("param").orderId);
  const request = { actor, body: body.body, visibility: body.visibility, clientMessageKey: body.requestKey, attachmentIds: body.attachmentIds, products: body.products };
  const replay = await replayConversationPost(db, thread.id, request);
  const products = !replay && body.products?.length ? await validateConversationProductRefs(db, body.products, { orderId: thread.orderId }) : undefined;
  const posted = replay ?? await postStaffOrderMessage(db, c.req.valid("param").orderId, {
    actor,
    products,
    body: body.body,
    visibility: body.visibility,
    clientMessageKey: body.requestKey,
    attachmentIds: body.attachmentIds,
  }, { send: notificationSender(c) });
  return created(c, { conversation: await presentStaffConversation(db, c.get("adminPermissions"), await getStaffThread(db, posted.conversationId)) });
});

app.openapi(createRoute({
  operationId: "dashboard.conversations.get",
  permission: PERMISSIONS.CONVERSATIONS_VIEW,
  agent: { grantScope: "customer_conversations" },
  when: "Use when reading one customer conversation (inbox thread) with notes and order context.",
  method: "get",
  path: "/{id}",
  tags: ["Admin - Conversations"],
  summary: "One conversation with internal notes, order context and cases",
  request: { params: conversationParam, query: staffMessagePageQuerySchema },
  responses: { 200: jsonResponse("The conversation", threadEnvelope) },
}), async (c) => {
  staffActor(c);
  return ok(c, { conversation: await presentStaffConversation(c.get("db"), c.get("adminPermissions"), await getStaffThread(c.get("db"), c.req.valid("param").id, c.req.valid("query"))) });
});

app.openapi(createRoute({
  operationId: "dashboard.conversations.update",
  permission: PERMISSIONS.CONVERSATIONS_REPLY,
  agent: { grantScope: "customer_conversations", revision: "required" },
  when: "Use when closing, reopening or assigning an inbox conversation.",
  method: "patch",
  path: "/{id}",
  tags: ["Admin - Conversations"],
  summary: "Change a conversation's status or assignee (guarded by its version)",
  request: {
    params: conversationParam,
    body: jsonBody(z.object({
      version: z.number().int().positive(),
      status: z.enum(["open", "pending", "closed"]).optional(),
      assigneeUserId: z.string().min(1).max(128).nullable().optional(),
    }).strict()),
  },
  responses: { 200: jsonResponse("The conversation after the change", threadEnvelope) },
  errors: [409],
}), async (c) => {
  staffActor(c);
  return ok(c, { conversation: await presentStaffConversation(c.get("db"), c.get("adminPermissions"), await updateStaffThread(c.get("db"), c.req.valid("param").id, c.req.valid("json"))) });
});

app.openapi(createRoute({
  operationId: "dashboard.conversations.post",
  permission: PERMISSIONS.CONVERSATIONS_REPLY,
  agent: { grantScope: "customer_conversations", idempotency: "required" },
  when: "Use when replying to a customer message in the inbox, or adding an internal note.",
  method: "post",
  path: "/{id}/messages",
  tags: ["Admin - Conversations"],
  summary: "Reply to the customer or add an internal note",
  request: { params: conversationParam, body: jsonBody(staffPostBodySchema) },
  responses: { 201: jsonResponse("Posted; the conversation after the post", threadEnvelope) },
  errors: [409],
}), async (c) => {
  const actor = staffActor(c);
  const db = c.get("db");
  const body = c.req.valid("json");
  const thread = await readThread(db, c.req.valid("param").id);
  if (!thread) throw new NotFoundError("Conversation not found");
  const request = { actor, body: body.body, visibility: body.visibility, clientMessageKey: body.requestKey, attachmentIds: body.attachmentIds, products: body.products };
  const replay = await replayConversationPost(db, thread.id, request);
  const products = !replay && body.products?.length ? await validateConversationProductRefs(db, body.products, { orderId: thread.orderId }) : undefined;
  // Asked of the app only for a photo: words go whatever it takes.
  const takesPhotos = !replay && thread.channel && body.visibility === "public" && body.attachmentIds?.length
    ? await chatTakesPhotos(c, thread.id) : false;
  if (!replay) await postConversationMessage(db, thread, {
    actor,
    channelTakesPhotos: takesPhotos,
    products,
    body: body.body,
    visibility: body.visibility,
    clientMessageKey: body.requestKey,
    attachmentIds: body.attachmentIds,
  }, { send: notificationSender(c) });
  return created(c, { conversation: await presentStaffConversation(db, c.get("adminPermissions"), await getStaffThread(db, thread.id)) });
});

app.openapi(createRoute({
  operationId: "dashboard.conversations.read",
  permission: PERMISSIONS.CONVERSATIONS_VIEW,
  agent: { grantScope: "customer_conversations" },
  when: "Use when marking an inbox conversation as read.",
  method: "post",
  path: "/{id}/read",
  tags: ["Admin - Conversations"],
  summary: "Mark a conversation read for staff up to a message",
  request: { params: conversationParam, body: jsonBody(readBodySchema) },
  responses: { 200: jsonResponse("Marked", successEnvelope(z.object({ ok: z.literal(true) }))) },
}), async (c) => {
  staffActor(c);
  await markStaffRead(c.get("db"), c.req.valid("param").id, c.req.valid("json").seq);
  return ok(c, { ok: true as const });
});

app.openapi(createRoute({
  operationId: "dashboard.conversations.attachment_get",
  permission: PERMISSIONS.CONVERSATIONS_VIEW,
  agent: { exposure: "excluded", sensitive: true, reason: NOT_FOR_AGENTS },
  when: "Use when reading an image attached to a customer conversation.",
  method: "get",
  path: "/{id}/attachments/{attachmentId}",
  tags: ["Admin - Conversations"],
  summary: "Read one image of a conversation",
  request: { params: conversationParam.extend({ attachmentId: conversationAttachmentIdSchema }) },
  responses: {
    200: { description: "The photo", content: staffAttachmentPhotoContent },
  },
}), async (c) => {
  const actor = staffActor(c);
  const { id, attachmentId } = c.req.valid("param");
  const attachment = await resolveConversationAttachment(c.get("db"), { conversationId: id, attachmentId, reader: actor });
  return serveConversationAttachment(c.env, attachment);
});

export { app as adminConversationRoutes };
