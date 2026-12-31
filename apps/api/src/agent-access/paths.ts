import type { AgentResource } from "./types";

export const DASHBOARD_MCP_PATH = "/api/v1/mcp/dashboard";
export const STOREFRONT_MCP_PATH = "/api/v1/mcp/storefront";
/** Model calls for the chat extension: a child of the dashboard resource, so its token reaches it (chat.ts). */
export const DASHBOARD_CHAT_PATH = `${DASHBOARD_MCP_PATH}/chat`;
export const OAUTH_AUTHORIZE_PATH = "/oauth/authorize";
export const OAUTH_TOKEN_PATH = "/oauth/token";
export const OAUTH_REGISTER_PATH = "/oauth/register";
export const OAUTH_AUTHORIZATION_SERVER_METADATA_PATH =
  "/.well-known/oauth-authorization-server";
const OAUTH_PROTECTED_RESOURCE_METADATA_PREFIX =
  "/.well-known/oauth-protected-resource";
export const DASHBOARD_OAUTH_PROTECTED_RESOURCE_METADATA_PATH =
  `${OAUTH_PROTECTED_RESOURCE_METADATA_PREFIX}${DASHBOARD_MCP_PATH}`;
export const STOREFRONT_OAUTH_PROTECTED_RESOURCE_METADATA_PATH =
  `${OAUTH_PROTECTED_RESOURCE_METADATA_PREFIX}${STOREFRONT_MCP_PATH}`;
const OAUTH_COMPLETION_PREFIX = "/oauth/complete/";

const AUTHORIZATION_REQUEST_ID_PATTERN = /^aar_[A-Za-z0-9_-]{20}$/;
const COMPLETION_PATTERN = /^(aar_[A-Za-z0-9_-]{20})\/([0-9a-f]{64})$/;
const MCP_ARTIFACT_PATH_PATTERN = /^\/api\/v1\/mcp\/(dashboard|storefront)\/artifacts\/(aah_[A-Za-z0-9_-]{20})$/;

/** One chunk of a started media upload (upload-part.ts): a child of the dashboard resource, as the chat path is. */
const MCP_UPLOAD_PART_PATTERN = /^\/api\/v1\/mcp\/dashboard\/uploads\/([A-Za-z0-9_-]{8,160})\/parts\/([1-9][0-9]?)$/;

const EXACT_AGENT_ACCESS_PATHS = new Set([
  DASHBOARD_MCP_PATH,
  DASHBOARD_CHAT_PATH,
  STOREFRONT_MCP_PATH,
  OAUTH_AUTHORIZE_PATH,
  OAUTH_TOKEN_PATH,
  OAUTH_REGISTER_PATH,
  OAUTH_AUTHORIZATION_SERVER_METADATA_PATH,
  DASHBOARD_OAUTH_PROTECTED_RESOURCE_METADATA_PATH,
  STOREFRONT_OAUTH_PROTECTED_RESOURCE_METADATA_PATH,
]);

export function getMcpPath(resource: AgentResource): string {
  return resource === "dashboard" ? DASHBOARD_MCP_PATH : STOREFRONT_MCP_PATH;
}

/** The MCP resource a path belongs to: its endpoint, a child path, or its protected resource metadata. */
export function getMcpResourceForPath(pathname: string): AgentResource | null {
  for (const resource of ["dashboard", "storefront"] as const) {
    const mcpPath = getMcpPath(resource);
    if (
      pathname === mcpPath ||
      pathname.startsWith(`${mcpPath}/`) ||
      pathname === `${OAUTH_PROTECTED_RESOURCE_METADATA_PREFIX}${mcpPath}`
    ) return resource;
  }
  return null;
}

/**
 * A decided sign-in to complete: its request, whose id whoever started it
 * knows, and the ticket only the owner's decision is answered with
 * (`oauthCompletionTicket`).
 */
export interface OAuthCompletion {
  requestId: string;
  ticket: string;
}

export function getOAuthCompletion(pathname: string): OAuthCompletion | null {
  if (!pathname.startsWith(OAUTH_COMPLETION_PREFIX)) return null;
  const match = COMPLETION_PATTERN.exec(pathname.slice(OAUTH_COMPLETION_PREFIX.length));
  return match ? { requestId: match[1]!, ticket: match[2]! } : null;
}

export function getOAuthCompletionUrl({ requestId, ticket }: OAuthCompletion, env: Env): string {
  if (!AUTHORIZATION_REQUEST_ID_PATTERN.test(requestId)) {
    throw new Error("OAuth authorization request ID is invalid");
  }
  const configured = env.PUBLIC_API_BASE_URL?.trim();
  if (!configured) throw new Error("PUBLIC_API_BASE_URL is required for OAuth");
  const parsed = new URL(configured);
  if (parsed.protocol !== "https:" && parsed.hostname !== "localhost") {
    throw new Error("PUBLIC_API_BASE_URL must be HTTPS outside localhost");
  }
  return `${parsed.origin}${OAUTH_COMPLETION_PREFIX}${requestId}/${ticket}`;
}

export function getMcpArtifactPath(
  pathname: string,
): { resource: AgentResource; artifactId: string } | null {
  const match = pathname.match(MCP_ARTIFACT_PATH_PATTERN);
  if (!match) return null;
  return { resource: match[1] as AgentResource, artifactId: match[2]! };
}

export type AgentUploadPartPath = { id: string; partNumber: number };

export function getMcpUploadPartPath(pathname: string): AgentUploadPartPath | null {
  const match = pathname.match(MCP_UPLOAD_PART_PATTERN);
  return match ? { id: match[1]!, partNumber: Number(match[2]) } : null;
}

export function isAgentAccessPath(pathname: string): boolean {
  return (
    EXACT_AGENT_ACCESS_PATHS.has(pathname) ||
    getMcpArtifactPath(pathname) !== null ||
    getMcpUploadPartPath(pathname) !== null ||
    getOAuthCompletion(pathname) !== null
  );
}

export function isUnauthenticatedAgentEndpoint(pathname: string): boolean {
  return (
    pathname === DASHBOARD_MCP_PATH ||
    pathname === DASHBOARD_CHAT_PATH ||
    pathname === STOREFRONT_MCP_PATH ||
    getMcpArtifactPath(pathname) !== null ||
    getMcpUploadPartPath(pathname) !== null ||
    pathname === OAUTH_AUTHORIZE_PATH ||
    pathname === OAUTH_TOKEN_PATH ||
    pathname === OAUTH_REGISTER_PATH ||
    getOAuthCompletion(pathname) !== null
  );
}
