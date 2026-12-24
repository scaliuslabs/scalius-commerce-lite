import { buyerConversationTopics, buyerTranslation, getBuyerConversationView, withTopicViews } from "../../utils/conversation-view";
// Signed-in buyer conversation routes (Wave A §6.1): the account Inbox (store
// threads of verified accounts and the threads of orders the account owns),
// order threads, reads, posts and private image attachments. Message
// endpoints accept no contact fields; bodies never enter URLs or logs.
import { OpenAPIHono, z } from "@hono/zod-openapi";
import { createRoute } from "../../openapi/route";
import { characterText } from "../../schemas/text";
import type { Context } from "hono";
import {
  assertBuyerOrderAccess,
  closeBuyerThread,
  countBuyerUnread,
  createStoreThread,
  getOrCreateOrderThread,
  isVerifiedCustomerAccount,
  listBuyerThreads,
  markBuyerRead,
  postBuyerOrderMessage,
  postConversationMessage,
  readOrderThread,
  readConversationCartShare,
  shareConversationCart,
  withdrawConversationCart,
  resolveBuyerThread,
  resolveConversationAttachment,
  stageConversationAttachment,
  discardStagedConversationAttachment,
  type ConversationActor,
} from "@scalius/core/modules/conversations";
import { CONVERSATION_LIMITS } from "@scalius/shared/conversation";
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
  attachmentUploadRequest,
  attachmentUploadResponseSchema,
  buyerMessagePageQuerySchema,
  buyerConversationSummarySchema,
  buyerConversationThreadSchema,
  buyerPostBodySchema,
  cartShareSchema,
  cartSharePutBodySchema,
  cartShareDeleteBodySchema,
  clientMessageKeySchema,
  conversationAttachmentIdSchema,
  conversationIdSchema,
  conversationTopicKeySchema,
  conversationTopicSchema,
  readBodySchema,
} from "../../schemas/conversations";
import {
  enforceBuyerWriteLimits,
  formText,
  readAttachmentImage,
  readAttachmentForm,
  serveConversationAttachment,
} from "../../utils/conversation-http";
import { NotFoundError, UnauthorizedError, ValidationError } from "../../utils/api-error";
import { requireCustomerSession, setPrivateNoStoreHeaders } from "./shared";
import { prepareConversationCartLines, projectConversationCartShare } from "../../utils/conversation-cart-share";
import { notificationSender } from "../../background/notification-sender";

const NOT_FOR_AGENTS = "Buyer-to-store messages and images are the buyer's own words, sent from the hosted account or receipt page; agents never read or write them.";

const app = new OpenAPIHono<{ Bindings: Env }>();

async function customerActor(c: Context<{ Bindings: Env }>): Promise<{ customerId: string; actor: ConversationActor }> {
  const { session } = await requireCustomerSession(c);
  if (!session.customerId) throw new UnauthorizedError("Customer profile is incomplete. Please log in again.");
  return { customerId: session.customerId, actor: { kind: "customer", customerId: session.customerId } };
}

const conversationParam = z.object({ id: conversationIdSchema });
const presenceQuerySchema = z.string().max(16).optional().openapi({ description: "The page's presence (`bn-bd`): the store's topics are named in its language." });
const orderParam = z.object({ id: z.string().trim().min(1).max(128) });
const threadEnvelope = successEnvelope(z.object({ conversation: buyerConversationThreadSchema }));
const nullableThreadEnvelope = successEnvelope(z.object({ conversation: buyerConversationThreadSchema.nullable() }));
const writeResponses = { ...errorResponses, 409: conflictResponse, 503: serviceUnavailableResponse };

app.openapi(createRoute({
  agent: { exposure: "excluded", principals: ["customer"], sensitive: true, reason: NOT_FOR_AGENTS },
  method: "get",
  path: "/conversations",
  tags: ["Customer Auth"],
  summary: "List the account's conversations, newest first, and the store's topics",
  request: { query: z.object({ cursor: z.string().max(100).optional(), presence: presenceQuerySchema }) },
  responses: {
    200: jsonResponse("Conversations (20 per page), whether the account may start a store conversation, and the topics a buyer may choose (in the presence's language)", successEnvelope(z.object({
      items: z.array(buyerConversationSummarySchema),
      nextCursor: z.string().nullable(),
      canStartStoreConversation: z.boolean(),
      topics: z.array(conversationTopicSchema),
    }))),
    ...errorResponses,
  },
}), async (c) => {
  setPrivateNoStoreHeaders(c);
  const { customerId } = await customerActor(c);
  const db = c.get("db");
  const scope = buyerTranslation(c);
  const [page, verified, topics] = await Promise.all([
    listBuyerThreads(db, customerId, { cursor: c.req.valid("query").cursor }),
    isVerifiedCustomerAccount(db, customerId),
    buyerConversationTopics(db, scope),
  ]);
  return ok(c, { ...page, items: await withTopicViews(db, page.items, scope, topics), canStartStoreConversation: verified, topics });
});

app.openapi(createRoute({
  agent: { exposure: "excluded", principals: ["customer"], sensitive: true, reason: NOT_FOR_AGENTS },
  method: "get",
  path: "/conversations/unread",
  tags: ["Customer Auth"],
  summary: "Unread replies across the account's conversations (the Inbox badge)",
  responses: { 200: jsonResponse("Unread count", successEnvelope(z.object({ unread: z.number().int() }))), ...errorResponses },
}), async (c) => {
  setPrivateNoStoreHeaders(c);
  const { customerId } = await customerActor(c);
  return ok(c, { unread: await countBuyerUnread(c.get("db"), customerId) });
});

app.openapi(createRoute({
  agent: { exposure: "excluded", principals: ["customer"], sensitive: true, reason: NOT_FOR_AGENTS, idempotency: "required" },
  method: "post",
  path: "/conversations",
  tags: ["Customer Auth"],
  summary: "Start a conversation with the store (verified accounts only)",
  request: {
    body: jsonBody(z.object({
      subject: characterText(CONVERSATION_LIMITS.subjectLength),
      body: characterText(CONVERSATION_LIMITS.bodyLength),
      topic: conversationTopicKeySchema,
      clientMessageKey: clientMessageKeySchema,
    }).strict()),
  },
  responses: { 201: jsonResponse("The new conversation", threadEnvelope), ...writeResponses },
}), async (c) => {
  setPrivateNoStoreHeaders(c);
  const { customerId, actor } = await customerActor(c);
  const db = c.get("db");
  const body = c.req.valid("json");
  await enforceBuyerWriteLimits(c, "store-thread", { customerId });
  const posted = await createStoreThread(db, customerId, body, { send: notificationSender(c) });
  const thread = await resolveBuyerThread(db, actor, posted.conversationId);
  return created(c, { conversation: await getBuyerConversationView(db, thread) });
});

app.openapi(createRoute({
  agent: { exposure: "excluded", principals: ["customer"], sensitive: true, reason: NOT_FOR_AGENTS },
  method: "get",
  path: "/conversations/{id}",
  tags: ["Customer Auth"],
  summary: "Read one conversation (50 messages per page, public lines only)",
  request: { params: conversationParam, query: buyerMessagePageQuerySchema },
  responses: { 200: jsonResponse("The conversation", threadEnvelope), ...errorResponses },
}), async (c) => {
  setPrivateNoStoreHeaders(c);
  const { actor } = await customerActor(c);
  const db = c.get("db");
  const thread = await resolveBuyerThread(db, actor, c.req.valid("param").id);
  return ok(c, { conversation: await getBuyerConversationView(db, thread, { ...c.req.valid("query"), scope: buyerTranslation(c) }) });
});

app.openapi(createRoute({
  method: "post",
  path: "/conversations/{id}/close",
  operationId: "storefront.customer_auth_conversation.close",
  agent: { exposure: "excluded", principals: ["customer"], sensitive: true, reason: NOT_FOR_AGENTS },
  tags: ["Customer Auth"],
  summary: "Close one of the account's conversations (the buyer's next message reopens it)",
  description: "Moves the conversation to `closed` by the machine's `close` move (from `open` or `pending`). Closing a closed conversation changes nothing. Posting a message later reopens it for the store.",
  request: { params: conversationParam, query: z.object({ presence: presenceQuerySchema }) },
  responses: { 200: jsonResponse("The conversation, closed", threadEnvelope), ...writeResponses },
}), async (c) => {
  setPrivateNoStoreHeaders(c);
  const { actor } = await customerActor(c);
  const db = c.get("db");
  const thread = await resolveBuyerThread(db, actor, c.req.valid("param").id);
  return ok(c, { conversation: await getBuyerConversationView(db, await closeBuyerThread(db, thread), { scope: buyerTranslation(c) }) });
});

app.openapi(createRoute({
  agent: { exposure: "excluded", principals: ["customer"], sensitive: true, reason: NOT_FOR_AGENTS, idempotency: "required" },
  method: "post",
  path: "/conversations/{id}/messages",
  tags: ["Customer Auth"],
  summary: "Post a message on a conversation",
  request: { params: conversationParam, body: jsonBody(buyerPostBodySchema) },
  responses: { 201: jsonResponse("Posted; the conversation after the post", threadEnvelope), ...writeResponses },
}), async (c) => {
  setPrivateNoStoreHeaders(c);
  const { customerId, actor } = await customerActor(c);
  const db = c.get("db");
  const body = c.req.valid("json");
  const thread = await resolveBuyerThread(db, actor, c.req.valid("param").id);
  await enforceBuyerWriteLimits(c, "post", { customerId });
  await postConversationMessage(db, thread, {
    actor,
    body: body.body,
    topic: body.topic,
    clientMessageKey: body.clientMessageKey,
    attachmentIds: body.attachmentIds,
  }, { send: notificationSender(c) });
  const fresh = await resolveBuyerThread(db, actor, thread.id);
  return created(c, { conversation: await getBuyerConversationView(db, fresh) });
});

app.openapi(createRoute({
  agent: { exposure: "excluded", principals: ["customer"], sensitive: true, reason: NOT_FOR_AGENTS },
  method: "post",
  path: "/conversations/{id}/read",
  tags: ["Customer Auth"],
  summary: "Mark a conversation read up to a message",
  request: { params: conversationParam, body: jsonBody(readBodySchema) },
  responses: { 200: jsonResponse("Read marker", successEnvelope(z.object({ readSeq: z.number().int() }))), ...errorResponses },
}), async (c) => {
  setPrivateNoStoreHeaders(c);
  const { actor } = await customerActor(c);
  const db = c.get("db");
  const thread = await resolveBuyerThread(db, actor, c.req.valid("param").id);
  return ok(c, { readSeq: await markBuyerRead(db, thread, c.req.valid("json").seq) });
});

app.openapi(createRoute({
  agent: { exposure: "excluded", principals: ["customer"], sensitive: true, reason: NOT_FOR_AGENTS },
  method: "get",
  path: "/orders/{id}/conversation",
  tags: ["Customer Auth"],
  summary: "Read an owned order's conversation, or null before anyone wrote",
  request: { params: orderParam, query: buyerMessagePageQuerySchema },
  responses: { 200: jsonResponse("The order thread", nullableThreadEnvelope), ...errorResponses },
}), async (c) => {
  setPrivateNoStoreHeaders(c);
  const { actor } = await customerActor(c);
  const db = c.get("db");
  const orderId = c.req.valid("param").id;
  await assertBuyerOrderAccess(db, actor, orderId);
  const thread = await readOrderThread(db, orderId);
  const conversation = thread && thread.lastSeq > 0
    ? await getBuyerConversationView(db, thread, { ...c.req.valid("query"), scope: buyerTranslation(c) })
    : null;
  return ok(c, { conversation });
});

app.openapi(createRoute({
  agent: { exposure: "excluded", principals: ["customer"], sensitive: true, reason: NOT_FOR_AGENTS },
  method: "post",
  path: "/orders/{id}/conversation/read",
  tags: ["Customer Auth"],
  summary: "Mark an owned order's conversation read up to a displayed message",
  request: { params: orderParam, body: jsonBody(readBodySchema) },
  responses: { 200: jsonResponse("Read marker", successEnvelope(z.object({ readSeq: z.number().int() }))), ...errorResponses },
}), async (c) => {
  setPrivateNoStoreHeaders(c);
  const { actor } = await customerActor(c);
  const db = c.get("db");
  const orderId = c.req.valid("param").id;
  await assertBuyerOrderAccess(db, actor, orderId);
  const thread = await readOrderThread(db, orderId);
  if (!thread) throw new NotFoundError("Conversation not found");
  return ok(c, { readSeq: await markBuyerRead(db, thread, c.req.valid("json").seq) });
});

app.openapi(createRoute({
  agent: { exposure: "excluded", principals: ["customer"], sensitive: true, reason: NOT_FOR_AGENTS, idempotency: "required" },
  method: "post",
  path: "/orders/{id}/conversation",
  tags: ["Customer Auth"],
  summary: "Post on an owned order's conversation (starts it on the first message)",
  request: { params: orderParam, body: jsonBody(buyerPostBodySchema) },
  responses: { 201: jsonResponse("Posted; the thread after the post", threadEnvelope), ...writeResponses },
}), async (c) => {
  setPrivateNoStoreHeaders(c);
  const { customerId, actor } = await customerActor(c);
  const db = c.get("db");
  const orderId = c.req.valid("param").id;
  const body = c.req.valid("json");
  await assertBuyerOrderAccess(db, actor, orderId);
  await enforceBuyerWriteLimits(c, "post", { customerId });
  const posted = await postBuyerOrderMessage(db, orderId, {
    actor,
    body: body.body,
    topic: body.topic,
    clientMessageKey: body.clientMessageKey,
    attachmentIds: body.attachmentIds,
  }, { send: notificationSender(c) });
  const thread = await resolveBuyerThread(db, actor, posted.conversationId);
  return created(c, { conversation: await getBuyerConversationView(db, thread) });
});

app.openapi(createRoute({
  agent: { exposure: "excluded", principals: ["customer"], sensitive: true, reason: NOT_FOR_AGENTS },
  method: "post",
  path: "/conversation-attachments",
  tags: ["Customer Auth"],
  summary: "Upload one image (JPEG, PNG or WebP, 5 MB or less) for a conversation",
  description: "Multipart form with `file` and either `conversationId` or `orderId` (the owned order whose thread to use). The image is re-encoded to WebP (metadata removed) and stays private; attach it by id on the next post within an hour.",
  request: { body: { required: true, ...attachmentUploadRequest } },
  responses: { 201: jsonResponse("Staged attachment", successEnvelope(attachmentUploadResponseSchema)), ...writeResponses },
}), async (c) => {
  setPrivateNoStoreHeaders(c);
  const { customerId, actor } = await customerActor(c);
  const db = c.get("db");
  const form = await readAttachmentForm(c);
  const conversationId = formText(form, "conversationId");
  const orderId = formText(form, "orderId");
  if (!conversationId && !orderId) throw new ValidationError("Say which conversation the image is for.");
  const thread = conversationId
    ? await resolveBuyerThread(db, actor, conversationId)
    : await (async () => {
      await assertBuyerOrderAccess(db, actor, orderId!);
      return getOrCreateOrderThread(db, orderId!);
    })();
  await enforceBuyerWriteLimits(c, "upload", { customerId });
  const image = await readAttachmentImage(form);
  const staged = await stageConversationAttachment(db, c.env.BUCKET, { conversationId: thread.id, actor, ...image });
  return created(c, { attachmentId: staged.id, ...staged });
});

app.openapi(createRoute({
  method: "delete",
  path: "/conversation-attachments/{attachmentId}",
  operationId: "storefront.customer_auth_conversation_attachment.delete",
  agent: { exposure: "excluded", principals: ["customer"], sensitive: true, reason: NOT_FOR_AGENTS },
  tags: ["Customer Auth"],
  summary: "Release one of the buyer's own uploaded images that no message or claim took",
  description: "The storefront releases what a refused send staged, so unsent images never hold new ones back. An image already sent, or another buyer's, is not found.",
  request: { params: z.object({ attachmentId: conversationAttachmentIdSchema }) },
  responses: { 200: jsonResponse("Released", successEnvelope(z.object({ released: z.literal(true) }))), ...errorResponses },
}), async (c) => {
  setPrivateNoStoreHeaders(c);
  const { actor } = await customerActor(c);
  await discardStagedConversationAttachment(c.get("db"), c.env.BUCKET, { attachmentId: c.req.valid("param").attachmentId, actor });
  return ok(c, { released: true as const });
});

app.openapi(createRoute({
  agent: { exposure: "excluded", principals: ["customer"], sensitive: true, reason: NOT_FOR_AGENTS },
  method: "get",
  path: "/conversations/{id}/attachments/{attachmentId}",
  tags: ["Customer Auth"],
  summary: "Read one image of a conversation",
  request: { params: conversationParam.extend({ attachmentId: conversationAttachmentIdSchema }) },
  responses: {
    200: { description: "The re-encoded image", content: { "image/webp": { schema: z.string().openapi({ format: "binary" }) } } },
    ...errorResponses,
  },
}), async (c) => {
  const { actor } = await customerActor(c);
  const db = c.get("db");
  const { id, attachmentId } = c.req.valid("param");
  const thread = await resolveBuyerThread(db, actor, id);
  const attachment = await resolveConversationAttachment(db, { conversationId: thread.id, attachmentId, reader: actor });
  return serveConversationAttachment(c.env, attachment);
});

app.openapi(createRoute({
  method: "get",
  path: "/conversations/{id}/cart-share",
  operationId: "storefront.customer_auth_conversation_cart_share.get",
  agent: { exposure: "excluded", principals: ["customer"], sensitive: true, reason: NOT_FOR_AGENTS },
  tags: ["Customer Auth"],
  summary: "Read the explicitly shared cart for a conversation",
  request: { params: conversationParam },
  responses: { 200: jsonResponse("Shared cart or null", successEnvelope(z.object({ cartShare: cartShareSchema.nullable() }))), ...errorResponses },
}), async (c) => {
  setPrivateNoStoreHeaders(c);
  const { actor } = await customerActor(c);
  const db = c.get("db");
  const thread = await resolveBuyerThread(db, actor, c.req.valid("param").id);
  const share = await readConversationCartShare(db, thread.id);
  return ok(c, { cartShare: share ? await projectConversationCartShare(db, share, { orderId: thread.orderId }) : null });
});

app.openapi(createRoute({
  method: "put",
  path: "/conversations/{id}/cart-share",
  operationId: "storefront.customer_auth_conversation_cart_share.put",
  agent: { exposure: "excluded", principals: ["customer"], sensitive: true, reason: NOT_FOR_AGENTS, revision: "required" },
  tags: ["Customer Auth"],
  summary: "Explicitly share or update cart details for a conversation",
  request: { params: conversationParam, body: jsonBody(cartSharePutBodySchema) },
  responses: { 200: jsonResponse("The shared cart", successEnvelope(z.object({ cartShare: cartShareSchema }))), ...writeResponses },
}), async (c) => {
  setPrivateNoStoreHeaders(c);
  const { customerId, actor } = await customerActor(c);
  const db = c.get("db");
  const thread = await resolveBuyerThread(db, actor, c.req.valid("param").id);
  await enforceBuyerWriteLimits(c, "cart-share", { customerId });
  const body = c.req.valid("json");
  const lines = await prepareConversationCartLines(db, body.lines, { orderId: thread.orderId });
  const share = await shareConversationCart(db, actor, thread.id, { lines, expectedVersion: body.expectedVersion });
  return ok(c, { cartShare: await projectConversationCartShare(db, share, { orderId: thread.orderId }) });
});

app.openapi(createRoute({
  method: "delete",
  path: "/conversations/{id}/cart-share",
  operationId: "storefront.customer_auth_conversation_cart_share.delete",
  agent: { exposure: "excluded", principals: ["customer"], sensitive: true, reason: NOT_FOR_AGENTS, revision: "required" },
  tags: ["Customer Auth"],
  summary: "Withdraw the shared cart for a conversation",
  request: { params: conversationParam, body: jsonBody(cartShareDeleteBodySchema) },
  responses: { 200: jsonResponse("The withdrawn cart", successEnvelope(z.object({ cartShare: cartShareSchema }))), ...writeResponses },
}), async (c) => {
  setPrivateNoStoreHeaders(c);
  const { customerId, actor } = await customerActor(c);
  const db = c.get("db");
  const thread = await resolveBuyerThread(db, actor, c.req.valid("param").id);
  await enforceBuyerWriteLimits(c, "cart-share", { customerId });
  const share = await withdrawConversationCart(db, actor, thread.id, c.req.valid("json").expectedVersion);
  return ok(c, { cartShare: await projectConversationCartShare(db, share, { orderId: thread.orderId }) });
});

app.openapi(createRoute({
  method: "get",
  path: "/orders/{id}/conversation/cart-share",
  operationId: "storefront.customer_auth_order_conversation_cart_share.get",
  agent: { exposure: "excluded", principals: ["customer"], sensitive: true, reason: NOT_FOR_AGENTS },
  tags: ["Customer Auth"],
  summary: "Read the explicitly shared cart for an owned order",
  request: { params: orderParam },
  responses: { 200: jsonResponse("Shared cart or null", successEnvelope(z.object({ cartShare: cartShareSchema.nullable() }))), ...errorResponses },
}), async (c) => {
  setPrivateNoStoreHeaders(c);
  const { actor } = await customerActor(c);
  const db = c.get("db");
  const orderId = c.req.valid("param").id;
  await assertBuyerOrderAccess(db, actor, orderId);
  const thread = await readOrderThread(db, orderId);
  const share = thread ? await readConversationCartShare(db, thread.id) : null;
  return ok(c, { cartShare: share ? await projectConversationCartShare(db, share, { orderId }) : null });
});

app.openapi(createRoute({
  method: "put",
  path: "/orders/{id}/conversation/cart-share",
  operationId: "storefront.customer_auth_order_conversation_cart_share.put",
  agent: { exposure: "excluded", principals: ["customer"], sensitive: true, reason: NOT_FOR_AGENTS, revision: "required" },
  tags: ["Customer Auth"],
  summary: "Explicitly share or update cart details for an owned order",
  request: { params: orderParam, body: jsonBody(cartSharePutBodySchema) },
  responses: { 200: jsonResponse("The shared cart", successEnvelope(z.object({ cartShare: cartShareSchema }))), ...writeResponses },
}), async (c) => {
  setPrivateNoStoreHeaders(c);
  const { customerId, actor } = await customerActor(c);
  const db = c.get("db");
  const orderId = c.req.valid("param").id;
  await assertBuyerOrderAccess(db, actor, orderId);
  await enforceBuyerWriteLimits(c, "cart-share", { customerId });
  const body = c.req.valid("json");
  const lines = await prepareConversationCartLines(db, body.lines, { orderId });
  const thread = await getOrCreateOrderThread(db, orderId);
  const share = await shareConversationCart(db, actor, thread.id, { lines, expectedVersion: body.expectedVersion });
  return ok(c, { cartShare: await projectConversationCartShare(db, share, { orderId }) });
});

app.openapi(createRoute({
  method: "delete",
  path: "/orders/{id}/conversation/cart-share",
  operationId: "storefront.customer_auth_order_conversation_cart_share.delete",
  agent: { exposure: "excluded", principals: ["customer"], sensitive: true, reason: NOT_FOR_AGENTS, revision: "required" },
  tags: ["Customer Auth"],
  summary: "Withdraw the shared cart for an owned order",
  request: { params: orderParam, body: jsonBody(cartShareDeleteBodySchema) },
  responses: { 200: jsonResponse("The withdrawn cart", successEnvelope(z.object({ cartShare: cartShareSchema }))), ...writeResponses },
}), async (c) => {
  setPrivateNoStoreHeaders(c);
  const { customerId, actor } = await customerActor(c);
  const db = c.get("db");
  const orderId = c.req.valid("param").id;
  await assertBuyerOrderAccess(db, actor, orderId);
  const thread = await readOrderThread(db, orderId);
  if (!thread) throw new NotFoundError("Conversation not found");
  await enforceBuyerWriteLimits(c, "cart-share", { customerId });
  const share = await withdrawConversationCart(db, actor, thread.id, c.req.valid("json").expectedVersion);
  return ok(c, { cartShare: await projectConversationCartShare(db, share, { orderId }) });
});

export { app as customerConversationRoutes };
