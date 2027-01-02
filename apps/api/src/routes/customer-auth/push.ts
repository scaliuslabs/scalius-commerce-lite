// The signed-in buyer's Web Push (packages/plugin-sdk/docs/apps.md, "Push"): the
// VAPID key the account page subscribes with, whether this browser is
// subscribed, and subscribe and unsubscribe. Order notifications and apps
// (`ctx.messaging.push`) send to these browsers.
import { OpenAPIHono, z } from "@hono/zod-openapi";
import { createRoute } from "../../openapi/route";
import {
  deletePushSubscription,
  hasPushSubscription,
  parsePushSubscription,
  pushAddress,
  savePushSubscription,
  webPushPublicKey,
  webPushSender,
} from "@scalius/core/modules/notifications";
import { jsonBody, jsonResponse, successEnvelope } from "../../schemas/responses";
import { ok } from "../../utils/api-response";
import { requireAccountId } from "./shared";

const app = new OpenAPIHono<{ Bindings: Env }>();

const stateSchema = z.object({
  publicKey: z.string().nullable(),
  /** The store can send (a master secret and an https store or dashboard address). */
  available: z.boolean(),
  /** This browser (the `endpoint` asked about) is subscribed to this account, at the store's address in use. */
  subscribed: z.boolean(),
});

app.openapi(createRoute({
  method: "post",
  path: "/push/state",
  operationId: "storefront.customer_auth_push.state",
  // A browser subscribes itself on the hosted account page; an agent has no browser to subscribe.
  agent: { exposure: "excluded", principals: ["customer"], reason: "Customer-cookie Web Push state for the hosted account page and this browser." },
  tags: ["Customer Auth"],
  summary: "Web Push for this account and browser",
  description: "POST so the browser's endpoint stays out of URLs and logs.",
  request: { body: jsonBody(z.object({ endpoint: z.string().max(2048).optional() }).strict()) },
  responses: { 200: jsonResponse("Web Push state", successEnvelope(stateSchema)) },
}), async (c) => {
  const customerId = await requireAccountId(c);
  const { endpoint } = c.req.valid("json");
  const [publicKey, sender, subscribed] = await Promise.all([
    webPushPublicKey(c.env),
    webPushSender(c.env),
    endpoint ? hasPushSubscription(c.get("db"), { audience: "customer", customerId }, endpoint, pushAddress(c.env, "customer")) : Promise.resolve(false),
  ]);
  return ok(c, { publicKey, available: Boolean(publicKey && sender), subscribed });
});

app.openapi(createRoute({
  method: "post",
  path: "/push/subscribe",
  operationId: "storefront.customer_auth_push.subscribe",
  agent: {
    exposure: "excluded",
    principals: ["customer"],
    reason: "The buyer subscribes their own browser (its push endpoint and keys) on the hosted account page.",
  },
  tags: ["Customer Auth"],
  summary: "Get this account's notifications in this browser",
  request: {
    body: jsonBody(z.object({
      endpoint: z.string().max(2048),
      keys: z.object({ p256dh: z.string().max(120), auth: z.string().max(40) }),
      deviceLabel: z.string().max(200).optional(),
    })),
  },
  responses: { 200: jsonResponse("Subscribed", successEnvelope(z.object({ subscribed: z.literal(true) }))) },
}), async (c) => {
  const customerId = await requireAccountId(c);
  await savePushSubscription(c.get("db"), { audience: "customer", customerId }, parsePushSubscription(c.req.valid("json")), { origin: c.req.header("origin"), env: c.env });
  return ok(c, { subscribed: true as const });
});

app.openapi(createRoute({
  method: "post",
  path: "/push/unsubscribe",
  operationId: "storefront.customer_auth_push.unsubscribe",
  agent: { exposure: "excluded", principals: ["customer"], reason: "The buyer removes their own browser on the hosted account page." },
  tags: ["Customer Auth"],
  summary: "Stop this account's notifications in this browser",
  request: { body: jsonBody(z.object({ endpoint: z.string().max(2048) }).strict()) },
  responses: { 200: jsonResponse("Unsubscribed", successEnvelope(z.object({ subscribed: z.literal(false) }))) },
}), async (c) => {
  const customerId = await requireAccountId(c);
  await deletePushSubscription(c.get("db"), { audience: "customer", customerId }, c.req.valid("json").endpoint);
  return ok(c, { subscribed: false as const });
});

export { app as customerPushRoutes };
