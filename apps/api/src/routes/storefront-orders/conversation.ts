// Guest order conversation routes (Wave A §6.1). The receipt proof travels in
// the X-Receipt-Token header (or the JSON body of a post), never the URL; the
// storefront keeps it in an HttpOnly cookie and adds the header server-side.
// Guests can only use their order's thread (§15 q6).
import { OpenAPIHono, z } from "@hono/zod-openapi";
import { createRoute } from "../../openapi/route";
import { NOT_FOR_AGENTS, registerOrderThreadRoutes } from "../buyer-thread-routes";
import { setPrivateNoStoreHeaders } from "../customer-auth/shared";
import type { Context } from "hono";
import {
  getOrCreateOrderThread,
  readOrderThread,
  resolveBuyerThread,
  resolveConversationAttachment,
  stageConversationAttachment,
  discardStagedConversationAttachment,
  type ConversationActor,
} from "@scalius/core/modules/conversations";
import { created, ok } from "../../utils/api-response";
import {
  errorResponses,
  jsonResponse,
  serviceUnavailableResponse,
  successEnvelope,
} from "../../schemas/responses";
import {
  attachmentUploadRequest,
  attachmentUploadResponseSchema,
  conversationAttachmentIdSchema,
} from "../../schemas/conversations";
import { validateReceiptToken } from "../../utils/order-receipt-token";
import {
  enforceBuyerWriteLimits,
  formText,
  readAttachmentImage,
  readAttachmentForm,
  serveConversationAttachment,
} from "../../utils/conversation-http";
import { NotFoundError } from "../../utils/api-error";

const app = new OpenAPIHono<{ Bindings: Env }>();

const RECEIPT_TOKEN_HEADER = "X-Receipt-Token";
const orderIdParam = z.object({ id: z.string().trim().min(1).max(128) });
const receiptHeaders = z.object({ "x-receipt-token": z.string().optional() });

/** Validates the receipt proof for this order and returns the guest actor. */
async function receiptActor(
  c: Context<{ Bindings: Env }>,
  orderId: string,
  bodyToken?: string,
): Promise<ConversationActor> {
  const token = c.req.header(RECEIPT_TOKEN_HEADER)?.trim() || bodyToken?.trim() || undefined;
  await validateReceiptToken(c.get("db"), orderId, token);
  return { kind: "guest_receipt", orderId };
}

app.openapi(createRoute({
  agent: { exposure: "excluded", principals: ["visitor"], sensitive: true, reason: NOT_FOR_AGENTS },
  method: "post",
  path: "/receipt/{id}/conversation-attachments",
  tags: ["Orders"],
  summary: "Upload one image (JPEG, PNG or WebP, 5 MB or less) for the order's conversation",
  description: "Multipart form with `file`. The image is re-encoded to WebP (metadata removed) and stays private; attach it by id on the next post within an hour.",
  request: { params: orderIdParam, headers: receiptHeaders, body: { required: true, ...attachmentUploadRequest } },
  responses: {
    201: jsonResponse("Staged attachment", successEnvelope(attachmentUploadResponseSchema)),
    ...errorResponses,
    503: serviceUnavailableResponse,
  },
}), async (c) => {
  setPrivateNoStoreHeaders(c);
  const db = c.get("db");
  const orderId = c.req.valid("param").id;
  const form = await readAttachmentForm(c);
  const actor = await receiptActor(c, orderId, formText(form, "token") ?? undefined);
  await enforceBuyerWriteLimits(c, "upload", { orderId });
  const image = await readAttachmentImage(form);
  const thread = await getOrCreateOrderThread(db, orderId);
  const staged = await stageConversationAttachment(db, c.env.BUCKET, { conversationId: thread.id, actor, ...image });
  return created(c, { attachmentId: staged.id, ...staged });
});

app.openapi(createRoute({
  method: "delete",
  path: "/receipt/{id}/conversation-attachments/{attachmentId}",
  operationId: "storefront.orders_receipt_conversation_attachment.delete",
  agent: { exposure: "excluded", principals: ["visitor"], sensitive: true, reason: NOT_FOR_AGENTS },
  tags: ["Orders"],
  summary: "Release one of the buyer's own uploaded images that no message or claim took, with receipt proof (header only)",
  description: "The storefront releases what a refused send staged, so unsent images never hold new ones back. An image already sent, or one this receipt did not upload, is not found.",
  request: {
    params: orderIdParam.extend({ attachmentId: conversationAttachmentIdSchema }),
    headers: receiptHeaders,
  },
  responses: {
    200: jsonResponse("Released", successEnvelope(z.object({ released: z.literal(true) }))),
    ...errorResponses,
  },
}), async (c) => {
  setPrivateNoStoreHeaders(c);
  const { id: orderId, attachmentId } = c.req.valid("param");
  const actor = await receiptActor(c, orderId);
  await discardStagedConversationAttachment(c.get("db"), c.env.BUCKET, { attachmentId, actor });
  return ok(c, { released: true as const });
});

app.openapi(createRoute({
  agent: { exposure: "excluded", principals: ["visitor"], sensitive: true, reason: NOT_FOR_AGENTS },
  method: "get",
  path: "/receipt/{id}/conversation/attachments/{attachmentId}",
  tags: ["Orders"],
  summary: "Read one image of the order's conversation with a receipt proof (header only)",
  request: {
    params: orderIdParam.extend({ attachmentId: conversationAttachmentIdSchema }),
    headers: receiptHeaders,
  },
  responses: {
    200: { description: "The re-encoded image", content: { "image/webp": { schema: z.string().openapi({ format: "binary" }) } } },
    ...errorResponses,
  },
}), async (c) => {
  const { id: orderId, attachmentId } = c.req.valid("param");
  const actor = await receiptActor(c, orderId);
  const thread = await readOrderThread(c.get("db"), orderId);
  if (!thread) throw new NotFoundError("Attachment not found");
  await resolveBuyerThread(c.get("db"), actor, thread.id);
  const attachment = await resolveConversationAttachment(c.get("db"), { conversationId: thread.id, attachmentId, reader: actor });
  return serveConversationAttachment(c.env, attachment);
});

registerOrderThreadRoutes(app, {
  path: "/receipt/{id}/conversation",
  tag: "Orders",
  cartShareOperation: "storefront.orders_receipt_conversation_cart_share",
  principal: "visitor",
  thread: "the receipt's order (receipt proof in the header)",
  params: orderIdParam,
  headers: receiptHeaders,
  bodyToken: true,
  open: async (c, orderId, bodyToken) => {
    const actor = await receiptActor(c, orderId, bodyToken);
    const db = c.get("db");
    return { actor, buyer: { orderId }, orderId, find: () => readOrderThread(db, orderId), start: () => getOrCreateOrderThread(db, orderId) };
  },
});

export { app as orderConversationRoutes };
