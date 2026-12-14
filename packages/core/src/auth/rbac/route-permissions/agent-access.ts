// Route permissions for the agent access API.
import { PERMISSIONS } from "../permissions";
import { ANY_STAFF, type RoutePermissionMap } from "./shared";

export const AGENT_ACCESS_ROUTE_PERMISSIONS: RoutePermissionMap = {
  // =============================================
  // Agent Access API
  // =============================================
  "/api/v1/admin/agent-access/connections": {
    GET: { permission: PERMISSIONS.AGENT_ACCESS_VIEW },
  },
  "/api/v1/admin/agent-access/connections/revoked": {
    DELETE: { permission: PERMISSIONS.AGENT_ACCESS_MANAGE },
  },
  "/api/v1/admin/agent-access/connections/*": {
    GET: { permission: PERMISSIONS.AGENT_ACCESS_VIEW },
  },
  "/api/v1/admin/agent-access/connections/*/events": {
    GET: { permission: PERMISSIONS.AGENT_ACCESS_VIEW },
  },
  "/api/v1/admin/agent-access/connections/*/dismiss-security-notice": {
    POST: { permission: PERMISSIONS.AGENT_ACCESS_MANAGE },
  },
  // An agent connection's own approval requests: any connection reads its own.
  "/api/v1/admin/agent-access/my-approvals": {
    GET: { anyOf: ANY_STAFF },
  },
  "/api/v1/admin/agent-access/tokens": {
    POST: { permission: PERMISSIONS.AGENT_ACCESS_MANAGE },
  },
  "/api/v1/admin/agent-access/tokens/*/rotate": {
    POST: { permission: PERMISSIONS.AGENT_ACCESS_MANAGE },
  },
  "/api/v1/admin/agent-access/grants/*": {
    PATCH: { permission: PERMISSIONS.AGENT_ACCESS_MANAGE },
    DELETE: { permission: PERMISSIONS.AGENT_ACCESS_MANAGE },
  },
  "/api/v1/admin/agent-access/revoke-all": {
    POST: { permission: PERMISSIONS.AGENT_ACCESS_MANAGE },
  },
  "/api/v1/admin/agent-access/authorization-requests/*": {
    GET: { permission: PERMISSIONS.AGENT_ACCESS_VIEW },
  },
  "/api/v1/admin/agent-access/authorization-requests/*/approve": {
    POST: { permission: PERMISSIONS.AGENT_ACCESS_MANAGE },
  },
  "/api/v1/admin/agent-access/authorization-requests/*/deny": {
    POST: { permission: PERMISSIONS.AGENT_ACCESS_MANAGE },
  },
  "/api/v1/admin/agent-access/device-authorizations/lookup": {
    POST: { permission: PERMISSIONS.AGENT_ACCESS_MANAGE },
  },
  "/api/v1/admin/agent-access/device-authorizations/*/approve": {
    POST: { permission: PERMISSIONS.AGENT_ACCESS_MANAGE },
  },
  "/api/v1/admin/agent-access/device-authorizations/*/deny": {
    POST: { permission: PERMISSIONS.AGENT_ACCESS_MANAGE },
  },
  // Browser-only ceremonies for the grant's owner (2FA-verified human session,
  // never an agent): a secure continuation and the approval of a gated change.
  "/api/v1/admin/agent-access/browser-handoffs/*": {
    GET: { permission: PERMISSIONS.AGENT_ACCESS_MANAGE },
    POST: { permission: PERMISSIONS.AGENT_ACCESS_MANAGE },
  },
  // The owner's list of changes waiting for them (opened from it, answered above).
  "/api/v1/admin/agent-access/approvals": {
    GET: { permission: PERMISSIONS.AGENT_ACCESS_MANAGE },
  },
  "/api/v1/admin/agent-access/approvals/*": {
    GET: { permission: PERMISSIONS.AGENT_ACCESS_MANAGE },
    POST: { permission: PERMISSIONS.AGENT_ACCESS_MANAGE },
  },
};
