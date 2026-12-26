// Plugin principals (packages/plugin-sdk/docs/apps.md, "Execution boundary"): a plugin
// calls `/api/v1` operations through the same dispatcher and admin
// authorization as agents (agent-access/dispatch.ts), as itself.
//
// Which operations a plugin may ever call is decided from operation metadata,
// never from operation-id strings:
//   - a dashboard operation, executable, plain JSON, under /api/v1/admin;
//   - not `security` risk, no sensitive or one-time-secret output, no
//     artifact, continuation or client-action transport;
//   - guarded by RBAC permissions (not super-admin-only, public or unmapped),
//     every one of them plugin-grantable (no team, agent access, webhook or
//     plugin management: `PLUGIN_RESERVED_PERMISSION_RESOURCES`);
//   - part of the stable app API (`x-scalius-agent.stability`), whoever made
//     the app.
// Within that set the installation's grant (its scopes, expanded to RBAC by
// `PLUGIN_SCOPES`) decides, and the risk ceiling is the highest risk the
// grant unlocks.

import type { Database } from "@scalius/database/client";
import { user } from "@scalius/database/schema";
import { getLiveUserPermissions } from "@scalius/core/auth/rbac/helpers";
import {
  effectivePluginPermissions,
  getActivePluginInstallation,
  isPluginGrantablePermission,
} from "@scalius/core/modules/plugins";
import { grantedProtectedData } from "@scalius/shared/plugins/protected-data";
import { PLUGIN_MESSAGE_ANY_SCOPE } from "@scalius/shared/plugins/messaging";
import { pluginMessageRecipientKey } from "@scalius/shared/plugins/manifest";
import { PLUGIN_SCOPES, type PluginScope } from "@scalius/shared/plugins/scopes";
import { eq } from "drizzle-orm";
import { AGENT_OPERATION_POLICIES } from "../generated/agent-operation-policies.gen";
import type { AgentOperationPolicy, AgentOperationRbac } from "../openapi/agent-operation-manifest";
import { isAgentRiskAllowed, type AgentRisk, type PluginPrincipal } from "../agent-access/types";
import { staffInApp } from "./staff-in-app";
import { isWithinRateLimit } from "../utils/rate-limit";

const CONTACT_SCOPES = ["read_customer_emails", "read_customer_phones"] as const satisfies readonly PluginScope[];
const RISK_ORDER: readonly AgentRisk[] = ["read", "write", "destructive", "financial", "security"];

function rbacPermissions(rbac: AgentOperationRbac): string[] | null {
  switch (rbac.type) {
    case "permission":
      return [rbac.permission, ...(rbac.app ? [rbac.app] : [])];
    case "anyOf":
    case "allOf":
      return [...rbac.permissions, ...(rbac.app ? [rbac.app] : [])];
    default:
      return null;
  }
}

/** Whether an app may ever call this operation, whatever its grant. */
export function isOperationAvailableToPlugins(operation: AgentOperationPolicy): boolean {
  if (operation.stability !== "stable") return false;
  if (operation.surface !== "dashboard" || operation.exposure !== "execute") return false;
  if (!operation.pathTemplate.startsWith("/api/v1/admin/")) return false;
  if (!operation.principals.includes("admin") && !operation.principals.includes("app")) return false;
  if (operation.transport !== "json" || operation.artifactOutput || operation.continuationOutput || operation.requiredClientAction) return false;
  if (operation.risk === "security" || operation.sensitiveOutput || operation.oneTimeSecretOutput) return false;
  const permissions = rbacPermissions(operation.rbac);
  return permissions !== null && permissions.length > 0 && permissions.every(isPluginGrantablePermission);
}

export function pluginRbacSatisfied(rbac: AgentOperationRbac, permissions: ReadonlySet<string>): boolean {
  // An app's answer is whole: what a field of it asks for, the app needs to call at all.
  if ("app" in rbac && rbac.app && !permissions.has(rbac.app)) return false;
  switch (rbac.type) {
    case "permission":
      return permissions.has(rbac.permission);
    case "anyOf":
      return rbac.permissions.some((permission) => permissions.has(permission));
    case "allOf":
      return rbac.permissions.every((permission) => permissions.has(permission));
    default:
      return false;
  }
}

/**
 * The highest risk among the operations an app may call that the permissions
 * unlock (`read` when they unlock none). Never `security`.
 */
export function derivePluginRiskCeiling(
  permissions: ReadonlySet<string>,
  operations: readonly AgentOperationPolicy[] = AGENT_OPERATION_POLICIES,
): AgentRisk {
  let ceiling = 0;
  for (const operation of operations) {
    if (!isOperationAvailableToPlugins(operation) || !pluginRbacSatisfied(operation.rbac, permissions)) continue;
    ceiling = Math.max(ceiling, RISK_ORDER.indexOf(operation.risk));
  }
  return RISK_ORDER[Math.min(ceiling, RISK_ORDER.indexOf("financial"))]!;
}

/** Availability, risk ceiling and grant, in that order. */
export function authorizePluginOperation(principal: PluginPrincipal, operation: AgentOperationPolicy): boolean {
  return isOperationAvailableToPlugins(operation)
    && isAgentRiskAllowed(principal.riskCeiling, operation.risk)
    && pluginRbacSatisfied(operation.rbac, principal.permissions);
}

/**
 * A run's permissions that remember which rights lent it one it asked for:
 * routes and their handlers ask with `has`, so the audit row names the right
 * whichever of them asked.
 */
class LendingPermissions extends Set<string> {
  constructor(permissions: Iterable<string>, private readonly lent: NonNullable<PluginPrincipal["lent"]>) {
    super(permissions);
  }
  override has(permission: string): boolean {
    for (const right of this.lent?.permissions.get(permission) ?? []) this.lent.used.add(right);
    return super.has(permission);
  }
}

/** The rights whose lending a call leaned on, for its audit row. */
export function lentRightsMetadata({ lent }: PluginPrincipal): Record<string, string> {
  return lent?.used.size ? { appRights: [...lent.used].sort().join(",") } : {};
}

/**
 * The principal as it answers this operation. One the operator may call
 * themselves reads buyer contact as the grant says; one that only lending
 * opens reads the contact that is lent too, or that they may see anyway.
 */
export function principalForOperation(principal: PluginPrincipal, operation: AgentOperationPolicy): PluginPrincipal {
  const { lent } = principal;
  if (!lent || pluginRbacSatisfied(operation.rbac, new Set([...principal.permissions].filter((permission) => !lent.permissions.has(permission))))) return principal;
  return { ...principal, protectedData: lent.protectedData };
}

/**
 * What a staff member may do right now: their fresh RBAC permissions, none
 * when they no longer exist or are suspended.
 */
export async function operatorPermissions(db: Database, userId: string): Promise<Set<string>> {
  return getLiveUserPermissions(db, userId);
}

/**
 * What an app runs under now, or null: not installed, not active, no approved
 * grant, or its approving Super Admin no longer exists or is banned
 * (background writes are recorded as that user, so a Super Admin must approve
 * the plugin again).
 */
export async function readLiveApproval(db: Database, pluginId: string) {
  const installation = await getActivePluginInstallation(db, pluginId);
  if (!installation?.grant || !installation.activatedBy) return null;
  const actor = await db.select({ id: user.id, banned: user.banned, banExpires: user.banExpires })
    .from(user).where(eq(user.id, installation.activatedBy)).get();
  if (!actor) return null;
  if (actor.banned && !(actor.banExpires && actor.banExpires.getTime() <= Date.now())) return null;
  return { installation, grant: installation.grant, actorUserId: actor.id };
}

/**
 * The live principal of an app, or null (`readLiveApproval`).
 *
 * With an operator (the staff member whose admin-route request runs the app)
 * the principal can never exceed that person and what the app's rights they
 * hold by name lend them: its permissions are the grant's ∩ (the operator's
 * current ones ∪ the lent ones), and its writes are recorded as theirs.
 * `used` collects the rights whose lending is leaned on (the caller's set
 * when the call is authorized again on its way).
 */
export async function resolvePluginPrincipal(
  db: Database,
  pluginId: string,
  operator?: { userId: string },
  used: Set<string> = new Set(),
): Promise<PluginPrincipal | null> {
  const [live, held] = await Promise.all([readLiveApproval(db, pluginId), operator ? operatorPermissions(db, operator.userId) : null]);
  if (!live) return null;
  const { installation, grant, actorUserId } = live;
  const staff = held ? staffInApp(installation, held) : null;
  const permissions = staff ? staff.permissions : effectivePluginPermissions(grant);
  const lent = staff?.lent ? { ...staff.lent, used } : null;
  // For a person, a scope is theirs or lent, as every other; asked only where it decides, so the audit names the right then.
  const mayUse = (scope: PluginScope) => {
    if (!staff) return grant.scopes.includes(scope);
    if (!staff.holdsScope(scope)) return false;
    if (!held!.has(PLUGIN_SCOPES[scope].staff)) for (const right of lent?.scopes.get(scope) ?? []) used.add(right);
    return true;
  };
  return {
    kind: "plugin",
    pluginId: installation.pluginId,
    version: installation.version,
    pluginName: installation.manifest.name,
    actorUserId,
    permissions: lent ? new LendingPermissions(permissions, lent) : permissions,
    protectedData: grantedProtectedData(grant.scopes),
    riskCeiling: derivePluginRiskCeiling(permissions),
    messaging: {
      get anyAddress() {
        return mayUse(PLUGIN_MESSAGE_ANY_SCOPE);
      },
      recipients: installation.manifest.messaging.recipients
        .filter((recipient) => grant.messageRecipients.includes(pluginMessageRecipientKey(recipient))),
    },
    ...(grant.readAppObjects.length ? { appObjects: {
      agreed: Object.fromEntries(Object.entries(installation.agreedAppObjects).filter(([name]) => grant.readAppObjects.includes(name))),
      // A contact is an email or a phone, and its field does not say which.
      get contacts() {
        return CONTACT_SCOPES.every(mayUse);
      },
    } } : {}),
    ...(operator ? { operator: { userId: operator.userId, inApp: staff!.inApp } } : {}),
    ...(lent ? { lent } : {}),
  };
}

/**
 * Whether the app may do one more `purpose` this minute, of the `perMinute`
 * the store gives it (`storeLimits().plugins`). Fails closed: without the
 * binding, or when it fails, nothing is allowed. A refused app waits
 * `RATE_LIMIT_WINDOW_SECONDS`.
 */
export async function pluginWithinRate(env: Env, purpose: "api" | "http" | "messaging", pluginId: string, perMinute: number): Promise<boolean> {
  try {
    return await isWithinRateLimit(env, "RL_STANDARD", `plugin-${purpose}`, pluginId, perMinute);
  } catch {
    return false;
  }
}
