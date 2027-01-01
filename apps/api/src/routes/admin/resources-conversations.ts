// The inbox in the stable app API (operation-registry/README.md), mounted at
// /admin/resources: a helpdesk, CRM or chat app reads
// the store's threads (order, store and chat-channel threads) and their
// lines, staff notes included (`read_conversations`), and replies or adds a
// note (`write_conversations`). The contact's name and address are protected
// customer data: they read null without `read_customer_names` /
// `read_customer_phones`.
//
// A reply is a staff line that names the app (`author: "app"`). It reaches
// the buyer by the thread's own way: email for storefront threads, the chat
// channel for channel threads (sent once through the thread's messaging
// provider after the line commits). `conversations.create_message` takes the
// required Idempotency-Key: a repeat answers the line it first posted.
//
// `conversations.update` assigns a thread, moves its status and sets its topic
// through the dashboard's own writer, under the revision that was read. The
// audit log names the app.
import { z } from "@hono/zod-openapi";
import { createRoute } from "../../openapi/route";
import type { Context } from "hono";
import { eq } from "drizzle-orm";
import { conversationMessages, conversations } from "@scalius/database/schema";
import {
  CONVERSATION_PAGE_MAX,
  conversationMessageRepresentations,
  conversationRepresentations,
  listConversationMessageRows,
  listConversationRows,
  postConversationMessage,
  readChannelContact,
  readConversationRepresentation,
  readThread,
  replayConversationPost,
  writeStaffThread,
  type ThreadRow,
} from "@scalius/core/modules/conversations";
import { keysetCondition } from "@scalius/core/utils/keyset";
import { conversationMessageRepresentationSchema, EVENT_REPRESENTATION_SCHEMAS } from "@scalius/shared/events";
import { MESSAGING_CHANNEL_ID_MAX, MESSAGING_CHANNELS, parseCustomChannelId } from "@scalius/shared/plugins/providers";
import type { ListCursorShape } from "@scalius/shared/pagination";
import { adminRouter } from "./admin-router";
import { CONVERSATION_STATUSES, CONVERSATION_TOPIC_LIMITS } from "@scalius/shared/conversation";
import { idempotencyKeyHeaderSchema, scopedRequestKey } from "./idempotency";
import { requestAppApproverId, requestAppId, requireStaffId } from "./request-actor";
import {
  jsonBody,
  jsonResponse,
  namedSharedSchema,
  successEnvelope,
} from "../../schemas/responses";
import { nextCursorSchema } from "../../utils/bounded-page";
import { created, ok } from "../../utils/api-response";
import { AppError, ForbiddenError, NotFoundError, UnauthorizedError } from "../../utils/api-error";
import { payLinkShownFor, readPayableOrder } from "../../notification-content/message-pay-link";
import { PAY_LINK_MARK, PLUGIN_MESSAGE_LIMITS } from "@scalius/shared/plugins/messaging";
import { keysetRowsPage, resourcePageQueryWith, updatedOrder } from "../../utils/resource-page";
import { executionContextOf } from "../../background/after-response";
import { notificationSender } from "../../background/notification-sender";
import { requestAppProviders } from "../../plugins/providers/app-providers";
import { PERMISSIONS } from "@scalius/core/auth/rbac/permissions";

const app = adminRouter();

app.use("*", async (c, next) => {
  await next();
});

const TAG = "App API - Inbox";
const ConversationResource = namedSharedSchema(EVENT_REPRESENTATION_SCHEMAS.conversation, "ConversationResource");
const ConversationMessageResource = namedSharedSchema(conversationMessageRepresentationSchema, "ConversationMessageResource");
const conversationEnvelope = successEnvelope(z.object({ conversation: ConversationResource }));
const idParam = z.object({ id: z.string().min(1).max(128) });
const LIST_CURSOR: ListCursorShape = { sort: "updatedAt", direction: "asc", kinds: ["number"] };
const LIST_ORDER = updatedOrder(conversations.updatedAt, conversations.id);
const MESSAGE_CURSOR: ListCursorShape = { sort: "seq", direction: "asc", kinds: ["number"] };
const MESSAGE_ORDER = updatedOrder(conversationMessages.seq, conversationMessages.id);

app.openapi(createRoute({
  operationId: "dashboard.resources.conversations.list",
  // The inbox in the app API: reading threads and lines, and replying.
  permission: PERMISSIONS.CONVERSATIONS_VIEW,
  // The inbox (routes/admin/resources-conversations.ts): threads and lines
  // (read_conversations); a reply or note (write_conversations) under a
  // required Idempotency-Key, sent on a chat channel through its provider.
  when: "Use when a helpdesk or CRM app syncs the inbox's threads by updatedAt, or only open, pending, closed or one channel's threads.",
  method: "get",
  path: "/conversations",
  tags: [TAG],
  summary: "List the inbox's threads, least recently updated first",
  description: "Order, store and chat-channel threads (ConversationResource) in (updatedAt, id) order, each with its newest line. `status` narrows to open (waits on the store), pending (waits on the buyer) or closed; `channel` to one chat channel's threads. Start a sync with updatedSince and follow nextCursor; read a thread's lines with conversations.list_messages.",
  request: {
    query: z.object({
      ...resourcePageQueryWith(CONVERSATION_PAGE_MAX, 20),
      status: z.enum(["open", "pending", "closed"]).optional().openapi({ description: "Only threads in this status." }),
      channel: z.union([
        z.enum(MESSAGING_CHANNELS),
        z.string().max(MESSAGING_CHANNEL_ID_MAX).refine((channel) => parseCustomChannelId(channel) !== null, "Use a built-in channel or <app id>:<key>."),
      ]).optional().openapi({ description: "Only this chat channel's threads: a built-in channel (whatsapp, messenger, instagram, telegram, viber) or an app's own `<app id>:<key>`." }),
    }),
  },
  responses: { 200: jsonResponse("A page of threads", successEnvelope(z.object({ conversations: z.array(ConversationResource), nextCursor: nextCursorSchema }))) },
}), async (c) => {
  const query = c.req.valid("query");
  const db = c.get("db");
  const page = await keysetRowsPage({
    shape: LIST_CURSOR,
    after: (cursor) => keysetCondition(LIST_ORDER, cursor),
    db,
    query,
    updated: conversations.updatedAt,
    where: [],
    rows: (after, limit) => listConversationRows(db, {
      ...(query.status ? { status: query.status } : {}),
      ...(query.channel ? { channel: query.channel } : {}),
      ...(after ? { after } : {}),
      limit,
    }),
    load: (rows) => conversationRepresentations(db, rows),
    position: (row) => ({ values: [row.updatedAt], id: row.id }),
    key: { row: (row) => row.id, item: (item) => item.id },
  });
  return ok(c, { conversations: page.items, nextCursor: page.nextCursor });
});

app.openapi(createRoute({
  operationId: "dashboard.resources.conversations.get",
  permission: PERMISSIONS.CONVERSATIONS_VIEW,
  when: "Use when a helpdesk or chat app reads one inbox thread: its status, channel, contact and newest line.",
  method: "get",
  path: "/conversations/{id}",
  tags: [TAG],
  summary: "Get one thread with its newest line",
  description: "A thread as `conversation.message_received` deliveries carry it: its status, channel and contact (protected customer data), assignee and newest line.",
  request: { params: idParam },
  responses: { 200: jsonResponse("The thread", conversationEnvelope) },
}), async (c) => {
  const conversation = await readConversationRepresentation(c.get("db"), c.req.valid("param").id);
  if (!conversation) throw new NotFoundError("Conversation not found");
  return ok(c, { conversation });
});

app.openapi(createRoute({
  operationId: "dashboard.resources.conversations.messages_list",
  permission: PERMISSIONS.CONVERSATIONS_VIEW,
  when: "Use when an app reads a thread's lines in order, staff notes and chat delivery status included.",
  method: "get",
  path: "/conversations/{id}/messages",
  tags: [TAG],
  summary: "List a thread's lines, oldest first",
  description: "Every line of the thread in seq order, staff notes (`visibility: internal`) included, with attachments as references and a chat channel's delivery status. Follow nextCursor; a sync keeps the last seq it read.",
  request: { params: idParam, query: z.object(resourcePageQueryWith(CONVERSATION_PAGE_MAX, 50)).omit({ updatedSince: true }) },
  responses: { 200: jsonResponse("A page of lines", successEnvelope(z.object({ messages: z.array(ConversationMessageResource), nextCursor: nextCursorSchema }))) },
}), async (c) => {
  const db = c.get("db");
  const { id } = c.req.valid("param");
  const query = c.req.valid("query");
  if (!await readThread(db, id)) throw new NotFoundError("Conversation not found");
  const page = await keysetRowsPage({
    shape: MESSAGE_CURSOR,
    after: (cursor) => keysetCondition(MESSAGE_ORDER, cursor),
    query,
    where: [],
    rows: (after, limit) => listConversationMessageRows(db, id, { ...(after ? { after } : {}), limit }),
    load: (rows) => conversationMessageRepresentations(db, rows),
    position: (row) => ({ values: [row.seq], id: row.id }),
    key: { row: (row) => row.id, item: (item) => item.id },
  });
  return ok(c, { messages: page.items, nextCursor: page.nextCursor });
});

/** Speaking for the store: the key is required, so a retry after a lost response never posts twice. */
const messageKeyHeaders = z.object({
  "idempotency-key": idempotencyKeyHeaderSchema.shape["idempotency-key"].unwrap().openapi({
    description: "Required: one key posts one line; a repeat with the same body answers it.",
  }),
});

const MessageCreateInput = z.object({
  body: z.string().min(1).max(5000).openapi({ description: "The text. A public reply reaches the buyer by the thread's own way: email for storefront threads, the chat channel for channel threads." }),
  visibility: z.enum(["public", "internal"]).default("public").openapi({ description: "`internal`: a staff note the buyer never sees." }),
  payLink: z.string().trim().min(1).max(128).optional().openapi({
    description: "An order of this thread's buyer: the store writes its private pay link where `body` says `{payLink}`, as the reply leaves. Only in a chat-channel thread; needs read_orders. The link is never answered: the line reads back with a word in its place.",
  }),
}).strict().superRefine((value, ctx) => {
  const marked = value.body.includes(PAY_LINK_MARK);
  const wrong = (path: "body" | "payLink", message: string) => ctx.addIssue({ code: "custom", path: [path], message });
  if (value.payLink === undefined) {
    if (marked) wrong("payLink", `The words hold ${PAY_LINK_MARK}: name the order in payLink as well.`);
  } else if (!marked) wrong("body", `Write ${PAY_LINK_MARK} where the link goes.`);
  else if (value.visibility !== "public") wrong("payLink", "A note reaches nobody who could pay: leave payLink out.");
  else if (value.body.length > PLUGIN_MESSAGE_LIMITS.chatChars) wrong("body", `A message with a pay link is at most ${PLUGIN_MESSAGE_LIMITS.chatChars} characters.`);
});

/** Who posts: an app (named on the line, standing on its approver) or the signed-in staff member. */
function poster(c: Context): { actor: { kind: "staff"; userId: string }; authorAppId: string | null } {
  const appId = requestAppId(c);
  if (!appId) return { actor: { kind: "staff", userId: requireStaffId(c, "Sign in again to use the inbox.") }, authorAppId: null };
  const approver = requestAppApproverId(c);
  if (!approver) throw new UnauthorizedError("The app's approval could not be read. Approve the app again.");
  return { actor: { kind: "staff", userId: approver }, authorAppId: appId };
}

/** Refuses a pay link the thread's buyer may not be sent; the reply notification makes the link. */
async function assertPayLinkOfThread(c: Context, thread: ThreadRow, orderId: string): Promise<void> {
  const db = c.get("db");
  const contact = thread.channel ? await readChannelContact(db, thread.id) : null;
  if (!contact) {
    throw new AppError(422, "pay_link_refused", "The buyer reads this thread on their order page, which has its own way to pay: leave payLink out.", { reason: "no_chat_channel" });
  }
  const found = await readPayableOrder({ db, env: c.env, ctx: executionContextOf(c) }, orderId, { ...(thread.channel === "whatsapp" ? { phone: contact.contactKey } : {}), conversationId: thread.id });
  if ("refused" in found) throw new AppError(422, "pay_link_refused", PAY_LINK_REFUSED[found.refused], { reason: found.refused });
}
const PAY_LINK_REFUSED = {
  not_their_order: "That order is not this buyer's.",
  nothing_to_pay: "That order is paid or closed: there is nothing to pay.",
  not_payable: "That order can't be paid by a link now: no online payment method the store has on can take it, a card is held for it, or its checkout ran out.",
  links_off: "Staff turned that order's payment links off.",
} as const;

app.openapi(createRoute({
  operationId: "dashboard.resources.conversations.messages_create",
  permission: PERMISSIONS.CONVERSATIONS_REPLY,
  agent: { openWorld: true, idempotency: "required", batch: "forbidden" },
  when: "Use when an app replies to a buyer in an inbox thread (by email or on the thread's chat channel) or adds a staff note.",
  method: "post",
  path: "/conversations/{id}/messages",
  tags: [TAG],
  summary: "Reply in a thread or add a staff note",
  description: "Posts one line for the store: a public reply (the thread then waits on the buyer) or an internal note. An app's line names the app and leaves the thread's status as it is (conversations.update sets it). A reply in a chat-channel thread is sent as text through the thread's messaging provider once the line is saved; its `delivery.status` moves from pending to sent (or failed). A thread whose channel has no ready provider refuses a public reply with 422 conversation_channel_unavailable. `payLink` puts an order's private pay link into a chat reply (422 pay_link_refused, details.reason, when there is none to send). Requires an Idempotency-Key: a repeat with the same body answers the first line; another body is 409.",
  request: { params: idParam, headers: messageKeyHeaders, body: jsonBody(MessageCreateInput) },
  responses: {
    200: jsonResponse("The line this key already posted", successEnvelope(z.object({ conversation: ConversationResource, message: ConversationMessageResource }))),
    201: jsonResponse("The line and the thread after it", successEnvelope(z.object({ conversation: ConversationResource, message: ConversationMessageResource }))),
  },
  errors: [409],
}), async (c) => {
  const db = c.get("db");
  const { id } = c.req.valid("param");
  const body = c.req.valid("json");
  const thread = await readThread(db, id);
  if (!thread) throw new NotFoundError("Conversation not found");
  const { actor, authorAppId } = poster(c);
  if (thread.channel && body.visibility === "public") {
    // Refused before anything is written: a reply nobody can carry is not a reply.
    const contact = await readChannelContact(db, thread.id);
    const choice = contact ? await requestAppProviders(c).resolve("messaging", contact.providerId) : null;
    if (!choice?.provider) {
      throw new AppError(422, "conversation_channel_unavailable",
        choice?.issue ?? "This chat's messaging app is not available. Add an internal note, or set the app up first.", { conversationId: thread.id });
    }
  }
  // An app sends a link under read_orders, as on ctx.messaging; staff under the right that sends one from the order page.
  if (body.payLink !== undefined && !(c.get("adminPermissions") as ReadonlySet<string> | undefined)?.has(authorAppId ? PERMISSIONS.ORDERS_VIEW : PERMISSIONS.ORDERS_EDIT)) {
    throw new ForbiddenError(authorAppId ? "A pay link needs the read_orders scope." : "You do not have permission to send a payment link.");
  }
  const reply = {
    actor,
    authorAppId,
    // The thread keeps a word where the link stands.
    body: body.payLink === undefined ? body.body : body.body.replaceAll(PAY_LINK_MARK, await payLinkShownFor(db, body.payLink)),
    ...(body.payLink === undefined ? {} : { payLink: body.payLink }),
    visibility: body.visibility,
    clientMessageKey: await scopedRequestKey(c, "dashboard.resources.conversations.messages_create", c.req.valid("header")["idempotency-key"]),
  };
  // A repeat answers the line it posted, whatever became of its order since.
  const replay = body.payLink === undefined ? null : await replayConversationPost(db, thread.id, reply);
  if (body.payLink !== undefined && !replay) await assertPayLinkOfThread(c, thread, body.payLink);
  const posted = replay ?? await postConversationMessage(db, thread, reply, { send: notificationSender(c) });
  const [conversation, line] = await Promise.all([
    readConversationRepresentation(db, thread.id),
    db.select().from(conversationMessages).where(eq(conversationMessages.id, posted.messageId)).get(),
  ]);
  const [message] = await conversationMessageRepresentations(db, line ? [line] : []);
  const answer = { conversation: conversation!, message: message! };
  return posted.created ? created(c, answer) : ok(c, answer);
});

app.openapi(createRoute({
  operationId: "dashboard.resources.conversations.update",
  permission: PERMISSIONS.CONVERSATIONS_REPLY,
  agent: { revision: "required", batch: "forbidden" },
  when: "Use when an app hands an inbox thread to a teammate, takes them off it, closes, reopens or parks it, or files it under a topic.",
  method: "patch",
  path: "/conversations/{id}",
  tags: [TAG],
  summary: "Assign a thread, set its status or its topic",
  description: "Changes the fields sent, together or not at all, under the revision read; a thread changed since (a new message changes it too) is refused with 409 conversation_revision_conflict and nothing changes. A status is the inbox's own: `open` waits on the store, `pending` on the buyer, `closed` is done until the buyer writes again; setting the one it has changes nothing. The assignee is an active teammate who may reply to conversations. A topic is one of the store's keys: any other is 400 validation_error, whose details.allowed lists them.",
  request: {
    params: idParam,
    headers: idempotencyKeyHeaderSchema,
    body: jsonBody(z.object({
      expectedRevision: z.number().int().min(1).openapi({ description: "The thread's `revision` you read." }),
      status: z.enum(CONVERSATION_STATUSES).optional(),
      assigneeUserId: z.string().min(1).max(128).nullable().optional().openapi({ description: "A staff member's id (staff.list), or null for nobody." }),
      topic: z.string().min(1).max(CONVERSATION_TOPIC_LIMITS.keyLength).nullable().optional().openapi({ description: "One of the store's topic keys, or null for none." }),
    }).strict().refine((body) => body.status !== undefined || body.assigneeUserId !== undefined || body.topic !== undefined, "Send a status, an assigneeUserId or a topic.")),
  },
  responses: { 200: jsonResponse("The thread after the change", conversationEnvelope) },
  errors: [409],
}), async (c) => {
  const db = c.get("db");
  const { id } = c.req.valid("param");
  const { expectedRevision, ...change } = c.req.valid("json");
  await writeStaffThread(db, id, { version: expectedRevision, ...change });
  return ok(c, { conversation: (await readConversationRepresentation(db, id))! });
});

export { app as adminResourceConversationRoutes };
