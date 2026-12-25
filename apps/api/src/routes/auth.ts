import { OpenAPIHono, z } from "@hono/zod-openapi";
import { createRoute } from "../openapi/route";
import { generateToken } from "../utils/jwt";
import { firebaseDocument } from "@scalius/core/modules/settings";
import { getCredentialEncryptionKey } from "../utils/encryption-key";
import { UnauthorizedError } from "../utils/api-error";
import { errorResponses, jsonResponse, successEnvelope } from "../schemas/responses";

import { ok } from "../utils/api-response";
import { timingSafeCompare } from "../utils/timing-safe";

const app = new OpenAPIHono<{ Bindings: Env }>();

// ─── GET /token ──────────────────────────────────────────────────────────────

const getTokenRoute = createRoute({
  agent: {
    exposure: "excluded",
    principals: ["internal"],
    risk: "security",
    limits: { request: 16_384, response: 16_384 },
    sensitive: true,
    reason: "Static X-API-Token exchange that mints a short-lived service JWT; it is infrastructure authentication, not an agent grant or merchant capability, and its bearer output must not enter agent results.",
  },
  method: "get",
  path: "/token",
  tags: ["Auth"],
  summary: "Get JWT token for service-to-service communication",
  responses: { 200: jsonResponse("Token generated", successEnvelope(z.object({ token: z.string() }))), ...errorResponses },
});

app.openapi(getTokenRoute, async (c) => {
  // API_TOKEN is derived from SCALIUS_SECRET at Worker entry; it is never a
  // placeholder. Fail closed when the composed env does not carry it.
  const API_TOKEN = c.env.API_TOKEN;

  if (typeof API_TOKEN !== "string" || API_TOKEN.length === 0) {
    console.error("API_TOKEN is not available in the runtime env; SCALIUS_SECRET derivation did not run.");
    throw new UnauthorizedError("Service token endpoint is not configured");
  }

  const apiToken = c.req.header("X-API-Token");

  if (!apiToken || !(await timingSafeCompare(apiToken, API_TOKEN))) {
    throw new UnauthorizedError("Invalid API token");
  }

  const token = await generateToken({
    id: "system",
    email: "system@internal",
    name: "System Service",
    role: "system"
  }, undefined, c.env);

  return ok(c, { token });
});

// ─── GET /firebase-config ────────────────────────────────────────────────────

const firebaseConfigRoute = createRoute({
  agent: {
    exposure: "excluded",
    principals: ["internal"],
    reason: "Public Firebase browser and worker bootstrap configuration; not a semantic merchant or storefront action.",
  },
  method: "get",
  path: "/firebase-config",
  tags: ["Auth"],
  summary: "Get public Firebase config for client setup",
  responses: { 200: jsonResponse("Firebase config", successEnvelope(z.object({}).passthrough())), ...errorResponses },
});

app.openapi(firebaseConfigRoute, async (c) => {
  const { publicConfig } = await firebaseDocument.read(c.get("db"), {
    encryptionKey: getCredentialEncryptionKey(c.env as unknown as Record<string, unknown>),
  });
  return ok(c, publicConfig);
});

export default app;
