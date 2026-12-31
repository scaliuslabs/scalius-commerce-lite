// Signing in to a store: OAuth 2.1 with PKCE against the store's own API, the
// way any agent connects (dynamic client registration, the dashboard's consent
// page, a token bound to the dashboard MCP resource). The side panel signs in;
// only the background worker refreshes, one refresh at a time, because a
// rotated refresh token presented twice revokes the whole connection.
import {
  discoverAuthorizationServerMetadata,
  exchangeAuthorization,
  refreshAuthorization,
  registerClient,
  startAuthorization,
} from "@modelcontextprotocol/client";
import { readConnection, tokensFrom, writeConnection, type StoreConnection, type StoredTokens, type StoreOrigins } from "./storage";

export const MCP_PATH = "/api/v1/mcp/dashboard";
const CHAT_PATH = `${MCP_PATH}/chat`;
const SCOPE = "agent:access";
/** Refresh this long before the access token expires. */
const EXPIRY_MARGIN_MS = 60_000;

export class SignedOutError extends Error {
  constructor() {
    super("Signed out of this store. Sign in again.");
  }
}

/**
 * The API origin from what staff paste: a bare host, a URL with a path (the
 * MCP address the dashboard shows), with or without a scheme. HTTPS only,
 * except localhost for development, as the API itself requires.
 */
export function normalizeApiOrigin(input: string): string | null {
  const trimmed = input.trim();
  if (!trimmed) return null;
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)
    ? trimmed
    : `${/^(localhost|127\.0\.0\.1)(:|\/|$)/.test(trimmed) ? "http" : "https"}://${trimmed}`;
  let url: URL;
  try {
    url = new URL(withScheme);
  } catch {
    return null;
  }
  const local = url.hostname === "localhost" || url.hostname === "127.0.0.1";
  if (url.protocol !== "https:" && !(local && url.protocol === "http:")) return null;
  return url.origin;
}

/** The host permission pattern for an origin (Chrome match patterns cover every port). */
export function originPattern(origin: string): string {
  const url = new URL(origin);
  return `${url.protocol}//${url.hostname}/*`;
}

/** The store's public origins, from the API (`GET /api/v1/platform`). */
export async function fetchStoreOrigins(apiOrigin: string): Promise<StoreOrigins> {
  const response = await fetch(`${apiOrigin}/api/v1/platform`, { headers: { Accept: "application/json" } })
    .catch(() => { throw new Error("No Scalius store answered at this address."); });
  if (!response.ok) throw new Error(`This is not a Scalius store API (HTTP ${response.status}).`);
  const body = await response.json() as { data?: { dashboardUrl?: string; storefrontUrl?: string } };
  const { dashboardUrl, storefrontUrl } = body.data ?? {};
  if (!dashboardUrl) throw new Error("This store has no dashboard address set yet.");
  return { dashboardOrigin: new URL(dashboardUrl).origin, storefrontOrigin: storefrontUrl ? new URL(storefrontUrl).origin : null };
}

/** Interactive sign-in: the store's consent page opens in a Chrome sign-in window. */
export async function signIn(apiOrigin: string, { dashboardOrigin, storefrontOrigin }: StoreOrigins): Promise<StoreConnection> {
  const existing = await readConnection(apiOrigin);
  const metadata = await discoverAuthorizationServerMetadata(apiOrigin);
  if (!metadata) throw new Error("This store does not offer agent sign-in.");
  const redirectUrl = chrome.identity.getRedirectURL();
  const client = existing?.client.redirect_uris?.includes(redirectUrl)
    ? existing.client
    : await registerClient(apiOrigin, {
      metadata,
      clientMetadata: {
        client_name: "Scalius Chat (Chrome)",
        redirect_uris: [redirectUrl],
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
      },
    });
  const resource = `${apiOrigin}${MCP_PATH}`;
  const state = crypto.randomUUID();
  const { authorizationUrl, codeVerifier } = await startAuthorization(apiOrigin, {
    metadata,
    clientInformation: client,
    redirectUrl,
    scope: SCOPE,
    state,
    resource,
  });
  const returned = await chrome.identity.launchWebAuthFlow({ url: authorizationUrl.href, interactive: true });
  if (!returned) throw new Error("Sign-in was closed before it finished.");
  const params = new URL(returned).searchParams;
  if (params.get("state") !== state) throw new Error("Sign-in answered for another request. Try again.");
  const error = params.get("error");
  if (error) throw new Error(error === "access_denied" ? "Access was not approved." : params.get("error_description") ?? error);
  const code = params.get("code");
  if (!code) throw new Error("Sign-in returned no code.");
  const tokens = await exchangeAuthorization(apiOrigin, {
    metadata,
    clientInformation: client,
    authorizationCode: code,
    iss: params.get("iss") ?? undefined,
    codeVerifier,
    redirectUri: redirectUrl,
    resource,
  });
  const connection: StoreConnection = {
    apiOrigin,
    dashboardOrigin,
    storefrontOrigin,
    label: new URL(dashboardOrigin).host,
    metadata,
    client,
    tokens: tokensFrom(tokens),
  };
  await writeConnection(connection);
  return connection;
}

const refreshing = new Map<string, Promise<StoredTokens>>();

/**
 * A valid access token for a store (background worker only). Concurrent
 * callers share one refresh; `force` refreshes even an unexpired token (the
 * server answered 401).
 */
export async function accessToken(apiOrigin: string, force = false, now = Date.now): Promise<string> {
  const connection = await readConnection(apiOrigin);
  if (!connection?.tokens) throw new SignedOutError();
  if (!force && connection.tokens.expiresAt - EXPIRY_MARGIN_MS > now()) return connection.tokens.accessToken;
  let pending = refreshing.get(apiOrigin);
  if (!pending) {
    pending = refreshTokens(connection, now).finally(() => refreshing.delete(apiOrigin));
    refreshing.set(apiOrigin, pending);
  }
  return (await pending).accessToken;
}

async function refreshTokens(connection: StoreConnection, now: () => number): Promise<StoredTokens> {
  const refreshToken = connection.tokens?.refreshToken;
  if (!refreshToken) {
    await writeConnection({ ...connection, tokens: null });
    throw new SignedOutError();
  }
  try {
    const fresh = await refreshAuthorization(connection.apiOrigin, {
      metadata: connection.metadata,
      clientInformation: connection.client,
      refreshToken,
      resource: `${connection.apiOrigin}${MCP_PATH}`,
    });
    const tokens = tokensFrom(fresh, refreshToken, now());
    await writeConnection({ ...connection, tokens });
    return tokens;
  } catch (error) {
    // A refused refresh token (the grant was revoked, expired or rotated
    // elsewhere) never works again: sign in again. A network failure keeps it.
    if (error instanceof Error && /invalid_grant|invalid_client|unauthorized_client/i.test(`${error.name} ${error.message} ${(error as { code?: string }).code ?? ""}`)) {
      await writeConnection({ ...connection, tokens: null });
      throw new SignedOutError();
    }
    throw error;
  }
}

/** Messages the side panel sends the background worker. */
export type TokenRequest = { type: "token"; apiOrigin: string; force?: boolean };
export type TokenResponse = { ok: true; token: string } | { ok: false; error: string; signedOut: boolean };

/** From an extension page: ask the background worker for a token. */
export async function requestAccessToken(apiOrigin: string, force = false): Promise<string> {
  const response = await chrome.runtime.sendMessage<TokenRequest, TokenResponse>({ type: "token", apiOrigin, force });
  if (!response) throw new Error("The extension's background worker did not answer.");
  if (!response.ok) throw response.signedOut ? new SignedOutError() : new Error(response.error);
  return response.token;
}
