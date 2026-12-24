// Signed-in buyer downloads and licence keys (Wave B design §3.4, §7.1):
// everything the account's orders delivered, a download ticket bound to the
// session token, a licence-key reveal, and a line's delivery message reveal
// (rules/orders/buyer-line-delivery-message.md: the account only, never a
// receipt proof). Private, never cached.
import { OpenAPIHono, z } from "@hono/zod-openapi";
import { createRoute } from "../../openapi/route";
import { listBuyerDownloads, mintDownloadTicket, revealLicenceKey } from "@scalius/core/modules/digital";
import { revealBuyerOrderLineMessage } from "@scalius/core/modules/fulfilment";
import { ok } from "../../utils/api-response";
import { UnauthorizedError } from "../../utils/api-error";
import { getCredentialEncryptionKey } from "../../utils/encryption-key";
import { errorResponses, jsonResponse, serviceUnavailableResponse, successEnvelope } from "../../schemas/responses";
import {
    buyerDigitalLineSchema,
    downloadTicketResponses,
    presentBuyerDigitalLines,
    presentDownloadTicket,
    revealResponses,
    setNoStore,
} from "../storefront-orders/downloads";
import { requireCustomerSession } from "./shared";

const app = new OpenAPIHono<{ Bindings: Env }>();

async function customerAccess(c: Parameters<typeof requireCustomerSession>[0]) {
    const { session, token } = await requireCustomerSession(c);
    if (!session.customerId) throw new UnauthorizedError("Customer profile is incomplete. Please log in again.");
    return { access: { kind: "customer" as const, customerId: session.customerId }, proof: token };
}

app.openapi(createRoute({
    agent: {
      exposure: "excluded",
      principals: ["customer"],
      reason: "Customer-cookie list of delivered files and masked keys. Download tickets and licence keys are bound to the buyer's browser cookie proof and never pass through agent I/O.",
    },
    method: "get",
    path: "/downloads",
    tags: ["Customer Auth"],
    summary: "Downloads and licence keys from the account's orders, newest first",
    responses: { 200: jsonResponse("Delivered items", successEnvelope(z.object({ lines: z.array(buyerDigitalLineSchema) }))), ...errorResponses },
}), async (c) => {
    setNoStore(c);
    const { access } = await customerAccess(c);
    return ok(c, { lines: presentBuyerDigitalLines(await listBuyerDownloads(c.get("db"), access)) });
});

app.openapi(createRoute({
    agent: {
      exposure: "excluded",
      principals: ["customer"],
      reason: "Counts a download and mints a ticket bound to the session cookie. Download tickets and licence keys are bound to the buyer's browser cookie proof and never pass through agent I/O.",
    },
    method: "post",
    path: "/downloads/{entitlementId}/ticket",
    tags: ["Customer Auth"],
    summary: "Count one download of a file and get its short-lived, cookie-bound link",
    request: { params: z.object({ entitlementId: z.string().min(1).max(80) }) },
    responses: downloadTicketResponses,
}), async (c) => {
    setNoStore(c);
    const { access, proof } = await customerAccess(c);
    const ticket = await mintDownloadTicket(c.get("db"), c.env, { entitlementId: c.req.valid("param").entitlementId, access, proof });
    return ok(c, presentDownloadTicket(ticket, access));
});

app.openapi(createRoute({
    agent: {
      exposure: "excluded",
      principals: ["customer"],
      risk: "security",
      sensitive: true,
      reason: "Returns a plaintext licence key to its owner's browser. Download tickets and licence keys are bound to the buyer's browser cookie proof and never pass through agent I/O.",
    },
    method: "post",
    path: "/licence-keys/{keyId}/reveal",
    tags: ["Customer Auth"],
    summary: "Show one licence key from the account's orders",
    request: { params: z.object({ keyId: z.string().min(1).max(80) }) },
    responses: revealResponses,
}), async (c) => {
    setNoStore(c);
    const { access } = await customerAccess(c);
    return ok(c, await revealLicenceKey(c.get("db"), getCredentialEncryptionKey(c.env as unknown as Record<string, unknown>), {
        keyId: c.req.valid("param").keyId,
        access,
    }));
});

const revealedDeliveryMessageSchema = z.object({
    messageId: z.string(),
    text: z.string().openapi({ description: "Plain text with line breaks; draw it as text, never HTML." }),
    link: z.string().nullable().openapi({ description: "An https:// address; draw it as a plain external link." }),
}).openapi("RevealedDeliveryMessage");

app.openapi(createRoute({
    agent: {
      exposure: "excluded",
      principals: ["customer"],
      risk: "security",
      sensitive: true,
      reason: "Returns a delivery message (a sign-in the store wrote) to its order's signed-in buyer. Download tickets and licence keys are bound to the buyer's browser cookie proof and never pass through agent I/O.",
    },
    method: "post",
    path: "/delivery-messages/{messageId}/reveal",
    tags: ["Customer Auth"],
    summary: "Show a delivery message the store wrote on one of the account's order lines",
    description: "Only for the signed-in account that owns the order, once it is paid, while it is not cancelled, refunded, returned or on hold. Anything else is the same 404.",
    request: { params: z.object({ messageId: z.string().min(1).max(80) }) },
    responses: {
        200: jsonResponse("The message", successEnvelope(revealedDeliveryMessageSchema)),
        ...errorResponses,
        503: serviceUnavailableResponse,
    },
}), async (c) => {
    setNoStore(c);
    const { access } = await customerAccess(c);
    return ok(c, await revealBuyerOrderLineMessage(c.get("db"), getCredentialEncryptionKey(c.env as unknown as Record<string, unknown>), {
        messageId: c.req.valid("param").messageId,
        customerId: access.customerId,
    }));
});

export { app as customerDownloadRoutes };
