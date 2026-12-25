// Access scopes as the dashboard lists them for a merchant to agree to: on
// the consent screen, a feature's dialog and beside a right that lends them.
import { z } from "@hono/zod-openapi";
import { PERMISSION_METADATA } from "@scalius/core/auth/rbac/permission-metadata";
import { effectivePluginPermissions } from "@scalius/core/modules/plugins";
import { PLUGIN_SCOPE_NAMES, isSensitivePluginScope, type PluginScope } from "@scalius/shared/plugins";

export const scopeRowSchema = z.object({
  name: z.enum(PLUGIN_SCOPE_NAMES),
  risk: z.enum(["read", "write", "destructive", "financial"]).openapi({ description: "The highest risk among the operations the scope lets this app call." }),
  sensitive: z.boolean().openapi({ description: "The scope reaches sensitive data or settings." }),
});

/** Each scope with the highest risk among the operations it lets an app call. */
export async function scopeRows(scopes: readonly PluginScope[]): Promise<Array<z.infer<typeof scopeRowSchema>>> {
  // The operation catalogue (risk per permission) loads only for a request that lists scopes.
  const { derivePluginRiskCeiling } = await import("./authority");
  return scopes.map((name) => {
    const permissions = effectivePluginPermissions({ scopes: [name] });
    const risk = derivePluginRiskCeiling(permissions);
    return {
      name,
      risk: (risk === "security" ? "financial" : risk) as "read" | "write" | "destructive" | "financial",
      // Buyer contact data (a protected customer data scope) and mail to any address are always sensitive.
      sensitive: isSensitivePluginScope(name)
        || [...permissions].some((permission) => (PERMISSION_METADATA as Record<string, { isSensitive?: boolean }>)[permission]?.isSensitive === true),
    };
  });
}
