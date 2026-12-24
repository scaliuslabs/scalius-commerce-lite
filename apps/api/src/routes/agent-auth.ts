import { randomString } from "@scalius/shared/random";
import { OpenAPIHono, z } from "@hono/zod-openapi";
import { createRoute } from "../openapi/route";
import { nanoid } from "nanoid";
import { and, eq, gt, inArray, isNull } from "drizzle-orm";
import {
  agentCredentials,
  agentDeviceAuthorizations,
  agentGrants,
} from "@scalius/database/schema";
import { readStoredCredentialStrict } from "@scalius/core/utils/credential-encryption";
import { AgentGrantInactiveError, StateConflictError } from "@scalius/core/errors";
import { ConflictError, ForbiddenError, NotFoundError, RateLimitError, UnauthorizedError, ValidationError } from "../utils/api-error";
import { deviceCompanionHmac, getBearerToken, hmacAgentOpaqueValue, parseAgentCredential } from "../agent-access/pat";
import { resolveAgentPrincipalFromBearer } from "../agent-access/principal";
import { enforceAgentRateLimit } from "../middleware/agent-request-boundary";
import { writeAgentAuditEvent } from "../agent-access/audit";
import {
  expireAgentDevicePairings,
  GRANT_MACHINE,
  PAIRING_MACHINE,
  pairingCan,
  REVOCATION_BY_TOOL,
} from "@scalius/core/modules/agent-access";
import { cleanAgentLabel } from "@scalius/shared/agent-label";
import { jsonBody, jsonResponse } from "../schemas/responses";

const app = new OpenAPIHono<{ Bindings: Env }>();
app.use("*", async (c, next) => {
  try {
    await next();
  } finally {
    c.header("Cache-Control", "private, no-store");
  }
});
const DEVICE_TTL_SECONDS = 600;
const POLL_INTERVAL_SECONDS = 5;
const USER_CODE_ALPHABET = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ";

function noStore(c: { header(name: string, value: string): void }) {
  c.header("Cache-Control", "private, no-store");
}

function requirePepper(env: Env): string {
  const pepper = env.AGENT_TOKEN_PEPPER?.trim();
  if (!pepper) throw new ValidationError("Agent pairing is not configured");
  return pepper;
}

function requireEncryptionKey(env: Env): string {
  const key = env.CREDENTIAL_ENCRYPTION_KEY?.trim();
  if (!key) throw new ValidationError("Agent pairing is not configured");
  return key;
}

function randomBase64Url(bytes: number): string {
  const value = crypto.getRandomValues(new Uint8Array(bytes));
  let binary = "";
  for (const byte of value) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function randomUserCode(): string {
  return randomString(USER_CODE_ALPHABET, 8);
}

function verificationUri(env: Env): string {
  const configured = env.BETTER_AUTH_URL?.trim();
  if (!configured) throw new ValidationError("Dashboard pairing URL is not configured");
  return `${new URL(configured).origin}/connect`;
}

const startRoute = createRoute({
  method: "post", path: "/device/start", tags: ["Agent Authentication"],
  operationId: "system.agent_auth.device_start",
  agent: { exposure: "device", risk: "security", limits: { response: 16_384 }, sensitive: true },
  summary: "Start CLI device pairing",
  description: "Starts a short-lived merchant pairing ceremony for the selected dashboard or storefront audience and returns one-time device and user codes. With `alsoStorefront: true` (dashboard only) it also starts a companion storefront pairing: the owner approves both with the dashboard code, in one step, as two separate connections, and the tool collects the storefront one with `companion.deviceCode`.",
  request: { body: jsonBody(z.object({
    // Names the tool chose: cleaned as they enter (no direction or invisible characters), stored and shown only so.
    clientName: z.string().max(400).transform((value) => cleanAgentLabel(value, 80)).pipe(z.string().min(1)),
    profileName: z.string().max(400).transform((value) => cleanAgentLabel(value, 80)).pipe(z.string().min(1)).optional(),
    resource: z.enum(["dashboard", "storefront"]).default("dashboard"),
    alsoStorefront: z.boolean().optional().openapi({
      description: "Also pair a separate storefront connection, approved together with this dashboard pairing. Only with `resource: \"dashboard\"`.",
    }),
  }).strict()) },
  responses: { 200: jsonResponse("Pairing started", z.object({
    deviceCode: z.string(), userCode: z.string(), verificationUri: z.string().url(),
    intervalSeconds: z.number(), expiresInSeconds: z.number(), resource: z.enum(["dashboard", "storefront"]),
    companion: z.object({ deviceCode: z.string(), resource: z.literal("storefront") }).optional(),
  })) },
});
app.openapi(startRoute, async (c) => {
  const body = c.req.valid("json");
  if (body.alsoStorefront && body.resource !== "dashboard") {
    throw new ValidationError("alsoStorefront: only a dashboard pairing can also pair the storefront", {
      issues: [{ path: ["alsoStorefront"], message: "Only a dashboard pairing can also pair the storefront" }],
    });
  }
  const deviceCode = randomBase64Url(32);
  const userCode = randomUserCode();
  const pepper = requirePepper(c.env);
  const now = new Date();
  const row = {
    clientName: body.clientName,
    profileName: body.profileName ?? null,
    requestedPreset: "full" as const,
    requestedPermissionsJson: "[]",
    status: PAIRING_MACHINE.initial[0],
    pollIntervalSeconds: POLL_INTERVAL_SECONDS,
    expiresAt: new Date(now.getTime() + DEVICE_TTL_SECONDS * 1000),
    createdAt: now,
    updatedAt: now,
  };
  const id = `ada_${nanoid(20)}`;
  const primary = c.get("db").insert(agentDeviceAuthorizations).values({
    ...row,
    id,
    deviceCodeHash: await hmacAgentOpaqueValue("device-code", deviceCode, pepper),
    userCodeHmac: await hmacAgentOpaqueValue("device-user-code", userCode, pepper),
    requestedResource: body.resource,
  });
  let companion: { deviceCode: string; resource: "storefront" } | undefined;
  if (body.alsoStorefront) {
    // Its own device code, and no user code: its code slot holds an HMAC of the
    // dashboard pairing's id under another label, which no typed code matches,
    // so it is found and decided only through that pairing.
    companion = { deviceCode: randomBase64Url(32), resource: "storefront" };
    await c.get("db").batch([
      primary,
      c.get("db").insert(agentDeviceAuthorizations).values({
        ...row,
        id: `ada_${nanoid(20)}`,
        deviceCodeHash: await hmacAgentOpaqueValue("device-code", companion.deviceCode, pepper),
        userCodeHmac: await deviceCompanionHmac(id, pepper),
        requestedResource: "storefront",
      }),
    ]);
  } else {
    await primary;
  }
  noStore(c);
  return c.json({
    deviceCode,
    userCode,
    verificationUri: verificationUri(c.env),
    intervalSeconds: POLL_INTERVAL_SECONDS,
    expiresInSeconds: DEVICE_TTL_SECONDS,
    resource: body.resource,
    ...(companion ? { companion } : {}),
  });
});

const deviceCodeBody = z.object({ deviceCode: z.string().regex(/^[A-Za-z0-9_-]{43}$/) }).strict();
const tokenRoute = createRoute({
  method: "post", path: "/device/token", tags: ["Agent Authentication"],
  operationId: "system.agent_auth.device_token",
  agent: { exposure: "device", risk: "security", limits: { response: 16_384 }, sensitive: true },
  summary: "Poll CLI device pairing",
  description: "Polls a pairing ceremony and returns the credential once after a Super Admin approves it.",
  request: { body: jsonBody(deviceCodeBody) },
  responses: {
    200: jsonResponse("Credential delivered", z.object({ status: z.literal("approved"), token: z.string(), credentialId: z.string(), expiresAt: z.string(), resource: z.enum(["dashboard", "storefront"]) })),
    202: jsonResponse("Approval pending", z.object({ status: z.literal("pending"), intervalSeconds: z.number() })),
    400: { description: "Pairing denied" },
    410: { description: "Pairing expired" },
    429: { description: "Polling too quickly" },
  },
});
app.openapi(tokenRoute, async (c) => {
  const now = new Date();
  const hash = await hmacAgentOpaqueValue("device-code", c.req.valid("json").deviceCode, requirePepper(c.env));
  const device = await c.get("db").select().from(agentDeviceAuthorizations)
    .where(eq(agentDeviceAuthorizations.deviceCodeHash, hash)).get();
  if (!device) throw new NotFoundError("Pairing request not found");

  if (device.expiresAt <= now || device.status === "expired") {
    // The maintenance job ends it too when the tool never polls again.
    await expireAgentDevicePairings(c.get("db"), { now, deviceId: device.id });
    return c.json({ code: "pairing_expired", message: "Dashboard pairing expired" }, 410);
  }
  if (device.status === "denied") {
    return c.json({ code: "pairing_denied", message: "Dashboard pairing was denied" }, 400);
  }
  if (device.status === "consumed") {
    return c.json({ code: "pairing_consumed", message: "Dashboard pairing was already consumed" }, 400);
  }
  if (device.status === "pending") {
    if (device.lastPolledAt && now.getTime() - device.lastPolledAt.getTime() < device.pollIntervalSeconds * 1000) {
      throw new RateLimitError("Polling too quickly", device.pollIntervalSeconds);
    }
    await c.get("db").update(agentDeviceAuthorizations).set({ lastPolledAt: now, updatedAt: now }).where(and(
      eq(agentDeviceAuthorizations.id, device.id),
      eq(agentDeviceAuthorizations.status, "pending"),
    ));
    noStore(c);
    return c.json({ status: "pending" as const, intervalSeconds: device.pollIntervalSeconds }, 202);
  }
  if (!device.credentialId || !device.encryptedDeliveryEnvelope) {
    throw new ConflictError("Approved pairing has no deliverable credential");
  }
  const credential = await c.get("db").select({ expiresAt: agentCredentials.expiresAt })
    .from(agentCredentials).where(and(
      eq(agentCredentials.id, device.credentialId),
      isNull(agentCredentials.revokedAt),
      gt(agentCredentials.expiresAt, now),
    )).get();
  if (!credential) throw new AgentGrantInactiveError();
  const decrypted = await readStoredCredentialStrict(
    device.encryptedDeliveryEnvelope,
    requireEncryptionKey(c.env),
    "CLI pairing envelope",
  );
  if (decrypted.error || !decrypted.value) throw new ConflictError(decrypted.error ?? "CLI pairing envelope is unreadable");
  noStore(c);
  return c.json({
    status: "approved" as const,
    token: decrypted.value,
    credentialId: device.credentialId,
    expiresAt: credential.expiresAt.toISOString(),
    resource: device.requestedResource,
  });
});

const ackRoute = createRoute({
  method: "post", path: "/device/ack", tags: ["Agent Authentication"],
  operationId: "system.agent_auth.device_ack",
  agent: { exposure: "device", risk: "security", idempotency: "supported", limits: { response: 16_384 } },
  summary: "Acknowledge a paired CLI credential",
  description: "Confirms that the CLI stored its one-time credential so the encrypted delivery envelope can be destroyed.",
  request: { body: jsonBody(deviceCodeBody) },
  responses: { 200: jsonResponse("Credential acknowledged", z.object({ status: z.literal("acknowledged") })) },
});
app.openapi(ackRoute, async (c) => {
  const hash = await hmacAgentOpaqueValue("device-code", c.req.valid("json").deviceCode, requirePepper(c.env));
  const now = new Date();
  const existing = await c.get("db").select({
    id: agentDeviceAuthorizations.id,
    status: agentDeviceAuthorizations.status,
    expiresAt: agentDeviceAuthorizations.expiresAt,
  }).from(agentDeviceAuthorizations).where(eq(agentDeviceAuthorizations.deviceCodeHash, hash)).get();
  if (existing?.status === PAIRING_MACHINE.moves.acknowledge.to && existing.expiresAt > now) {
    noStore(c);
    return c.json({ status: "acknowledged" as const });
  }
  const updated = await c.get("db").update(agentDeviceAuthorizations).set({
    status: PAIRING_MACHINE.moves.acknowledge.to,
    encryptedDeliveryEnvelope: null,
    acknowledgedAt: now,
    updatedAt: now,
  }).where(and(
    eq(agentDeviceAuthorizations.deviceCodeHash, hash),
    pairingCan("acknowledge"),
    gt(agentDeviceAuthorizations.expiresAt, now),
  )).returning({ id: agentDeviceAuthorizations.id });
  if (!updated[0]) {
    if (!existing) throw new NotFoundError("Pairing request not found");
    // Past its window an unacknowledged pairing is ended, whatever its row says yet.
    const current = existing.expiresAt <= now && PAIRING_MACHINE.can(existing.status, "expire")
      ? PAIRING_MACHINE.moves.expire.to
      : existing.status;
    throw new StateConflictError(PAIRING_MACHINE, current, "acknowledge", "Pairing is not ready for acknowledgement");
  }
  noStore(c);
  return c.json({ status: "acknowledged" as const });
});

const revokeRoute = createRoute({
  method: "post", path: "/revoke", tags: ["Agent Authentication"],
  operationId: "system.agent_auth.revoke",
  agent: { exposure: "device", risk: "security", limits: { response: 16_384 } },
  summary: "Revoke the current agent connection",
  description: "Revokes the credential and grant represented by the current agent bearer token.",
  request: { body: jsonBody(z.object({}).strict()) },
  responses: { 200: jsonResponse("Current connection revoked", z.object({ status: z.literal("revoked") })) },
});
app.openapi(revokeRoute, async (c) => {
  if (c.req.header("Cookie")?.trim()) {
    throw new ForbiddenError("Cookie and agent credentials cannot be combined");
  }
  const token = getBearerToken(c.req.header("Authorization"));
  if (!token || !parseAgentCredential(token)) throw new UnauthorizedError("A current agent credential is required");
  const principal = await resolveAgentPrincipalFromBearer(c.get("db"), token, c.env.AGENT_TOKEN_PEPPER);
  if (!principal?.credentialId) throw new UnauthorizedError("Agent credential is invalid, expired, or revoked");
  await enforceAgentRateLimit(c, principal);
  const now = new Date();
  await c.get("db").batch([
    c.get("db").update(agentCredentials).set({ revokedAt: now, updatedAt: now }).where(and(eq(agentCredentials.id, principal.credentialId), isNull(agentCredentials.revokedAt))),
    c.get("db").update(agentGrants).set({ status: GRANT_MACHINE.moves.revoke.to, revokedAt: now, revokedReason: REVOCATION_BY_TOOL, updatedAt: now })
      .where(and(eq(agentGrants.id, principal.grantId), inArray(agentGrants.status, [...GRANT_MACHINE.moves.revoke.from]))),
  ]);
  try {
    await writeAgentAuditEvent(c.get("db"), {
      grantId: principal.grantId,
      credentialId: principal.credentialId,
      ownerUserId: principal.ownerUserId,
      resource: principal.resource,
      operationId: "system.agent_auth.revoke",
      risk: "security",
      outcome: "success",
      httpStatus: 200,
      requestId: c.req.header("X-Request-Id") ?? null,
    });
  } catch {
    // Revocation is authoritative even if its safe audit write is unavailable.
  }
  noStore(c);
  return c.json({ status: "revoked" as const });
});

export const agentAuthRoutes = app;
