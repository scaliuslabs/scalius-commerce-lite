// What an app's own webhook subscriptions may do (operation-registry/README.md,
// `write_webhooks`): its live grant's approved hosts, event topics and
// protected customer data, and the resources it may read, from the active
// installation. A delivery carries the resource whole, so its endpoint gets
// only what the app could read with the resource's own stable read
// (`orders.get` for an order). The routes check a subscription against it when
// the app writes one, fan-out checks each event, and a delivery checks again.
// A pass reads it once per app, so a right taken away while a pass runs (15
// seconds at most) ends with the next one.
import type { Database } from "@scalius/database/client";
import type { AppWebhookAccess, AppWebhookAccessReader } from "@scalius/core/modules/events";
import { EVENT_RESOURCE_TYPES, eventReadOperation, type EventResourceType } from "@scalius/shared/events";
import { STABLE_APP_OPERATIONS } from "@scalius/shared/plugins/app-operations";
import { PROTECTED_CUSTOMER_DATA, grantedProtectedData } from "@scalius/shared/plugins/protected-data";

/** The scope that lets an app keep webhook subscriptions. */
const APP_WEBHOOK_SCOPE = "write_webhooks";

/** The app's webhook access, or null: no live approval (`readLiveApproval`) or no `write_webhooks`. */
export async function readAppWebhookAccess(db: Database, pluginId: string): Promise<AppWebhookAccess | null> {
  // Loaded on demand: the event drain reaches it only for an app-owned delivery.
  const [{ effectivePluginPermissions }, { pluginRbacSatisfied, readLiveApproval }, { AGENT_OPERATION_POLICIES }] = await Promise.all([
    import("@scalius/core/modules/plugins"),
    import("./authority"),
    import("../generated/agent-operation-policies.gen"),
  ]);
  const grant = (await readLiveApproval(db, pluginId))?.grant;
  if (!grant || !grant.scopes.includes(APP_WEBHOOK_SCOPE)) return null;
  const protectedData = grantedProtectedData(grant.scopes);
  const permissions = effectivePluginPermissions(grant);
  const mayRead = (type: EventResourceType) => {
    const read = eventReadOperation(type);
    const policy = read && AGENT_OPERATION_POLICIES.find((operation) => operation.operationId === STABLE_APP_OPERATIONS[read]);
    return Boolean(policy && pluginRbacSatisfied(policy.rbac, permissions));
  };
  return {
    allowedHosts: [...grant.allowedHosts],
    topics: [...grant.events],
    customerData: PROTECTED_CUSTOMER_DATA.filter((category) => protectedData.has(category)),
    permissions,
    reads: new Set(EVENT_RESOURCE_TYPES.filter(mayRead)),
  };
}

/** One reader per fan-out or send pass: each app's grant is read once however many deliveries it has. */
export function appWebhookAccessReader(db: Database): AppWebhookAccessReader {
  const seen = new Map<string, Promise<AppWebhookAccess | null>>();
  return (pluginId) => {
    let access = seen.get(pluginId);
    if (!access) {
      access = readAppWebhookAccess(db, pluginId);
      seen.set(pluginId, access);
    }
    return access;
  };
}
