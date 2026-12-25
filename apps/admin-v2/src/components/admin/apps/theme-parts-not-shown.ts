// Which parts a theme names and the store does not show. Apart from the words
// for them (./theme-app-parts): this brings the theme's schema.
import { storefrontThemeAppPart, storefrontThemePartsNotShown, type StorefrontThemeDocument } from "@scalius/shared/storefront-theme";
import type { ThemeWorkspaceDocument } from "~/lib/api-query-options/online-store";
import type { ThemePartsNotShown } from "./theme-app-parts";

/** What a theme names that the store does not show, by app, in the order the theme first names each. */
export function themePartsNotShown(theme: StorefrontThemeDocument, { apps, stoppedApps }: Pick<ThemeWorkspaceDocument, "apps" | "stoppedApps">): ThemePartsNotShown[] {
  const stopped = new Map(stoppedApps.map((app) => [app.id, app.name]));
  const active = new Map(apps.map((app) => [app.id, app.name]));
  const offers = apps.map((app) => ({ ...app, pluginId: app.id, sections: app.sections.map((section) => section.type) }));
  const groups = new Map<string, ThemePartsNotShown>();
  for (const reference of storefrontThemePartsNotShown(theme, offers)) {
    const { pluginId } = reference;
    const group = groups.get(pluginId) ?? {
      pluginId,
      name: stopped.get(pluginId) ?? active.get(pluginId) ?? null,
      reason: stopped.has(pluginId) ? "off" : active.has(pluginId) ? "gone" : "missing",
      parts: [],
    };
    group.parts.push(storefrontThemeAppPart(reference));
    groups.set(pluginId, group);
  }
  return [...groups.values()];
}
