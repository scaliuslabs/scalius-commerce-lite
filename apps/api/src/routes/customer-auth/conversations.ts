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
  postConversationMessage,
  readOrderThread,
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
  clientMessageKeySchema,
  conversationAttachmentIdSchema,
  conversationIdSchema,
  conversationTopicKeySchema,
  conversationTopicSchema,
} from "../../schemas/conversations";
import {
  enforceBuyerWriteLimits,
  formText,
  readAttachmentImage,
  readAttachmentForm,
  serveConversationAttachment,
} from "../../utils/conversation-http";
import {
  UnauthorizedError,
  ValidationError,
} from "../../utils/api-error";
import { NOT_FOR_AGENTS, registerOrderThreadRoutes, registerThreadRoutes } from "../buyer-thread-routes";
import { requireCustomerSession, setPrivateNoStoreHeaders } from "./shared";
import { notificationSender } from "../../background/notification-sender";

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

registerThreadRoutes(app, {
  path: "/conversations/{id}",
  tag: "Customer Auth",
  cartShareOperation: "storefront.customer_auth_conversation_cart_share",
  principal: "customer",
  thread: "one of the account's threads",
  params: conversationParam,
  open: async (c, id) => {
    const { customerId, actor } = await customerActor(c);
    const thread = await resolveBuyerThread(c.get("db"), actor, id);
    const found = async () => thread;
    return { actor, buyer: { customerId }, orderId: thread.orderId, find: found, start: found };
  },
});

registerOrderThreadRoutes(app, {
  path: "/orders/{id}/conversation",
  tag: "Customer Auth",
  cartShareOperation: "storefront.customer_auth_order_conversation_cart_share",
  principal: "customer",
  thread: "an owned order",
  params: orderParam,
  open: async (c, orderId) => {
    const { customerId, actor } = await customerActor(c);
    const db = c.get("db");
    await assertBuyerOrderAccess(db, actor, orderId);
    return { actor, buyer: { customerId }, orderId, find: () => readOrderThread(db, orderId), start: () => getOrCreateOrderThread(db, orderId) };
  },
});

export { app as customerConversationRoutes };
