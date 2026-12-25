import type { PluginInstallation } from "@scalius/core/modules/plugins";
import { PLUGIN_SCOPES, type PluginScope } from "@scalius/shared/plugins";

/**
 * Whether a staff member may open what an app gates by one of its scopes (an
 * admin route, a full screen): the app's grant holds the scope and the
 * person its dashboard permission. An ungated one is open to whoever may use
 * the app.
 */
export function staffHoldsScope(
  installation: Pick<PluginInstallation, "grant">,
  scope: PluginScope | undefined,
  staffPermissions: ReadonlySet<string> | undefined,
): boolean {
  if (!scope) return true;
  return installation.grant?.scopes.includes(scope) === true && staffPermissions?.has(PLUGIN_SCOPES[scope].staff) === true;
}
