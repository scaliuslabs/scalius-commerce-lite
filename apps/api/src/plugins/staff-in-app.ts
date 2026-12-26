// What one staff member may do in one app: which of its routes and screens
// they open, which of its rights they have, and what a run for them may do.
// Every gate of an app's dashboard side asks here, so there is one answer.
//
//   may use every app (apps.view to read, apps.use to act)   every route; every right; nothing is lent
//   holds `app:<id>`                                          the routes that ask for no right; nothing is lent
//   holds `app:<id>:<right>`                                  the routes that name the right; what its rights lend
//
// Lending is the only way a run exceeds its person, so it needs all three: the
// owner approved the scope for that right (`grant.lentScopes`, which the
// running manifest is already narrowed to), somebody gave the person that
// right by name, and the run is an admin route of this app, the only kind of
// run that has a person (host.ts, `invokeRoute`).
import { appPermission } from "@scalius/core/auth/rbac/app-rights";
import { PERMISSIONS } from "@scalius/core/auth/rbac/permissions";
import { effectivePluginPermissions, type PluginInstallation } from "@scalius/core/modules/plugins";
import { PLUGIN_SCOPES, type PluginScope } from "@scalius/shared/plugins";
import { grantedProtectedData, PROTECTED_DATA_SCOPES, type ProtectedCustomerData } from "@scalius/shared/plugins/protected-data";

type AppAsRun = Pick<PluginInstallation, "pluginId" | "grant" | "manifest">;

/** What an app's rights lend a person beyond their own permissions. */
export interface LentAccess {
  /** Each lent permission with the rights that lend it. */
  permissions: ReadonlyMap<string, readonly string[]>;
  /** Each lent scope with the rights that lend it: some confer no permission (`send_messages_any`). */
  scopes: ReadonlyMap<PluginScope, readonly string[]>;
  /** The buyer contact a call that needs lending reads: what the rights lend, or the person may see anyway. */
  protectedData: ReadonlySet<ProtectedCustomerData>;
}

export interface StaffInApp {
  /** The app's rights they have when they act so: `request.rights`. */
  rights(method: string): string[];
  /** Whether they may open a route or screen with this method. */
  opens(entry: { rights?: readonly string[] | undefined; scope?: PluginScope | undefined }, method: string): boolean;
  /** Whether they may open anything of the app at all: without it a run for them reaches nobody outside itself. */
  inApp: boolean;
  /**
   * Whether a scope of the app is theirs too: its staff permission is their
   * own, it is lent, or all it confers is (`write_orders` lends what
   * `read_orders` would). One that confers no permission (`send_messages_any`,
   * the buyer's contact) is never brought along by another.
   */
  holdsScope(scope: PluginScope): boolean;
  /** What a run for them may do: grant ∩ (own ∪ lent). */
  permissions: Set<string>;
  lent: LentAccess | null;
}

export function staffInApp(app: AppAsRun, held: ReadonlySet<string> = new Set()): StaffInApp {
  const declared = app.manifest.rights ?? [];
  // Without a grant nothing runs, and the manifest is not narrowed to one.
  const named = app.grant ? declared.filter((right) => held.has(appPermission(app.pluginId, right.id))) : [];
  const usesEveryApp = (method: string) => held.has(PERMISSIONS.APPS_VIEW) && (method === "GET" || held.has(PERMISSIONS.APPS_USE));
  const usesThisApp = held.has(appPermission(app.pluginId));

  const own = new Set([...effectivePluginPermissions(app.grant)].filter((permission) => held.has(permission)));
  const lentBy = new Map<string, string[]>();
  for (const right of named) {
    for (const permission of effectivePluginPermissions({ scopes: right.lends ?? [] })) {
      if (!held.has(permission)) lentBy.set(permission, [...(lentBy.get(permission) ?? []), right.id]);
    }
  }
  const lentScopes = new Map<PluginScope, string[]>();
  for (const right of named) for (const scope of right.lends ?? []) lentScopes.set(scope, [...(lentScopes.get(scope) ?? []), right.id]);
  const permissions = new Set([...own, ...lentBy.keys()]);
  const holdsScope = (scope: PluginScope) => {
    if (!app.grant?.scopes.includes(scope)) return false;
    if (held.has(PLUGIN_SCOPES[scope].staff) || lentScopes.has(scope)) return true;
    const confers = [...effectivePluginPermissions({ scopes: [scope] })];
    return confers.length > 0 && confers.every((permission) => permissions.has(permission));
  };

  return {
    rights: (method) => (usesEveryApp(method) ? declared : named).map((right) => right.id),
    opens({ rights, scope }, method) {
      const letIn = usesEveryApp(method) || (rights ? rights.some((id) => named.some((right) => right.id === id)) : usesThisApp);
      return letIn && (!scope || holdsScope(scope));
    },
    inApp: held.has(PERMISSIONS.APPS_VIEW) || usesThisApp || named.length > 0,
    holdsScope,
    permissions,
    lent: lentScopes.size === 0 ? null : {
      permissions: lentBy,
      scopes: lentScopes,
      protectedData: new Set([...grantedProtectedData(app.grant?.scopes ?? [])].filter((category) => {
        const scope = PROTECTED_DATA_SCOPES[category];
        return lentScopes.has(scope) || held.has(PLUGIN_SCOPES[scope].staff);
      })),
    },
  };
}
