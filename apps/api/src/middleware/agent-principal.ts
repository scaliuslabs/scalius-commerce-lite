import type { MiddlewareHandler } from "hono";
import { resolveAgentPrincipalFromBearer, resolveAgentPrincipalFromGrant } from "../agent-access/principal";
import { getBearerToken, parseAgentCredential } from "../agent-access/pat";
import { AgentGrantInactiveError } from "@scalius/core/errors";
import { ForbiddenError, UnauthorizedError } from "../utils/api-error";
import { isAgentRiskAllowed } from "../agent-access/types";
import {
  enforceAgentRateLimit,
  enforceAgentRequestBoundary,
  writeDeniedAgentRequestAudit,
} from "./agent-request-boundary";
import { getAgentDispatchPrincipal } from "../agent-access/dispatch-context";
import { enforceDirectAgentRequestBodyLimit } from "./direct-agent-request-body";
import { routedApiPath } from "../utils/routed-path";

function hasAnyCookie(cookieHeader: string | null | undefined): boolean {
  return Boolean(cookieHeader?.trim());
}

/** The header the storefront's proxy carries a browser's context token in (from its HttpOnly cookie). */
export const STOREFRONT_CONTEXT_TOKEN_HEADER = "X-Storefront-Context-Token";
/** The path a browser's context is created at (no token yet). */
const BROWSER_CONTEXT_CREATE_PATH = /\/storefront\/agent-contexts\/browser$/;

/**
 * A storefront context is driven by a buyer agent's credential or by a
 * browser (the storefront proxies its cart and checkout with the context's
 * token). A browser request carries no agent credential; the routes accept it
 * only on the operations a browser checkout uses.
 */
export const agentPrincipalMiddleware: MiddlewareHandler = async (c, next) => {
  const browserToken = c.req.header(STOREFRONT_CONTEXT_TOKEN_HEADER)?.trim();
  if (browserToken || (c.req.method === "POST" && BROWSER_CONTEXT_CREATE_PATH.test(routedApiPath(c)))) {
    if (c.req.header("Authorization")?.trim() || getAgentDispatchPrincipal(c.env)) {
      throw new ForbiddenError("A browser storefront context cannot be combined with agent credentials");
    }
    if (browserToken) c.set("storefrontContextToken", browserToken);
    c.header("Cache-Control", "private, no-store");
    await next();
    return;
  }
  const dispatchPrincipal = getAgentDispatchPrincipal(c.env);
  const token = getBearerToken(c.req.header("Authorization"));
  if (dispatchPrincipal && (c.req.header("Authorization")?.trim() || hasAnyCookie(c.req.header("Cookie")))) {
    throw new ForbiddenError("Internal agent dispatch cannot be combined with request credentials");
  }
  if (!dispatchPrincipal && (!token || !parseAgentCredential(token))) {
    throw new UnauthorizedError("Agent access requires a valid Bearer credential");
  }
  if (!dispatchPrincipal && hasAnyCookie(c.req.header("Cookie"))) {
    throw new ForbiddenError("Cookie and agent credentials cannot be combined");
  }

  const principal = dispatchPrincipal
    ? await resolveAgentPrincipalFromGrant(c.get("db"), {
        grantId: dispatchPrincipal.grantId,
        credentialId: dispatchPrincipal.credentialId,
        resource: dispatchPrincipal.resource,
      })
    : await resolveAgentPrincipalFromBearer(
        c.get("db"),
        token!,
        c.env.AGENT_TOKEN_PEPPER,
      );
  // A dispatch whose grant moved since it was authorized is an inactive connection; a bearer that resolves to nothing never authenticated.
  if (dispatchPrincipal && (
    !principal ||
    principal.ownerUserId !== dispatchPrincipal.ownerUserId ||
    principal.grantKind !== dispatchPrincipal.grantKind
  )) {
    throw new AgentGrantInactiveError();
  }
  if (!principal) throw new UnauthorizedError("Agent credential is invalid, expired, or revoked");

  const startedAt = Date.now();
  const { resolveDirectAgentOperation } = await import("../agent-access/direct-operation");
  const operation = resolveDirectAgentOperation(c.req.method, routedApiPath(c));
  if (!dispatchPrincipal) await enforceAgentRateLimit(c, principal);
  try {
    if (
      !operation ||
      (operation.exposure !== "execute" && operation.exposure !== "continuation") ||
      operation.surface !== principal.resource ||
      operation.surface !== "storefront" ||
      !operation.principals.some((value) => value === "admin" || value === "visitor" || value === "customer") ||
      !isAgentRiskAllowed(principal.riskCeiling, operation.risk) ||
      (operation.rbac.type !== "agentGrant" && operation.rbac.type !== "public")
    ) {
      throw new ForbiddenError(
        "This storefront operation is not available to direct agent credentials",
      );
    }
    if (!dispatchPrincipal) {
      await enforceDirectAgentRequestBodyLimit(c, operation);
    }
  } catch (error) {
    if (!dispatchPrincipal) {
      await writeDeniedAgentRequestAudit(c, principal, operation, startedAt, error);
    }
    throw error;
  }

  if (!operation) {
    throw new ForbiddenError(
      "This storefront operation is not available to direct agent credentials",
    );
  }

  c.set("agentPrincipal", principal);
  c.header("Cache-Control", "private, no-store");
  if (dispatchPrincipal) {
    await next();
  } else {
    await enforceAgentRequestBoundary(c, principal, operation, next, true);
  }
};
