// One conversation, reached through a different proof: an account's own
// thread, an account's own order, or an order's receipt. A door says how a
// request proves itself and finds the thread; the routes behind it are the
// same for every door.
import type { OpenAPIHono } from "@hono/zod-openapi";
import { z } from "@hono/zod-openapi";
import type { Context } from "hono";
import {
  markBuyerRead,
  postBuyerOrderMessage,
  readConversationCartShare,
  resolveBuyerThread,
  shareConversationCart,
  withdrawConversationCart,
  type ConversationActor,
  type ThreadRow,
} from "@scalius/core/modules/conversations";
import { createRoute } from "../openapi/route";
import { notificationSender } from "../background/notification-sender";
import { conflictResponse, errorResponses, jsonBody, jsonResponse, serviceUnavailableResponse, successEnvelope } from "../schemas/responses";
import {
  buyerConversationThreadSchema,
  buyerMessagePageQuerySchema,
  buyerPostBodySchema,
  cartShareDeleteBodySchema,
  cartSharePutBodySchema,
  cartShareSchema,
  readBodySchema,
} from "../schemas/conversations";
import { NotFoundError } from "../utils/api-error";
import { created, ok } from "../utils/api-response";
import { prepareConversationCartLines, projectConversationCartShare } from "../utils/conversation-cart-share";
import { enforceBuyerWriteLimits } from "../utils/conversation-http";
import { buyerTranslation, getBuyerConversationView } from "../utils/conversation-view";
import { setPrivateNoStoreHeaders } from "./customer-auth/shared";

type BuyerContext = Context<{ Bindings: Env }>;
type BuyerApp = OpenAPIHono<{ Bindings: Env }>;

export const NOT_FOR_AGENTS = "Buyer-to-store messages and images are the buyer's own words, sent from the hosted account or receipt page; agents never read or write them.";

/** A request that proved it may use this thread. */
interface OpenDoor {
  actor: ConversationActor;
  /** Whose write limits count. */
  buyer: { customerId: string } | { orderId: string };
  orderId: string | null;
  /** The thread, or null while the order has none. */
  find(): Promise<ThreadRow | null>;
  /** The thread, started when the order has none. */
  start(): Promise<ThreadRow>;
}

export interface ThreadDoor {
  path: string;
  tag: string;
  /** The operation id of the door's cart-share routes, before `.get`, `.put` and `.delete`. */
  cartShareOperation: string;
  principal: "customer" | "visitor";
  /** What the thread belongs to, in a summary: "an owned order". */
  thread: string;
  params: z.ZodObject<{ id: z.ZodType<string> }>;
  headers?: z.ZodObject;
  /** The proof may come in the JSON body of a post, as `token`. */
  bodyToken?: true;
  open(c: BuyerContext, id: string, bodyToken?: string): Promise<OpenDoor>;
}

const readMarker = jsonResponse("Read marker", successEnvelope(z.object({ readSeq: z.number().int() })));
const writeResponses = { ...errorResponses, 409: conflictResponse, 503: serviceUnavailableResponse };

const agentOf = (door: ThreadDoor) => ({ exposure: "excluded", principals: [door.principal], sensitive: true, reason: NOT_FOR_AGENTS }) as const;
const requestOf = (door: ThreadDoor) => ({ params: door.params, ...(door.headers ? { headers: door.headers } : {}) });

/** The door's JSON body: with the proof's `token` where it may come in the body. */
function bodyOf<Shape extends z.ZodRawShape>(door: ThreadDoor, schema: z.ZodObject<Shape>): z.ZodObject<Shape> {
  return door.bodyToken ? schema.extend({ token: z.string().max(2048).optional() }).strict() as unknown as z.ZodObject<Shape> : schema;
}
const tokenIn = (body: object) => (body as { token?: string }).token;

async function existing(opened: OpenDoor): Promise<ThreadRow> {
  const thread = await opened.find();
  if (!thread) throw new NotFoundError("Conversation not found");
  return thread;
}

/** Mark read, and the shared cart: every door has them. */
export function registerThreadRoutes(app: BuyerApp, door: ThreadDoor): void {
  app.openapi(createRoute({
    agent: agentOf(door),
    method: "post",
    path: `${door.path}/read`,
    tags: [door.tag],
    summary: `Mark the conversation of ${door.thread} read up to a displayed message`,
    request: { ...requestOf(door), body: jsonBody(bodyOf(door, readBodySchema)) },
    responses: { 200: readMarker, ...errorResponses },
  }), async (c) => {
    setPrivateNoStoreHeaders(c);
    const body = c.req.valid("json");
    const thread = await existing(await door.open(c, c.req.valid("param").id, tokenIn(body)));
    return ok(c, { readSeq: await markBuyerRead(c.get("db"), thread, body.seq) });
  });

  app.openapi(createRoute({
    method: "get",
    path: `${door.path}/cart-share`,
    operationId: `${door.cartShareOperation}.get`,
    agent: agentOf(door),
    tags: [door.tag],
    summary: `Read the explicitly shared cart for ${door.thread}`,
    request: requestOf(door),
    responses: { 200: jsonResponse("Shared cart or null", successEnvelope(z.object({ cartShare: cartShareSchema.nullable() }))), ...errorResponses },
  }), async (c) => {
    setPrivateNoStoreHeaders(c);
    const db = c.get("db");
    const opened = await door.open(c, c.req.valid("param").id);
    const thread = await opened.find();
    const share = thread ? await readConversationCartShare(db, thread.id) : null;
    return ok(c, { cartShare: share ? await projectConversationCartShare(db, share, { orderId: opened.orderId }) : null });
  });

  app.openapi(createRoute({
    method: "put",
    path: `${door.path}/cart-share`,
    operationId: `${door.cartShareOperation}.put`,
    agent: { ...agentOf(door), revision: "required" },
    tags: [door.tag],
    summary: `Explicitly share or update cart details for ${door.thread}`,
    request: { ...requestOf(door), body: jsonBody(cartSharePutBodySchema) },
    responses: { 200: jsonResponse("The shared cart", successEnvelope(z.object({ cartShare: cartShareSchema }))), ...writeResponses },
  }), async (c) => {
    setPrivateNoStoreHeaders(c);
    const db = c.get("db");
    const { actor, buyer, orderId, start } = await door.open(c, c.req.valid("param").id);
    await enforceBuyerWriteLimits(c, "cart-share", buyer);
    const body = c.req.valid("json");
    const lines = await prepareConversationCartLines(db, body.lines, { orderId });
    const share = await shareConversationCart(db, actor, (await start()).id, { lines, expectedVersion: body.expectedVersion });
    return ok(c, { cartShare: await projectConversationCartShare(db, share, { orderId }) });
  });

  app.openapi(createRoute({
    method: "delete",
    path: `${door.path}/cart-share`,
    operationId: `${door.cartShareOperation}.delete`,
    agent: { ...agentOf(door), revision: "required" },
    tags: [door.tag],
    summary: `Withdraw the shared cart for ${door.thread}`,
    request: { ...requestOf(door), body: jsonBody(cartShareDeleteBodySchema) },
    responses: { 200: jsonResponse("The withdrawn cart", successEnvelope(z.object({ cartShare: cartShareSchema }))), ...writeResponses },
  }), async (c) => {
    setPrivateNoStoreHeaders(c);
    const db = c.get("db");
    const opened = await door.open(c, c.req.valid("param").id);
    const thread = await existing(opened);
    await enforceBuyerWriteLimits(c, "cart-share", opened.buyer);
    const share = await withdrawConversationCart(db, opened.actor, thread.id, c.req.valid("json").expectedVersion);
    return ok(c, { cartShare: await projectConversationCartShare(db, share, { orderId: opened.orderId }) });
  });
}

/** An order's thread, which the first message starts: read it and post on it. */
export function registerOrderThreadRoutes(app: BuyerApp, door: ThreadDoor): void {
  registerThreadRoutes(app, door);

  app.openapi(createRoute({
    agent: agentOf(door),
    method: "get",
    path: door.path,
    tags: [door.tag],
    summary: `Read the conversation of ${door.thread}, or null before anyone wrote`,
    request: { ...requestOf(door), query: buyerMessagePageQuerySchema },
    responses: { 200: jsonResponse("The order thread", successEnvelope(z.object({ conversation: buyerConversationThreadSchema.nullable() }))), ...errorResponses },
  }), async (c) => {
    setPrivateNoStoreHeaders(c);
    const db = c.get("db");
    const thread = await (await door.open(c, c.req.valid("param").id)).find();
    const conversation = thread && thread.lastSeq > 0
      ? await getBuyerConversationView(db, thread, { ...c.req.valid("query"), scope: buyerTranslation(c) })
      : null;
    return ok(c, { conversation });
  });

  app.openapi(createRoute({
    agent: { ...agentOf(door), idempotency: "required" },
    method: "post",
    path: door.path,
    tags: [door.tag],
    summary: `Post on the conversation of ${door.thread} (starts it on the first message)`,
    request: { ...requestOf(door), body: jsonBody(bodyOf(door, buyerPostBodySchema)) },
    responses: { 201: jsonResponse("Posted; the thread after the post", successEnvelope(z.object({ conversation: buyerConversationThreadSchema }))), ...writeResponses },
  }), async (c) => {
    setPrivateNoStoreHeaders(c);
    const db = c.get("db");
    const body = c.req.valid("json");
    const { id } = c.req.valid("param");
    const { actor, buyer } = await door.open(c, id, tokenIn(body));
    await enforceBuyerWriteLimits(c, "post", buyer);
    const posted = await postBuyerOrderMessage(db, id, {
      actor,
      body: body.body,
      topic: body.topic,
      clientMessageKey: body.clientMessageKey,
      attachmentIds: body.attachmentIds,
    }, { send: notificationSender(c) });
    const thread = await resolveBuyerThread(db, actor, posted.conversationId);
    return created(c, { conversation: await getBuyerConversationView(db, thread) });
  });
}
