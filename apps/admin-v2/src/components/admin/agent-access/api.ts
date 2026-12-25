import {
  deleteApiV1AdminAgentAccessAllowedHostsByHost,
  deleteApiV1AdminAgentAccessConnectionsRevoked,
  getApiV1AdminAgentAccessAllowedHosts,
  postApiV1AdminAgentAccessConnectionsByGrantIdDismissSecurityNotice,
  deleteApiV1AdminAgentAccessGrantsByGrantId,
  getApiV1AdminAgentAccessApprovals,
  getApiV1AdminAgentAccessAuthorizationRequestsByRequestId,
  getApiV1AdminAgentAccessConnections,
  getApiV1AdminAgentAccessConnectionsByGrantIdEvents,
  getApiV1Platform,
  postApiV1AdminAgentAccessAuthorizationRequestsByRequestIdApprove,
  postApiV1AdminAgentAccessAuthorizationRequestsByRequestIdDeny,
  postApiV1AdminAgentAccessDeviceAuthorizationsByDeviceIdApprove,
  postApiV1AdminAgentAccessDeviceAuthorizationsByDeviceIdDeny,
  postApiV1AdminAgentAccessDeviceAuthorizationsLookup,
  postApiV1AdminAgentAccessRevokeAll,
  postApiV1AdminAgentAccessTokens,
  postApiV1AdminAgentAccessTokensByCredentialIdRotate,
} from "@scalius/api-client/sdk";
import { apiData } from "~/lib/api";

import type {
  AgentAuditEventsPage,
  AgentAuthorizationDecisionResult,
  AgentAuthorizationRequest,
  AgentClearableConnections,
  AgentConnectionStatusFilter,
  AgentConnectionsPage,
  AgentDeviceDecisionResult,
  AgentDeviceAuthorization,
  AgentGrantKind,
  AgentGrantSelection,
  AgentPurgeRevokedResult,
  AgentResource,
  AgentRotateResult,
  AgentSecretResult,
  CreateAgentTokenInput,
  PendingAgentApproval,
} from "./types";

/**
 * Contract gap: the Agent Access routes declare their responses as open
 * records, so this module keeps its own response types (./types) and states
 * them at each call. Requests are still checked against the contract.
 */
const typed = <T>(call: Promise<unknown>) => call as Promise<T>;

export function listAgentConnections(params?: {
  page?: number;
  limit?: number;
  status?: AgentConnectionStatusFilter;
  resource?: AgentResource;
  kind?: AgentGrantKind;
}): Promise<AgentConnectionsPage> {
  return typed(apiData(getApiV1AdminAgentAccessConnections({ query: params })));
}

/** The sites outside the shop an owner allowed assistants to use without asking. */
export async function listAllowedAgentHosts() {
  return (await apiData(getApiV1AdminAgentAccessAllowedHosts())).hosts;
}

export function removeAllowedAgentHost(host: string) {
  return apiData(deleteApiV1AdminAgentAccessAllowedHostsByHost({ path: { host } }));
}

export async function countClearableAgentConnections(): Promise<AgentClearableConnections> {
  const [revokedPage, expiredPage] = await Promise.all([
    listAgentConnections({ page: 1, limit: 1, status: "revoked" }),
    listAgentConnections({ page: 1, limit: 1, status: "expired" }),
  ]);
  const revoked = revokedPage.pagination.total;
  const expired = expiredPage.pagination.total;
  return { revoked, expired, total: revoked + expired };
}

/**
 * Permanently deletes every revoked and expired connection (optionally for one
 * resource) together with its credentials, artifacts, and audit history.
 */
/** Staff read a security revocation: it leaves the attention list and "Clear old connections" may remove it. */
export function dismissAgentSecurityRevocation(grantId: string): Promise<unknown> {
  return apiData(postApiV1AdminAgentAccessConnectionsByGrantIdDismissSecurityNotice({ path: { grantId }, body: {} }));
}

export function purgeRevokedAgentConnections(
  resource?: AgentResource,
): Promise<AgentPurgeRevokedResult> {
  return apiData(deleteApiV1AdminAgentAccessConnectionsRevoked({ query: { resource } }));
}

export function createAgentToken(
  input: CreateAgentTokenInput,
): Promise<AgentSecretResult> {
  return typed(apiData(postApiV1AdminAgentAccessTokens({ body: input })));
}

/** Replaces an active key. The new key is returned once; the old one stops working. */
export function rotateAgentCredential(credentialId: string): Promise<AgentRotateResult> {
  return typed(apiData(postApiV1AdminAgentAccessTokensByCredentialIdRotate({
    path: { credentialId },
    body: {},
  })));
}

/** Newest audit events for one connection. */
/** The signed-in owner's agent changes waiting for approval (a 2FA-verified session only). */
export async function listPendingAgentApprovals(): Promise<PendingAgentApproval[]> {
  return (await typed<{ approvals: PendingAgentApproval[] }>(apiData(getApiV1AdminAgentAccessApprovals()))).approvals;
}

export function listAgentConnectionEvents(
  grantId: string,
  params?: { page?: number; limit?: number },
): Promise<AgentAuditEventsPage> {
  return typed(apiData(getApiV1AdminAgentAccessConnectionsByGrantIdEvents({
    path: { grantId },
    query: params,
  })));
}

export function revokeAgentGrant(
  grantId: string,
  reason?: string,
): Promise<void> {
  return apiData(deleteApiV1AdminAgentAccessGrantsByGrantId({
    path: { grantId },
    body: reason ? { reason } : {},
  })).then(() => undefined);
}

export function revokeAllAgentGrants(reason?: string): Promise<{
  count: number;
}> {
  return typed(apiData(postApiV1AdminAgentAccessRevokeAll({ body: reason ? { reason } : {} })));
}

export function getAgentAuthorizationRequest(
  requestId: string,
): Promise<AgentAuthorizationRequest> {
  return typed<{ authorizationRequest: AgentAuthorizationRequest }>(
    apiData(getApiV1AdminAgentAccessAuthorizationRequestsByRequestId({ path: { requestId } })),
  ).then((result) => result.authorizationRequest);
}

export function approveAgentAuthorizationRequest(
  requestId: string,
  selection: AgentGrantSelection & { label?: string },
): Promise<AgentAuthorizationDecisionResult> {
  // An approval takes the access only: the resource is the request's, and the
  // approval policy is set on keys alone.
  const { resource: _resource, confirmPolicy: _confirmPolicy, ...approval } = selection;
  return typed(apiData(postApiV1AdminAgentAccessAuthorizationRequestsByRequestIdApprove({
    path: { requestId },
    body: approval,
  })));
}

export function denyAgentAuthorizationRequest(
  requestId: string,
  reason?: string,
): Promise<AgentAuthorizationDecisionResult> {
  return typed(apiData(postApiV1AdminAgentAccessAuthorizationRequestsByRequestIdDeny({
    path: { requestId },
    body: reason ? { reason } : {},
  })));
}

export function lookupAgentDeviceAuthorization(
  userCode: string,
): Promise<AgentDeviceAuthorization> {
  return typed<{ deviceAuthorization: AgentDeviceAuthorization }>(
    apiData(postApiV1AdminAgentAccessDeviceAuthorizationsLookup({ body: { userCode } })),
  ).then((result) => result.deviceAuthorization);
}

export function approveAgentDeviceAuthorization(
  deviceId: string,
  selection: AgentGrantSelection & { label?: string },
): Promise<AgentDeviceDecisionResult> {
  const { resource: _resource, confirmPolicy: _confirmPolicy, ...approval } = selection;
  return typed(apiData(postApiV1AdminAgentAccessDeviceAuthorizationsByDeviceIdApprove({
    path: { deviceId },
    body: approval,
  })));
}

export function denyAgentDeviceAuthorization(
  deviceId: string,
  reason?: string,
): Promise<AgentDeviceDecisionResult> {
  return typed(apiData(postApiV1AdminAgentAccessDeviceAuthorizationsByDeviceIdDeny({
    path: { deviceId },
    body: reason ? { reason } : {},
  })));
}

/**
 * The public API origin from Platform settings (Settings → Store details → Web
 * addresses), as the API Worker resolves it; `null` while the merchant has not
 * set it or it is not a usable address (HTTPS, or localhost for local work).
 */
export async function getAgentSetupOrigin(): Promise<string | null> {
  const { apiUrl } = await apiData(getApiV1Platform());
  if (!apiUrl) return null;
  try {
    const url = new URL(apiUrl);
    return url.protocol === "https:" || url.hostname === "localhost" ? url.origin : null;
  } catch {
    return null;
  }
}
