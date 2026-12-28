import { isoTimestampSchema } from "../../schemas/timestamps";
import { BUILT_IN_ROLE_KEYS } from "@scalius/shared/built-in-roles";
import { z } from "@hono/zod-openapi";
import { createRoute } from "../../openapi/route";
import { CONFIRM_TARGET_KINDS, SUMMARY_NOTE_CODES, SUMMARY_ROW_KINDS, SUMMARY_VALUE_TYPES } from "../../agent-access/summary-rows";
import { adminRouter } from "./admin-router";
import { nanoid } from "nanoid";
import { deleteAgentArtifactObjects } from "../../agent-access/artifact-delivery";
import { claimAgentBrowserHandoff } from "../../agent-access/browser-handoffs";
import { loadAgentAccessBackend } from "../../agent-access/backend";
import { resolveAgentPrincipalFromGrant } from "../../agent-access/principal";
import {
  approveAuthorizationRequest,
  approveDeviceAuthorization,
  createCredentialGrant,
  denyAuthorizationRequest,
  denyDeviceAuthorization,
  getAgentConnection,
  getAuthorizationRequest,
  getActiveAgentCredentialForRotation,
  findPendingDeviceCompanion,
  getDeviceAuthorizationByUserCodeHmac,
  listAgentAuditEvents,
  listAgentConnections,
  dismissAgentSecurityRevocation,
  allowedName,
  forgetAgentHost,
  listAgentHosts,
  purgeRevokedAgentGrants,
  resolveGrantSelection,
  revokeAgentGrant,
  revokeAllAgentGrants,
  rotateAgentCredential,
  updateAgentGrant,
} from "@scalius/core/modules/agent-access";
import { encodeEncryptedCredential, encryptCredentials } from "@scalius/core/utils/credential-encryption";
import { ConflictError, ForbiddenError, NotFoundError, ValidationError } from "../../utils/api-error";
import { AppError } from "@scalius/core/errors";
import { created, ok } from "../../utils/api-response";
import { afterResponse } from "../../background/after-response";
import { logOpsEvent } from "../../utils/ops-log";
import { isTwoStepSession } from "../../utils/two-step-session";
import { jsonBody, jsonResponse, successEnvelope } from "../../schemas/responses";
import { deviceCompanionHmac, hmacAgentOpaqueValue, issueAgentCredential } from "../../agent-access/pat";
import type { AgentPrincipal } from "../../agent-access/types";
import { oauthCompletionTicket } from "../../agent-access/oauth-consent";
import { getOAuthCompletionUrl } from "../../agent-access/paths";
import {
  assertAgentConnectionScope,
  assertSubordinateGrantSelection,
  getAgentConnectionListScope,
} from "../../agent-access/management-authority";
import { cleanAgentLabelOrNull } from "@scalius/shared/agent-label";
import { PERMISSIONS } from "@scalius/core/auth/rbac/permissions";
import { ANY_STAFF } from "@scalius/core/auth/rbac/route-permissions/shared";

const app = adminRouter();
const resourceSchema = z.enum(["dashboard", "storefront"]);
const presetSchema = z.enum(["read", "operator", "full", "custom"]);
const riskSchema = z.enum(["read", "write", "destructive", "financial", "security"]);
const pageQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(25),
});
const selectionBodySchema = z.object({
  label: z.string().trim().min(1).max(120).optional(),
  preset: presetSchema,
  permissions: z.array(z.string().min(1).max(160)).max(256).optional(),
  riskCeiling: riskSchema.optional(),
  expiresInDays: z.number().int().min(1).max(365).optional(),
}).strict();
const tokenBodySchema = selectionBodySchema.extend({
  resource: resourceSchema,
  confirmPolicy: z.enum(["destructive_financial", "none"]).optional().openapi({
    description: "Whether destructive and financial operations wait for the merchant's approval (`destructive_financial`, the default) or run directly (`none`). A view-only key never needs it. Only the store owner's own session can turn it off.",
  }),
});
const passthroughResponse = successEnvelope(z.record(z.string(), z.unknown()));

function assertSuperAdmin(c: {
  get(key: "user"): { id: string; isSuperAdmin?: boolean; twoFactorEnabled?: boolean };
  get(key: "session"): { twoFactorVerified?: boolean | null } | undefined;
  get(key: "agentPrincipal"): AgentPrincipal | undefined;
}) {
  const principal = c.get("agentPrincipal");
  if (principal) {
    // Agent principals are freshly resolved and only exist for owners whose
    // live identity remains Super Admin-eligible and 2FA-enabled.
    if (!principal.isSuperAdmin) {
      throw new ForbiddenError("Agent access management requires a live Super Admin owner");
    }
    return { id: principal.ownerUserId };
  }
  const user = c.get("user");
  if (!canManageFromSession(c)) {
    throw new ForbiddenError(
      "Only the store owner can manage app access, with two-step verification turned on.",
    );
  }
  return user;
}

/** A Super Admin's dashboard session with two-step verification done. */
function canManageFromSession(c: {
  get(key: "user"): { isSuperAdmin?: boolean; twoFactorEnabled?: boolean };
  get(key: "session"): { twoFactorVerified?: boolean | null } | undefined;
  get(key: "agentPrincipal"): AgentPrincipal | undefined;
}): boolean {
  return c.get("user").isSuperAdmin === true && isTwoStepSession(c);
}

function requirePepper(env: Env): string {
  const pepper = env.AGENT_TOKEN_PEPPER?.trim();
  if (!pepper) throw new ValidationError("Agent credential service is not configured");
  return pepper;
}

function requireEncryptionKey(env: Env): string {
  const key = env.CREDENTIAL_ENCRYPTION_KEY?.trim();
  if (!key) throw new ValidationError("Agent pairing service is not configured");
  return key;
}

function assertBrowserHandoffSession(c: {
  get(key: "user"): { id: string; twoFactorEnabled?: boolean };
  get(key: "session"): { twoFactorVerified?: boolean | null } | undefined;
  get(key: "agentPrincipal"): AgentPrincipal | undefined;
}): string {
  if (!isTwoStepSession(c)) {
    throw new ForbiddenError(
      "Secure browser handoffs require the same 2FA-verified dashboard session",
    );
  }
  return c.get("user").id;
}

export function browserHandoffPage(): Response {
  const nonceBytes = crypto.getRandomValues(new Uint8Array(18));
  const nonce = btoa(String.fromCharCode(...nonceBytes));
  const script = `(() => {
  const button = document.querySelector("button");
  const status = document.querySelector("p");
  const fail = (message) => { status.textContent = message; button.disabled = false; };
  button.addEventListener("click", async () => {
    button.disabled = true;
    status.textContent = "Preparing secure handoff…";
    const popup = window.open("about:blank", "scalius-secure-continuation");
    if (!popup) return fail("Allow popups for this Scalius page, then try again.");
    try {
      const response = await fetch(window.location.pathname, {
        method: "POST",
        headers: { "Accept": "application/json" },
        credentials: "same-origin",
        cache: "no-store",
      });
      const payload = await response.json();
      const action = payload && payload.data && payload.data.action;
      const destination = new URL(action && action.url);
      if (!response.ok || action.method !== "POST" || !action.fields ||
          destination.protocol !== "https:" || destination.search || destination.hash) throw new Error();
      const timeout = window.setTimeout(() => {
        window.removeEventListener("message", receive);
        try { popup.close(); } catch {}
        fail("The secure handoff expired. Run the operation again.");
      }, 20000);
      const receive = (event) => {
        if (event.source !== popup || event.origin !== destination.origin || !event.data) return;
        if (event.data.type === "scalius-continuation-ready-v1") {
          popup.postMessage({ type: "scalius-continuation-fields-v1", fields: action.fields }, destination.origin);
        } else if (event.data.type === "scalius-continuation-accepted-v1") {
          window.clearTimeout(timeout);
          window.removeEventListener("message", receive);
          status.textContent = "Secure browser step opened.";
        }
      };
      window.addEventListener("message", receive);
      popup.location.replace(destination.toString());
    } catch {
      try { popup.close(); } catch {}
      fail("This handoff is unavailable, expired, or no longer authorized.");
    }
  });
})();`;
  return new Response(
    `<!doctype html><html><head><meta charset="utf-8"><meta name="referrer" content="no-referrer"><meta name="robots" content="noindex,nofollow,noarchive"><title>Continue securely in Scalius</title></head><body><main><h1>Continue securely in Scalius</h1><p>This one-use step requires your current 2FA-verified dashboard session.</p><button type="button">Continue</button></main><script nonce="${nonce}">${script}</script></body></html>`,
    {
      headers: {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "private, no-store",
        "Content-Security-Policy": `default-src 'none'; script-src 'nonce-${nonce}'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
        "Referrer-Policy": "no-referrer",
        "X-Content-Type-Options": "nosniff",
        "X-Frame-Options": "DENY",
        "X-Robots-Tag": "noindex, nofollow, noarchive",
      },
    },
  );
}

const listConnectionsRoute = createRoute({
  method: "get", path: "/connections", tags: ["Admin - Agent Access"],
  operationId: "dashboard.agent_access.connections.list",
  // =============================================
  // Agent Access API
  // =============================================
  permission: PERMISSIONS.AGENT_ACCESS_VIEW,
  agent: { batch: "forbidden", stability: "internal" },
  when: "Use when listing the agent, CLI and token connections to this store, current, revoked or expired.",
  summary: "List agent connections",
  description: "Lists bounded agent grants and credentials visible to the current administrator or agent principal. `status=current` returns pending and active grants that have not expired; `revoked` and `expired` together are exactly what the purge ceremony deletes; `attention` returns connections the platform revoked because one of their refresh tokens was used twice (a stolen copy), kept until staff dismiss them. `canManage` says whether this caller may create, change or revoke access (a Super Admin with two-step verification done), so the dashboard asks for two-step verification before offering those forms.",
  request: { query: pageQuerySchema.extend({
    status: z.enum(["current", "pending", "active", "revoked", "expired", "attention"]).optional(),
    resource: resourceSchema.optional(),
    kind: z.enum(["oauth", "pat", "cli"]).optional(),
  }) },
  responses: { 200: jsonResponse("Agent connections", passthroughResponse) },
});
app.openapi(listConnectionsRoute, async (c) => {
  const principal = c.get("agentPrincipal");
  const page = await listAgentConnections(c.get("db"), {
    ...c.req.valid("query"),
    ...getAgentConnectionListScope(principal),
  });
  return ok(c, { ...page, canManage: principal ? principal.isSuperAdmin : canManageFromSession(c) });
});

const getConnectionRoute = createRoute({
  method: "get", path: "/connections/{grantId}", tags: ["Admin - Agent Access"],
  operationId: "dashboard.agent_access.connections.get",
  permission: PERMISSIONS.AGENT_ACCESS_VIEW,
  agent: { batch: "forbidden", stability: "internal" },
  when: "Use when inspecting one agent connection: its preset, permissions, risk ceiling, expiry and last use.",
  summary: "Get an agent connection",
  description: "Returns one safe agent grant projection without exposing bearer credentials.",
  request: { params: z.object({ grantId: z.string() }) },
  responses: { 200: jsonResponse("Agent connection", passthroughResponse) },
});
app.openapi(getConnectionRoute, async (c) => {
  const connection = await getAgentConnection(c.get("db"), c.req.valid("param").grantId);
  assertAgentConnectionScope(connection, c.get("agentPrincipal"));
  return ok(c, { connection });
});

const listEventsRoute = createRoute({
  method: "get", path: "/connections/{grantId}/events", tags: ["Admin - Agent Access"],
  operationId: "dashboard.agent_access.connections.events_list",
  permission: PERMISSIONS.AGENT_ACCESS_VIEW,
  agent: { batch: "forbidden", stability: "internal" },
  when: "Use when auditing what one agent connection (OAuth, PAT or CLI) did: its redacted operation history.",
  summary: "List agent connection audit events",
  description: "Lists bounded, redacted audit events for one agent grant.",
  request: { params: z.object({ grantId: z.string() }), query: pageQuerySchema },
  responses: { 200: jsonResponse("Safe agent audit events", passthroughResponse) },
});
app.openapi(listEventsRoute, async (c) => {
  const query = c.req.valid("query");
  const grantId = c.req.valid("param").grantId;
  const connection = await getAgentConnection(c.get("db"), grantId);
  assertAgentConnectionScope(connection, c.get("agentPrincipal"));
  return ok(c, await listAgentAuditEvents(c.get("db"), grantId, query.page, query.limit));
});

const ownApprovalsRoute = createRoute({
  method: "get", path: "/my-approvals", tags: ["Admin - Agent Access"],
  operationId: "dashboard.agent_access.own_approvals.list",
  // An agent connection's own approval requests: any connection reads its own.
  permission: { anyOf: ANY_STAFF },
  agent: { batch: "forbidden", limits: { response: 65_536 }, stability: "internal" },
  when: "Use when finding the approval you raised for an order or record (no link at hand), or checking whether the owner approved, declined or let it expire.",
  summary: "Find the approvals this agent connection asked for, by order or record",
  description: "An agent connection's own approval requests, newest first: each with its state (pending, approved, declined, expired), what it does, the records it names and, while pending, its approval link. Filter by `recordId` (an order, product or any record the change acts on) to find the approval raised for it. An approval its retry used is gone: the change ran (see the connection's events).",
  request: {
    query: z.object({
      recordId: z.string().min(1).max(120).optional().describe("Only approvals whose change names this record id (an order id, product id, ...)."),
      state: z.enum(["pending", "approved", "declined", "expired"]).optional(),
    }).strict(),
  },
  responses: { 200: jsonResponse("This connection's approvals", passthroughResponse) },
});
app.openapi(ownApprovalsRoute, async (c) => {
  const principal = c.get("agentPrincipal") as AgentPrincipal | undefined;
  if (!principal) {
    throw new ForbiddenError("This list is an agent connection's own approvals. Staff see the changes waiting for them under Settings → AI access.");
  }
  const query = c.req.valid("query");
  const { listOwnAgentApprovals } = await import("../../agent-access/approvals");
  return ok(c, { approvals: await listOwnAgentApprovals(c.get("db"), c.env, principal, query) });
});

const createTokenRoute = createRoute({
  method: "post", path: "/tokens", tags: ["Admin - Agent Access"],
  operationId: "dashboard.agent_access.tokens.create",
  permission: PERMISSIONS.AGENT_ACCESS_MANAGE,
  agent: { risk: "security", batch: "forbidden", limits: { response: 16_384 }, sensitive: true, oneTimeSecret: true, stability: "internal" },
  when: "Use when the merchant wants a new personal access token for CI or another agent; returns the bearer token once.",
  summary: "Create an agent personal access token",
  description: "Creates a scoped subordinate grant and returns its bearer token exactly once.",
  request: { body: jsonBody(tokenBodySchema) },
  responses: { 201: jsonResponse("PAT created; token is shown once", passthroughResponse) },
});
app.openapi(createTokenRoute, async (c) => {
  const principal = c.get("agentPrincipal");
  const user = assertSuperAdmin(c);
  const { confirmPolicy, ...body } = c.req.valid("json");
  if (principal && body.resource !== principal.resource) {
    throw new ForbiddenError("An agent can create connections only for its own resource");
  }
  // The approval step is the merchant's safeguard: an agent never turns it off.
  if (principal && confirmPolicy === "none") {
    throw new ForbiddenError("Only the store owner can turn off approvals for a connection");
  }
  const selection = resolveGrantSelection(
    body,
    principal?.permissions ?? c.get("adminPermissions"),
    "pat",
  );
  assertSubordinateGrantSelection(selection, principal);
  const credentialId = `agc_${nanoid(20)}`;
  const issued = await issueAgentCredential("pat", credentialId, requirePepper(c.env));
  const result = await createCredentialGrant(c.get("db"), {
    ownerUserId: user.id,
    kind: "pat",
    selection,
    issued,
    ...(principal ? {
      parentAuthority: {
        grantId: principal.grantId,
        credentialId: principal.credentialId,
        ownerUserId: principal.ownerUserId,
        resource: principal.resource,
        authorityRevision: principal.authorityRevision,
      },
    } : {}),
  });
  if (confirmPolicy === "none" && selection.preset !== "read") {
    const { writeAgentConfirmPolicy } = await import("../../agent-access/mcp/confirm");
    await writeAgentConfirmPolicy(c.env, result.grantId, "none");
  }
  return created(c, {
    connection: await getAgentConnection(c.get("db"), result.grantId),
    token: issued.token,
  });
});

const rotateRoute = createRoute({
  method: "post", path: "/tokens/{credentialId}/rotate", tags: ["Admin - Agent Access"],
  operationId: "dashboard.agent_access.tokens.rotate",
  permission: PERMISSIONS.AGENT_ACCESS_MANAGE,
  agent: { risk: "security", batch: "forbidden", limits: { response: 16_384 }, sensitive: true, oneTimeSecret: true, stability: "internal" },
  when: "Use when an agent token may have leaked or is due for rotation: replaces it and returns the new token once.",
  summary: "Rotate an agent credential",
  description: "Atomically replaces an active credential and returns the replacement bearer token exactly once.",
  request: {
    params: z.object({ credentialId: z.string() }),
    body: jsonBody(z.object({ expiresInDays: z.number().int().min(1).max(365).optional() }).strict()),
  },
  responses: { 200: jsonResponse("Credential rotated; token is shown once", passthroughResponse) },
});
app.openapi(rotateRoute, async (c) => {
  const principal = c.get("agentPrincipal");
  if (principal) {
    if (!principal.credentialId || principal.credentialId !== c.req.valid("param").credentialId) {
      throw new NotFoundError("Active credential not found");
    }
  }
  assertSuperAdmin(c);
  const current = await getActiveAgentCredentialForRotation(
    c.get("db"),
    c.req.valid("param").credentialId,
  );
  if (principal && current.grantId !== principal.grantId) {
    throw new NotFoundError("Active credential not found");
  }
  const credentialId = `agc_${nanoid(20)}`;
  const issued = await issueAgentCredential(current.kind, credentialId, requirePepper(c.env));
  const requestedDays = c.req.valid("json").expiresInDays;
  const requestedExpiry = requestedDays
    ? new Date(Date.now() + requestedDays * 86_400_000)
    : current.grantExpiresAt;
  const expiresAt = requestedExpiry < current.grantExpiresAt
    ? requestedExpiry
    : current.grantExpiresAt;
  const result = await rotateAgentCredential(c.get("db"), {
    credentialId: c.req.valid("param").credentialId,
    newCredentialId: credentialId,
    tokenHash: issued.tokenHash,
    tokenHint: issued.tokenHint,
    expiresAt,
  });
  return ok(c, {
    connection: await getAgentConnection(c.get("db"), result.grantId),
    credentialId,
    token: issued.token,
  });
});

const updateGrantRoute = createRoute({
  method: "patch", path: "/grants/{grantId}", tags: ["Admin - Agent Access"],
  operationId: "dashboard.agent_access.grants.update",
  permission: PERMISSIONS.AGENT_ACCESS_MANAGE,
  agent: { risk: "security", batch: "forbidden", stability: "internal" },
  when: "Use when narrowing an agent connection: fewer permissions, a lower risk ceiling, a shorter expiry or a new label (widening needs a new approval).",
  summary: "Narrow an agent grant",
  description: "Narrows a grant's label, permissions, risk ceiling, or expiry; widening requires new approval.",
  request: {
    params: z.object({ grantId: z.string() }),
    body: jsonBody(z.object({
      label: z.string().trim().min(1).max(120).optional(),
      permissions: z.array(z.string().min(1).max(160)).max(256).optional(),
      riskCeiling: riskSchema.optional(),
      expiresAt: z.string().datetime().optional(),
    }).strict()),
  },
  responses: { 200: jsonResponse("Connection narrowed", passthroughResponse), 409: { description: "Widening requires new approval" } },
});
app.openapi(updateGrantRoute, async (c) => {
  const principal = c.get("agentPrincipal");
  if (principal) {
    if (principal.grantId !== c.req.valid("param").grantId) {
      throw new NotFoundError("Active agent connection not found");
    }
  }
  assertSuperAdmin(c);
  const body = c.req.valid("json");
  const connection = await updateAgentGrant(c.get("db"), c.req.valid("param").grantId, {
    ...body,
    expiresAt: body.expiresAt ? new Date(body.expiresAt) : undefined,
  });
  return ok(c, { connection });
});

const revokeGrantRoute = createRoute({
  method: "delete", path: "/grants/{grantId}", tags: ["Admin - Agent Access"],
  operationId: "dashboard.agent_access.grants.revoke",
  permission: PERMISSIONS.AGENT_ACCESS_MANAGE,
  agent: { risk: "security", batch: "forbidden", stability: "internal" },
  when: "Use when the merchant wants an agent connection or token cut off now: revokes the grant and its credentials.",
  summary: "Revoke an agent grant",
  description: "Revokes one active agent grant and its effective credentials.",
  request: { params: z.object({ grantId: z.string() }), body: jsonBody(z.object({ reason: z.string().trim().max(240).optional() }).strict()) },
  responses: { 200: jsonResponse("Connection revoked", passthroughResponse) },
});
app.openapi(revokeGrantRoute, async (c) => {
  const principal = c.get("agentPrincipal");
  if (principal) {
    if (principal.grantId !== c.req.valid("param").grantId) {
      throw new NotFoundError("Active agent connection not found");
    }
  }
  const user = assertSuperAdmin(c);
  return ok(c, await revokeAgentGrant(c.get("db"), c.req.valid("param").grantId, user.id, c.req.valid("json")?.reason));
});

const revokeAllRoute = createRoute({
  permission: PERMISSIONS.AGENT_ACCESS_MANAGE,
  agent: {
    exposure: "excluded",
    risk: "security",
    limits: { request: 16_384, response: 16_384 },
    reason: "Emergency store-wide credential kill switch; only a live 2FA-verified Super Admin browser session may invoke it.",
    stability: "internal",
  },
  method: "post", path: "/revoke-all", tags: ["Admin - Agent Access"],
  summary: "Revoke all agent grants",
  description: "Emergency browser-only ceremony that revokes all matching agent grants.",
  request: { body: jsonBody(z.object({ resource: resourceSchema.optional(), reason: z.string().trim().max(240).optional() }).strict()) },
  responses: { 200: jsonResponse("Connections revoked", passthroughResponse) },
});
app.openapi(revokeAllRoute, async (c) => {
  const user = assertSuperAdmin(c);
  const body = c.req.valid("json");
  return ok(c, await revokeAllAgentGrants(c.get("db"), user.id, body.resource, body.reason));
});

const dismissSecurityRevocationRoute = createRoute({
  method: "post", path: "/connections/{grantId}/dismiss-security-notice", tags: ["Admin - Agent Access"],
  operationId: "dashboard.agent_access.connections.dismiss_security_notice",
  permission: PERMISSIONS.AGENT_ACCESS_MANAGE,
  agent: {
    exposure: "excluded",
    risk: "security",
    limits: { request: 16_384, response: 16_384 },
    reason: "Acknowledging that an agent connection was revoked for a stolen refresh token is a staff decision in the dashboard; an agent never clears a security notice about agents.",
    stability: "internal",
  },
  summary: "Dismiss a connection's security revocation notice",
  description: "Marks a connection the platform revoked for a reused refresh token as read: it leaves the agent access screen's attention list and becomes an ordinary revoked connection that the purge ceremony may delete.",
  request: { params: z.object({ grantId: z.string() }), body: jsonBody(z.object({}).strict()) },
  responses: { 200: jsonResponse("Notice dismissed", successEnvelope(z.object({ status: z.literal("dismissed"), grantId: z.string() }))) },
});
app.openapi(dismissSecurityRevocationRoute, async (c) => {
  assertSuperAdmin(c);
  return ok(c, await dismissAgentSecurityRevocation(c.get("db"), c.req.valid("param").grantId));
});

const STAFF_DECIDES_HOSTS = "Which sites outside the shop assistants may use is a staff decision in the dashboard; an agent that could change it would answer its own question.";

const listAllowedHostsRoute = createRoute({
  method: "get", path: "/allowed-hosts", tags: ["Admin - Agent Access"],
  operationId: "dashboard.agent_access.allowed_hosts.list",
  permission: PERMISSIONS.AGENT_ACCESS_VIEW,
  agent: { exposure: "excluded", reason: STAFF_DECIDES_HOSTS },
  summary: "List the sites outside the shop assistants may use without asking",
  description: "Each host an owner allowed by approving a change that named it, newest first.",
  responses: { 200: jsonResponse("The allowed hosts", successEnvelope(z.object({
    hosts: z.array(z.object({
      host: z.string().openapi({ description: "The host, or on a site anyone can have a page on, the one address." }),
      allowedAt: isoTimestampSchema,
    })),
  }))) },
});
app.openapi(listAllowedHostsRoute, async (c) => ok(c, {
  hosts: (await listAgentHosts(c.get("db"))).map((entry) => ({ host: allowedName(entry), allowedAt: new Date(entry.allowedAt * 1000).toISOString() })),
}));

const forgetAllowedHostRoute = createRoute({
  method: "delete", path: "/allowed-hosts", tags: ["Admin - Agent Access"],
  operationId: "dashboard.agent_access.allowed_hosts.remove",
  permission: PERMISSIONS.AGENT_ACCESS_MANAGE,
  agent: { exposure: "excluded", risk: "security", reason: STAFF_DECIDES_HOSTS },
  summary: "Take back a site assistants may use",
  description: "The next change by an assistant that names an address on this host asks its owner again. What already links to it stays as it is.",
  request: { body: jsonBody(z.object({ host: z.string().min(1).max(2_048) }).strict()) },
  responses: { 200: jsonResponse("Taken back", successEnvelope(z.object({ host: z.string() }))) },
});
app.openapi(forgetAllowedHostRoute, async (c) => {
  if (c.get("agentPrincipal")) throw new ForbiddenError("Only staff change which sites assistants may use.");
  const { host } = c.req.valid("json");
  if (!(await forgetAgentHost(c.get("db"), host))) throw new NotFoundError("This site is not on the list.");
  return ok(c, { host });
});

const purgeRevokedRoute = createRoute({
  method: "delete", path: "/connections/revoked", tags: ["Admin - Agent Access"],
  operationId: "dashboard.agent_access.connections.purge_revoked",
  permission: PERMISSIONS.AGENT_ACCESS_MANAGE,
  agent: {
    exposure: "excluded",
    risk: "security",
    limits: { request: 16_384, response: 16_384 },
    reason: "Irreversible purge of revoked and expired grants plus their audit history; only a live 2FA-verified Super Admin browser session may invoke it.",
    stability: "internal",
  },
  summary: "Permanently delete revoked and expired agent connections",
  description: "Browser-only ceremony that permanently deletes every revoked grant and every grant whose expiry has passed, together with their credentials, artifact handles, browser handoffs, pairing records, storefront contexts, and audit history. Active and pending connections are never touched.",
  request: { query: z.object({ resource: resourceSchema.optional() }) },
  responses: {
    200: jsonResponse("Revoked and expired connections purged", successEnvelope(z.object({
      status: z.literal("purged"),
      count: z.number().int().nonnegative(),
      credentials: z.number().int().nonnegative(),
      artifacts: z.number().int().nonnegative(),
    }))),
  },
});
app.openapi(purgeRevokedRoute, async (c) => {
  const user = assertSuperAdmin(c);
  const { resource } = c.req.valid("query");
  let artifactObjectFailures = 0;
  const result = await purgeRevokedAgentGrants(c.get("db"), {
    resource,
    onArtifactsPurging: async (artifacts) => {
      // Objects go first so relational authority never outlives them; a
      // failed object delete is counted and left to the bucket lifecycle rule.
      const outcome = await deleteAgentArtifactObjects(c.env, artifacts);
      artifactObjectFailures += outcome.failed;
    },
  });
  logOpsEvent("info", "agent_access.connections.purged", {
    actorUserId: user.id,
    resource: resource ?? "all",
    count: result.count,
    credentials: result.credentials,
    artifacts: result.artifacts,
    artifactObjectFailures,
  });
  return ok(c, result);
});

const getAuthorizationRoute = createRoute({
  permission: PERMISSIONS.AGENT_ACCESS_VIEW,
  agent: {
    exposure: "excluded",
    limits: { request: 16_384, response: 16_384 },
    reason: "Human OAuth consent display; unconsumed third-party client metadata is available only in the interactive dashboard consent flow.",
    stability: "internal",
  },
  method: "get", path: "/authorization-requests/{requestId}", tags: ["Admin - Agent Access"],
  summary: "Review an OAuth authorization request",
  description: "Returns the bounded safe details needed for a human OAuth consent decision.",
  request: { params: z.object({ requestId: z.string() }) },
  responses: { 200: jsonResponse("Safe OAuth request", passthroughResponse) },
});
app.openapi(getAuthorizationRoute, async (c) => ok(c, { authorizationRequest: await getAuthorizationRequest(c.get("db"), c.req.valid("param").requestId) }));

const approveAuthorizationRoute = createRoute({
  permission: PERMISSIONS.AGENT_ACCESS_MANAGE,
  agent: {
    exposure: "excluded",
    risk: "security",
    limits: { request: 65_536, response: 16_384 },
    sensitive: true,
    reason: "Human OAuth approval and protocol continuation require a live 2FA-verified Super Admin browser session.",
    stability: "internal",
  },
  method: "post", path: "/authorization-requests/{requestId}/approve", tags: ["Admin - Agent Access"],
  summary: "Approve an OAuth authorization request",
  description: "Human-only consent ceremony that creates the selected grant and completes OAuth authorization.",
  request: { params: z.object({ requestId: z.string() }), body: jsonBody(selectionBodySchema) },
  responses: { 200: jsonResponse("OAuth request approved", passthroughResponse) },
});
app.openapi(approveAuthorizationRoute, async (c) => {
  const user = assertSuperAdmin(c);
  const requestId = c.req.valid("param").requestId;
  const request = await getAuthorizationRequest(c.get("db"), requestId);
  const selection = resolveGrantSelection({ ...c.req.valid("json"), resource: request.resource }, c.get("adminPermissions"), "oauth");
  const approval = await approveAuthorizationRequest(c.get("db"), { requestId, actorUserId: user.id, selection });
  return ok(c, {
    ...approval,
    completionUrl: getOAuthCompletionUrl({ requestId, ticket: await oauthCompletionTicket(requestId, c.env) }, c.env),
  });
});

const denyAuthorizationRoute = createRoute({
  permission: PERMISSIONS.AGENT_ACCESS_MANAGE,
  agent: {
    exposure: "excluded",
    risk: "security",
    limits: { request: 16_384, response: 16_384 },
    sensitive: true,
    reason: "Human OAuth denial and protocol continuation require a live 2FA-verified Super Admin browser session.",
    stability: "internal",
  },
  method: "post", path: "/authorization-requests/{requestId}/deny", tags: ["Admin - Agent Access"],
  summary: "Deny an OAuth authorization request",
  description: "Human-only consent ceremony that denies a pending OAuth authorization request.",
  request: { params: z.object({ requestId: z.string() }), body: jsonBody(z.object({ reason: z.string().max(240).optional() }).strict()) },
  responses: { 200: jsonResponse("OAuth request denied", passthroughResponse) },
});
app.openapi(denyAuthorizationRoute, async (c) => {
  const user = assertSuperAdmin(c);
  const requestId = c.req.valid("param").requestId;
  return ok(c, {
    ...await denyAuthorizationRequest(c.get("db"), requestId, user.id),
    completionUrl: getOAuthCompletionUrl({ requestId, ticket: await oauthCompletionTicket(requestId, c.env) }, c.env),
  });
});

const lookupDeviceRoute = createRoute({
  permission: PERMISSIONS.AGENT_ACCESS_MANAGE,
  agent: {
    exposure: "excluded",
    risk: "security",
    limits: { request: 4096, response: 16_384 },
    reason: "Human device-pairing verification accepts the short-lived user code only in the interactive dashboard pairing flow.",
    stability: "internal",
  },
  method: "post", path: "/device-authorizations/lookup", tags: ["Admin - Agent Access"],
  summary: "Look up a CLI device pairing",
  description: "Looks up a short-lived pairing request by the human-entered user code without exposing its device credential. `alsoStorefront` says that approving it also approves a separate storefront connection the tool asked for with it.",
  request: { body: jsonBody(z.object({ userCode: z.string().trim().min(8).max(12) }).strict()) },
  responses: { 200: jsonResponse("Safe device authorization", passthroughResponse) },
});
app.openapi(lookupDeviceRoute, async (c) => {
  assertSuperAdmin(c);
  const hmac = await hmacAgentOpaqueValue("device-user-code", c.req.valid("json").userCode.toUpperCase(), requirePepper(c.env));
  const row = await getDeviceAuthorizationByUserCodeHmac(c.get("db"), hmac);
  const companion = row.requestedResource === "dashboard"
    ? await findPendingDeviceCompanion(c.get("db"), await deviceCompanionHmac(row.id, requirePepper(c.env)))
    : null;
  const status = row.expiresAt <= new Date()
    ? "expired"
    : row.status === "consumed"
      ? "acknowledged"
      : row.status;
  return ok(c, { deviceAuthorization: {
    id: row.id,
    // Cleaned again for a pairing stored before names were cleaned as they enter.
    clientName: cleanAgentLabelOrNull(row.clientName, 80),
    profileName: cleanAgentLabelOrNull(row.profileName, 80),
    resource: row.requestedResource,
    alsoStorefront: companion !== null,
    status,
    expiresAt: row.expiresAt,
  } });
});

const approveDeviceRoute = createRoute({
  permission: PERMISSIONS.AGENT_ACCESS_MANAGE,
  agent: {
    exposure: "excluded",
    risk: "security",
    limits: { request: 65_536, response: 16_384 },
    reason: "Human device-pairing approval mints a CLI credential for encrypted one-time delivery and requires live 2FA-verified Super Admin consent.",
    stability: "internal",
  },
  method: "post", path: "/device-authorizations/{deviceId}/approve", tags: ["Admin - Agent Access"],
  summary: "Approve a CLI device pairing",
  description: "Human-only ceremony that approves a scoped CLI grant and prepares one-time credential delivery. A dashboard pairing started with `alsoStorefront` approves its storefront companion in the same step, with the same access choices, as a second, separate connection (`companion` in the result).",
  request: { params: z.object({ deviceId: z.string() }), body: jsonBody(selectionBodySchema) },
  responses: { 200: jsonResponse("Device approved", passthroughResponse) },
});
app.openapi(approveDeviceRoute, async (c) => {
  const user = assertSuperAdmin(c);
  const device = await c.get("db").query.agentDeviceAuthorizations.findFirst({ where: (table, { eq }) => eq(table.id, c.req.valid("param").deviceId) });
  if (!device || await isDeviceCompanion(c.get("db"), device, requirePepper(c.env))) {
    throw new ConflictError("Device authorization is unavailable");
  }
  const body = c.req.valid("json");
  const prepare = async (deviceId: string, resource: "dashboard" | "storefront") => {
    const credentialId = `agc_${nanoid(20)}`;
    const issued = await issueAgentCredential("cli", credentialId, requirePepper(c.env));
    return {
      deviceId,
      selection: resolveGrantSelection({ ...body, resource }, c.get("adminPermissions"), "cli"),
      credentialId,
      tokenHash: issued.tokenHash,
      tokenHint: issued.tokenHint,
      encryptedDeliveryEnvelope: encodeEncryptedCredential(await encryptCredentials(issued.token, requireEncryptionKey(c.env))),
    };
  };
  // The storefront pairing the tool asked for with this one: approved with it,
  // as its own connection with its own token, never by its own code.
  const companion = device.requestedResource === "dashboard"
    ? await findPendingDeviceCompanion(c.get("db"), await deviceCompanionHmac(device.id, requirePepper(c.env)))
    : null;
  return ok(c, await approveDeviceAuthorization(c.get("db"), {
    ...await prepare(device.id, device.requestedResource),
    actorUserId: user.id,
    ...(companion ? { companion: await prepare(companion.id, "storefront") } : {}),
  }));
});

const denyDeviceRoute = createRoute({
  permission: PERMISSIONS.AGENT_ACCESS_MANAGE,
  agent: {
    exposure: "excluded",
    risk: "security",
    limits: { request: 16_384, response: 16_384 },
    reason: "Human device-pairing denial requires live 2FA-verified Super Admin consent.",
    stability: "internal",
  },
  method: "post", path: "/device-authorizations/{deviceId}/deny", tags: ["Admin - Agent Access"],
  summary: "Deny a CLI device pairing",
  description: "Human-only ceremony that denies a pending CLI pairing request.",
  request: { params: z.object({ deviceId: z.string() }), body: jsonBody(z.object({ reason: z.string().max(240).optional() }).strict()) },
  responses: { 200: jsonResponse("Device denied", passthroughResponse) },
});
app.openapi(denyDeviceRoute, async (c) => {
  const user = assertSuperAdmin(c);
  const deviceId = c.req.valid("param").deviceId;
  const device = await c.get("db").query.agentDeviceAuthorizations.findFirst({ where: (table, { eq }) => eq(table.id, deviceId) });
  if (device && await isDeviceCompanion(c.get("db"), device, requirePepper(c.env))) {
    throw new NotFoundError("Pending device authorization not found");
  }
  // Its storefront companion, if the tool asked for one, is denied with it.
  return ok(c, await denyDeviceAuthorization(c.get("db"), deviceId, user.id, {
    companionUserCodeHmac: await deviceCompanionHmac(deviceId, requirePepper(c.env)),
  }));
});

/**
 * Whether `device` is the storefront companion of a dashboard pairing: started
 * in the same request (so the same `createdAt`), with the code slot that
 * pairing's id gives. A companion is decided only with that pairing.
 */
async function isDeviceCompanion(
  db: Parameters<typeof findPendingDeviceCompanion>[0],
  device: { requestedResource: string; createdAt: Date; userCodeHmac: string },
  pepper: string,
): Promise<boolean> {
  if (device.requestedResource !== "storefront") return false;
  const siblings = await db.query.agentDeviceAuthorizations.findMany({
    where: (table, { and, eq }) => and(eq(table.requestedResource, "dashboard"), eq(table.createdAt, device.createdAt)),
    columns: { id: true },
  });
  for (const sibling of siblings) {
    if (await deviceCompanionHmac(sibling.id, pepper) === device.userCodeHmac) return true;
  }
  return false;
}

const browserHandoffParams = z.object({
  handoffId: z.string().regex(/^abh_[A-Za-z0-9_-]{20}$/),
});
const openBrowserHandoffRoute = createRoute({
  method: "get",
  path: "/browser-handoffs/{handoffId}",
  operationId: "dashboard.agent_access.browser_handoff.open",
  // Browser-only ceremonies for the grant's owner (2FA-verified human session,
  // never an agent): a secure continuation and the approval of a gated change.
  permission: PERMISSIONS.AGENT_ACCESS_MANAGE,
  agent: {
    exposure: "excluded",
    risk: "security",
    limits: { request: 16_384, response: 16_384 },
    reason: "Browser-only handoff page bound to the same 2FA-verified administrator; agents receive only its non-secret resource link.",
    stability: "internal",
  },
  tags: ["Admin - Agent Access"],
  summary: "Open a secure agent browser handoff",
  description: "Browser-only page for a one-use continuation bound to the same 2FA-verified administrator.",
  request: { params: browserHandoffParams },
  responses: { 200: { description: "Private browser handoff page", content: { "text/html": { schema: z.string() } } } },
});
app.openapi(openBrowserHandoffRoute, async (c) => {
  assertBrowserHandoffSession(c);
  return browserHandoffPage();
});

const claimBrowserHandoffRoute = createRoute({
  method: "post",
  path: "/browser-handoffs/{handoffId}",
  operationId: "dashboard.agent_access.browser_handoff.claim",
  permission: PERMISSIONS.AGENT_ACCESS_MANAGE,
  agent: {
    exposure: "excluded",
    risk: "security",
    limits: { request: 16_384, response: 8192 },
    sensitive: true,
    reason: "Browser-only one-use claim returns sensitive continuation fields solely inside the authenticated browser session.",
    stability: "internal",
  },
  tags: ["Admin - Agent Access"],
  summary: "Claim a secure agent browser handoff",
  description: "Browser-only one-use claim; sensitive POST fields remain inside the authenticated browser.",
  request: { params: browserHandoffParams },
  responses: {
    200: jsonResponse("Private browser action", successEnvelope(z.object({
      action: z.object({
        url: z.url().max(512),
        method: z.literal("POST"),
        fields: z.record(z.string(), z.string().max(512)),
      }),
    }))),
  },
});
app.openapi(claimBrowserHandoffRoute, async (c) => {
  const ownerUserId = assertBrowserHandoffSession(c);
  const claimed = await claimAgentBrowserHandoff(
    c.get("db"),
    c.req.valid("param").handoffId,
    ownerUserId,
    c.env,
  );
  if (!claimed) throw new NotFoundError("This secure browser handoff is unavailable or expired");
  const principal = await resolveAgentPrincipalFromGrant(c.get("db"), {
    grantId: claimed.grantId,
    credentialId: claimed.credentialId,
    resource: claimed.resource,
  });
  const { resolveAgentOperationById } = await import("../../agent-access/direct-operation");
  const operation = resolveAgentOperationById(claimed.operationId);
  if (
    !principal ||
    principal.ownerUserId !== ownerUserId ||
    principal.authorityRevision !== claimed.authorityRevision ||
    !operation ||
    operation.surface !== claimed.resource ||
    operation.exposure !== "continuation" ||
    operation.sensitiveOutput !== true ||
    !await (await loadAgentAccessBackend()).authorizeOperation(principal, operation, c.env)
  ) {
    throw new ForbiddenError("This secure browser handoff is no longer authorized");
  }
  return ok(c, { action: claimed.action });
});

// A person approves one gated agent change (audit R2 F3): only the grant's
// owner, in the same 2FA-verified dashboard session, never an agent.
// approvals.ts loads the operation dispatcher, so the handlers import it on use.
const approvalParams = z.object({
  approvalId: z.string().regex(/^abh_[A-Za-z0-9_-]{20}$/),
});
const approvalSchema = z.object({
  approvalId: z.string(),
  status: z.enum(["pending", "approved"]),
  summary: z.string(),
  /**
   * What the change does, as typed rows the page labels by kind (never by
   * their text): the operation, each amount with its ISO currency, the
   * records it names, its settings, and the agent's own words, last.
   */
  rows: z.array(z.object({
    kind: z.enum(SUMMARY_ROW_KINDS),
    operationId: z.string(),
    /** The input field (`effects.*.config.basisPoints`): the page labels it from its own vocabulary, never shows it. */
    field: z.string().nullable(),
    /** Plain text for the agent; the page words `value`, `amount` and `code` instead. */
    text: z.string(),
    amount: z.string().optional(),
    currency: z.string().nullable().optional(),
    /** The stored value it replaces, when read: a money row's in the units of `amount`, a setting row's text ("" for none). */
    before: z.string().optional(),
    /** Every value the field carries; a target row's ids; a secret's last characters only. */
    values: z.array(z.union([z.string(), z.number(), z.boolean()]).nullable()).optional(),
    type: z.enum(SUMMARY_VALUE_TYPES).optional(),
    code: z.enum(SUMMARY_NOTE_CODES).optional(),
    count: z.number().int().min(0).optional(),
    /** A target row: the kind of record its ids name (named under `targets`), or `part` for a part of the record the change edits. */
    record: z.union([z.enum(CONFIRM_TARGET_KINDS), z.literal("part")]).optional(),
    /** A list's rows (an order's items): each value's entry, so the page shows one row per entry. */
    entries: z.array(z.number().int().min(0)).optional(),
    /** A price row: of each id in `values`, its price before (null: none), after, and from how many units, in `currency`. */
    prices: z.array(z.tuple([z.string().nullable(), z.string(), z.number().int().min(1)])).optional(),
    /** Several changes in one approval: which change the row belongs to, from 0. */
    step: z.number().int().min(0).optional(),
  })),
  operationIds: z.array(z.string()),
  expiresAt: z.string(),
  /** The connection that asks: its name and the client it runs in (null for an access key). */
  requester: z.object({
    name: z.string(),
    client: z.string().nullable(),
    kind: z.enum(["oauth", "pat", "cli"]),
  }).nullable(),
  /** Every record the change names, by kind: each id with its stored name (untrusted text, null when it has none), and how many. */
  targets: z.array(z.object({
    kind: z.enum(CONFIRM_TARGET_KINDS),
    total: z.number().int().min(0),
    records: z.array(z.object({
      id: z.string(),
      name: z.string().nullable(),
      /** A payment's or chargeback's amount in major units, with its currency. */
      amount: z.string().optional(),
      currency: z.string().optional(),
      /** A role: the permissions it grants. */
      permissions: z.array(z.string()).optional(),
      /** A built-in role: its key, named in the dashboard's language as the role picker names it. */
      builtInRole: z.enum(BUILT_IN_ROLE_KEYS).optional(),
    })),
  })),
  /** Why it cannot be approved (a record it cannot name, parts not shown); empty when it can. The approve call refuses the same. */
  unreviewable: z.array(z.string()),
  /** A digest of the records and of `ranBefore` as shown; send it back with an approval (refused with 409 `approval_changed` when they changed). */
  recordsDigest: z.string(),
  ranBefore: z.object({
    at: z.string(),
    again: z.enum(["nothing", "change", "money"]),
  }).nullable().openapi({ description: "Exactly this change ran before, or may have, in the last day, by any connection: when (ISO 8601), and what approving does now. `nothing`: it carries that run's retry key, so the store answers with its result; `change`: it runs again; `money`: it moves money a second time." }),
});
const pendingApprovalsSchema = z.object({
  approvals: z.array(approvalSchema.pick({ approvalId: true, rows: true, operationIds: true, expiresAt: true, requester: true })),
});
const listApprovalsRoute = createRoute({
  method: "get",
  path: "/approvals",
  operationId: "dashboard.agent_access.approval.list",
  // The owner's list of changes waiting for them (opened from it, answered above).
  permission: PERMISSIONS.AGENT_ACCESS_MANAGE,
  agent: {
    exposure: "excluded",
    risk: "security",
    limits: { request: 4096, response: 65_536 },
    reason: "Browser-only list of the signed-in owner's pending agent changes, so they can be approved without the agent's link; agents never read it.",
    stability: "internal",
  },
  tags: ["Admin - Agent Access"],
  summary: "List the changes agents wait for you to approve",
  description: "Browser-only: the signed-in owner's pending agent changes, newest first, each with what it does and who asks; open one to approve or decline it.",
  responses: { 200: jsonResponse("The pending changes", successEnvelope(pendingApprovalsSchema)) },
});
app.openapi(listApprovalsRoute, async (c) => {
  const ownerUserId = assertBrowserHandoffSession(c);
  const { listPendingAgentApprovals } = await import("../../agent-access/approvals");
  const approvals = await listPendingAgentApprovals(c.get("db"), c.env, ownerUserId);
  return ok(c, { approvals });
});

const getApprovalRoute = createRoute({
  method: "get",
  path: "/approvals/{approvalId}",
  operationId: "dashboard.agent_access.approval.get",
  permission: PERMISSIONS.AGENT_ACCESS_MANAGE,
  agent: {
    exposure: "excluded",
    risk: "security",
    limits: { request: 4096, response: 65_536 },
    reason: "Browser-only view of a gated agent change waiting for its owner's approval; agents receive only the approval link.",
    stability: "internal",
  },
  tags: ["Admin - Agent Access"],
  summary: "Read a change an agent asks to make",
  description: "Browser-only: the summary of one gated agent change waiting for (or given) its owner's approval.",
  request: { params: approvalParams },
  responses: { 200: jsonResponse("The change to approve", successEnvelope(approvalSchema)) },
});
app.openapi(getApprovalRoute, async (c) => {
  const ownerUserId = assertBrowserHandoffSession(c);
  const { readAgentApproval } = await import("../../agent-access/approvals");
  const approval = await readAgentApproval(c.get("db"), c.env, c.req.valid("param").approvalId, ownerUserId);
  if (!approval) throw new NotFoundError("This approval request is unavailable or expired");
  return ok(c, approval);
});

const decideApprovalRoute = createRoute({
  method: "post",
  path: "/approvals/{approvalId}",
  operationId: "dashboard.agent_access.approval.decide",
  permission: PERMISSIONS.AGENT_ACCESS_MANAGE,
  agent: {
    exposure: "excluded",
    risk: "security",
    limits: { request: 4096, response: 4096 },
    reason: "The grant owner's approval of a gated agent change; only that owner's 2FA-verified browser session may answer it, never an agent.",
    stability: "internal",
  },
  tags: ["Admin - Agent Access"],
  summary: "Approve or decline a change an agent asks to make",
  description: "Browser-only: the grant's owner approves (the agent's retry then runs once) or declines one gated agent change.",
  request: {
    params: approvalParams,
    body: jsonBody(z.object({
      decision: z.enum(["approve", "decline"]),
      /** The `recordsDigest` of the view the person approved. */
      recordsDigest: z.string().regex(/^[0-9a-f]{64}$/).optional(),
    })),
  },
  responses: { 200: jsonResponse("The answer was recorded", successEnvelope(z.object({ decision: z.enum(["approve", "decline"]) }))) },
});
app.openapi(decideApprovalRoute, async (c) => {
  const ownerUserId = assertBrowserHandoffSession(c);
  const { decision, recordsDigest } = c.req.valid("json");
  const { AgentApprovalChangedError, AgentApprovalNotReviewableError, approveAgentChange, decideAgentApproval } = await import("../../agent-access/approvals");
  const { approvalId } = c.req.valid("param");
  let applied: boolean;
  try {
    // What the page would not offer to approve, a direct call cannot approve either.
    applied = decision === "approve"
      ? await approveAgentChange(c.get("db"), c.env, approvalId, ownerUserId, recordsDigest ?? null)
      : await decideAgentApproval(c.get("db"), approvalId, ownerUserId, decision);
  } catch (error) {
    // A refused decision is logged as well as a recorded one: a 409 the owner keeps hitting shows up.
    if (error instanceof AgentApprovalNotReviewableError || error instanceof AgentApprovalChangedError) {
      logOpsEvent("warn", "agent_access.approval_refused", { decision, code: error.code, approval: approvalId.slice(0, 10) });
    }
    if (error instanceof AgentApprovalNotReviewableError) throw new AppError(409, error.code, error.message, { reasons: error.reasons });
    if (error instanceof AgentApprovalChangedError) throw new AppError(409, error.code, error.message);
    throw error;
  }
  if (!applied) throw new NotFoundError("This approval request is unavailable, already answered, or expired");
  logOpsEvent("info", "agent_access.approval_decided", { decision, approval: approvalId.slice(0, 10) });
  // What came in while this one waited rings now.
  await afterResponse(c, "agent approval notice", async () => (await import("../../agent-access/approval-notices")).ringOwner(c.get("db"), c.env, ownerUserId));
  return ok(c, { decision });
});

export const adminAgentAccessRoutes = app;
