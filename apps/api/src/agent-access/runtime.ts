import {
  AgentPayloadTooLargeError,
  agentNoStoreResponse,
  agentRateLimitedResponse,
  bufferBoundedAgentRequest,
  checkAgentRateLimit,
  withAgentNoStoreHeaders,
} from "./limits";
import { completeOAuthAuthorization, handleOAuthRequest } from "./oauth";
import { storeLimits } from "@scalius/shared/capacity";
import { getTrustedClientIpFromRequest } from "../utils/client-ip";
import { CHAT_EXTENSION_ORIGIN } from "@scalius/shared/chat-extension";
import { MEDIA_MULTIPART_PART_SIZE_BYTES } from "@scalius/shared/media-policy";
import {
  DASHBOARD_CHAT_PATH,
  DASHBOARD_MCP_PATH,
  DASHBOARD_OAUTH_PROTECTED_RESOURCE_METADATA_PATH,
  OAUTH_AUTHORIZE_PATH,
  OAUTH_AUTHORIZATION_SERVER_METADATA_PATH,
  OAUTH_REGISTER_PATH,
  OAUTH_TOKEN_PATH,
  STOREFRONT_MCP_PATH,
  STOREFRONT_OAUTH_PROTECTED_RESOURCE_METADATA_PATH,
  getOAuthCompletion,
  getMcpArtifactPath,
  getMcpUploadPartPath,
  isAgentAccessPath,
  isUnauthenticatedAgentEndpoint,
} from "./paths";

function configuredOrigin(value: string | undefined): string | null {
  if (!value?.trim()) return null;
  try {
    const url = new URL(value);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    return url.origin;
  } catch {
    return null;
  }
}

function canonicalApiOrigin(env: Env): string | null {
  const origin = configuredOrigin(env.PUBLIC_API_BASE_URL);
  if (!origin) return null;
  const url = new URL(origin);
  if (url.protocol !== "https:" && url.hostname !== "localhost") return null;
  return origin;
}

function validateHostAndOrigin(request: Request, env: Env): Response | null {
  const canonicalOrigin = canonicalApiOrigin(env);
  if (!canonicalOrigin || new URL(request.url).origin !== canonicalOrigin) {
    return agentNoStoreResponse("Misdirected Request", { status: 421 });
  }
  const browserOrigin = request.headers.get("Origin");
  if (!browserOrigin) return null;
  const allowedOrigins = new Set(
    [env.PUBLIC_API_BASE_URL, env.BETTER_AUTH_URL, env.STOREFRONT_URL]
      .map(configuredOrigin)
      .filter((origin): origin is string => origin !== null),
  );
  // The Scalius chat extension, by its one fixed ID: never any other extension.
  // It still needs a bearer token for everything but discovery and sign-in.
  allowedOrigins.add(CHAT_EXTENSION_ORIGIN);
  if (!allowedOrigins.has(browserOrigin)) {
    return agentNoStoreResponse("Origin is not allowed", { status: 403 });
  }
  return null;
}

function validateMethod(pathname: string, method: string): boolean {
  if (method === "OPTIONS") return true;
  if (pathname === DASHBOARD_MCP_PATH || pathname === STOREFRONT_MCP_PATH) {
    return method === "POST";
  }
  if (pathname === DASHBOARD_CHAT_PATH) return method === "GET" || method === "POST";
  if (getMcpArtifactPath(pathname)) return method === "GET";
  if (getMcpUploadPartPath(pathname)) return method === "PUT";
  if (
    pathname === OAUTH_AUTHORIZATION_SERVER_METADATA_PATH ||
    pathname === DASHBOARD_OAUTH_PROTECTED_RESOURCE_METADATA_PATH ||
    pathname === STOREFRONT_OAUTH_PROTECTED_RESOURCE_METADATA_PATH ||
    pathname === OAUTH_AUTHORIZE_PATH ||
    getOAuthCompletion(pathname) !== null
  ) {
    return method === "GET";
  }
  if (pathname === OAUTH_TOKEN_PATH || pathname === OAUTH_REGISTER_PATH) {
    return method === "POST";
  }
  return false;
}

function allowedMethods(pathname: string): string {
  if (pathname === DASHBOARD_CHAT_PATH) return "GET, POST, OPTIONS";
  if (getMcpUploadPartPath(pathname)) return "PUT, OPTIONS";
  return pathname === DASHBOARD_MCP_PATH || pathname === STOREFRONT_MCP_PATH
    || pathname === OAUTH_TOKEN_PATH || pathname === OAUTH_REGISTER_PATH
    ? "POST, OPTIONS"
    : "GET, OPTIONS";
}

function methodNotAllowed(pathname: string): Response {
  const allow = allowedMethods(pathname);
  return agentNoStoreResponse("Method Not Allowed", {
    status: 405,
    headers: { Allow: allow },
  });
}

function corsPreflightResponse(request: Request, pathname: string): Response {
  const allow = allowedMethods(pathname);
  const origin = request.headers.get("Origin");
  return agentNoStoreResponse(null, {
    status: 204,
    headers: {
      Allow: allow,
      "Access-Control-Allow-Origin": origin ?? "*",
      "Access-Control-Allow-Methods": allow,
      "Access-Control-Allow-Headers":
        "Content-Type, Accept, Authorization, MCP-Protocol-Version, Mcp-Method, Mcp-Name",
      "Access-Control-Max-Age": "3600",
    },
  });
}

function preAuthRateLimitClass(pathname: string): string {
  const artifact = getMcpArtifactPath(pathname);
  if (artifact) return `artifact.${artifact.resource}`;
  if (pathname === DASHBOARD_MCP_PATH) return "mcp.dashboard";
  if (pathname === DASHBOARD_CHAT_PATH) return "chat.dashboard";
  if (getMcpUploadPartPath(pathname)) return "upload.dashboard";
  if (pathname === STOREFRONT_MCP_PATH) return "mcp.storefront";
  if (pathname === OAUTH_AUTHORIZE_PATH) return "oauth.authorize";
  if (pathname === OAUTH_TOKEN_PATH) return "oauth.token";
  if (pathname === OAUTH_REGISTER_PATH) return "oauth.register";
  if (getOAuthCompletion(pathname)) return "oauth.complete";
  return "agent.unknown";
}

function isMcpPath(pathname: string): boolean {
  return pathname === DASHBOARD_MCP_PATH || pathname === STOREFRONT_MCP_PATH;
}

/** An HTTP refusal of an MCP call, as the JSON-RPC error a client shows its model instead of a blank message. */
function mcpErrorResponse(status: number, code: number, message: string, headers: HeadersInit): Response {
  const refusal = new Headers(headers);
  refusal.set("Content-Type", "application/json");
  refusal.delete("Content-Length");
  return agentNoStoreResponse(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code, message } }), { status, headers: refusal });
}

/** The provider's 401 (its `WWW-Authenticate` starts the sign-in) with words for a client that cannot sign in again by itself. */
function withReason(response: Response): Response {
  return mcpErrorResponse(401, -32_000, "This connection is not signed in: its credential is missing, expired or revoked. Nothing ran. Ask the store owner to reconnect it in Settings > Agent access.", response.headers);
}

export async function handleAgentAccessRequest(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
): Promise<Response> {
  const url = new URL(request.url);
  if (!isAgentAccessPath(url.pathname)) {
    return agentNoStoreResponse("Not Found", { status: 404 });
  }

  const rejected = validateHostAndOrigin(request, env);
  if (rejected) return rejected;
  if (!validateMethod(url.pathname, request.method.toUpperCase())) {
    return methodNotAllowed(url.pathname);
  }
  if (request.method.toUpperCase() === "OPTIONS") {
    return corsPreflightResponse(request, url.pathname);
  }

  if (isUnauthenticatedAgentEndpoint(url.pathname)) {
    // A call that carries a credential is held to its connection's own limit once the credential is
    // checked; before that, its address gets the plan's ordinary read ceiling, so one agent at work
    // never refuses itself. One without a credential, and every sign-in endpoint, keeps the strict limit.
    const connected = isMcpPath(url.pathname) || url.pathname === DASHBOARD_CHAT_PATH || getMcpUploadPartPath(url.pathname) !== null;
    const carries = connected && request.headers.has("Authorization");
    const key = `${carries ? "credential" : "unauth"}:${preAuthRateLimitClass(url.pathname)}:${getTrustedClientIpFromRequest(request, env)}`;
    let allowed: boolean;
    try {
      allowed = await checkAgentRateLimit(env, key, carries ? storeLimits().requests.readsPerMinute : undefined);
    } catch {
      return agentNoStoreResponse("Agent access is temporarily unavailable", {
        status: 503,
      });
    }
    if (!allowed && isMcpPath(url.pathname)) {
      return mcpErrorResponse(429, -32_000, "Too many requests from this network. Nothing ran: wait 60 s, then send the same call again.", { "Retry-After": "60" });
    }
    if (!allowed) return agentRateLimitedResponse();
  }

  let boundedRequest = request;
  if (request.body !== null) {
    try {
      boundedRequest = await bufferBoundedAgentRequest(
        request,
        getMcpUploadPartPath(url.pathname) ? MEDIA_MULTIPART_PART_SIZE_BYTES : undefined,
      );
    } catch (error) {
      if (error instanceof AgentPayloadTooLargeError) {
        return agentNoStoreResponse(error.message, { status: 413 });
      }
      return agentNoStoreResponse("Invalid request body", { status: 400 });
    }
  }

  try {
    const completion = getOAuthCompletion(url.pathname);
    const response = completion
      ? await completeOAuthAuthorization(completion, env)
      : await handleOAuthRequest(boundedRequest, env, ctx);
    if (response.status === 401 && isMcpPath(url.pathname)) return withReason(response);
    return withAgentNoStoreHeaders(response);
  } catch {
    return agentNoStoreResponse("Agent access request failed", { status: 409 });
  }
}
