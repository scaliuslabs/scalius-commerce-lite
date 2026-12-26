// Access scopes as the dashboard lists them for a merchant to agree to: on
// the consent screen, a feature's dialog and beside a right that lends them.
import { z } from "@hono/zod-openapi";
import { PERMISSION_METADATA } from "@scalius/core/auth/rbac/permission-metadata";
import { effectivePluginPermissions } from "@scalius/core/modules/plugins";
import { PLUGIN_SCOPE_NAMES, isSensitivePluginScope, type PluginManifest, type PluginScope } from "@scalius/shared/plugins";
import { pluginTranslationFor } from "@scalius/shared/plugins/manifest-translation";

export const scopeRowSchema = z.object({
  name: z.enum(PLUGIN_SCOPE_NAMES),
  label: z.string().openapi({ description: "Its short name, in the reader's language (Accept-Language)." }),
  help: z.string().openapi({ description: "What it lets the app do, in the reader's language." }),
  risk: z.enum(["read", "write", "destructive", "financial"]).openapi({ description: "The highest risk among the operations the scope lets this app call." }),
  sensitive: z.boolean().openapi({ description: "The scope reaches sensitive data or settings." }),
});

/** An app's rights with its own words for them in the reader's language, else as the manifest has them. */
export function rightsFor(manifest: Pick<PluginManifest, "rights" | "translations">, language: string | null) {
  const words = pluginTranslationFor(manifest.translations, language)?.rights;
  return (manifest.rights ?? []).map((right) => ({ ...right, name: words?.[right.id]?.name ?? right.name, description: words?.[right.id]?.description ?? right.description ?? null }));
}

/** Each scope in the reader's words, with the highest risk among the operations it lets an app call. */
export async function scopeRows(scopes: readonly PluginScope[], language: string | null): Promise<Array<z.infer<typeof scopeRowSchema>>> {
  if (scopes.length === 0) return [];
  // The operation catalogue (risk per permission) and the words load only for a request that lists scopes.
  const [{ derivePluginRiskCeiling }, { scopeWords }] = await Promise.all([import("./authority"), import("@scalius/shared/plugins/scope-words")]);
  return scopes.map((name) => {
    const permissions = effectivePluginPermissions({ scopes: [name] });
    const risk = derivePluginRiskCeiling(permissions);
    return {
      name,
      ...scopeWords(name, language),
      risk: (risk === "security" ? "financial" : risk) as "read" | "write" | "destructive" | "financial",
      // Buyer contact data (a protected customer data scope) and mail to any address are always sensitive.
      sensitive: isSensitivePluginScope(name)
        || [...permissions].some((permission) => (PERMISSION_METADATA as Record<string, { isSensitive?: boolean }>)[permission]?.isSensitive === true),
    };
  });
}
