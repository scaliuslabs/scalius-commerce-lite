// What a section is called: by its own heading, its type, or its app's name.
// Apart from the layer tree and the editor's state, so the Theme page names
// sections without either.
import { isStorefrontAppSection, storefrontProductFillOf, type StorefrontSection } from "@scalius/shared/storefront-theme";
import { useMessages } from "~/i18n";
import { onlineStoreCommonMessages } from "~/i18n/online-store-common";
import type { ThemeApp, ThemeAppSection } from "~/lib/api-query-options/online-store";

/** An app's homepage section as the workspace offers it, with its app. */
export interface AppSectionEntry {
  app: ThemeApp;
  section: ThemeAppSection;
}

/** The active apps' sections by key (`<plugin id>/<type>`). */
export function appSectionsByKey(apps: readonly ThemeApp[]): ReadonlyMap<string, AppSectionEntry> {
  return new Map(apps.flatMap((app) => app.sections.map((section) => [section.key, { app, section }] as const)));
}

/** The merchant's own heading in a part's settings: its title or heading, else its first item's (a slide's). */
export function ownHeading(settings: unknown): string | null {
  if (typeof settings !== "object" || settings === null) return null;
  const { title, heading } = settings as { title?: unknown; heading?: unknown };
  const own = [title, heading].find((value): value is string => typeof value === "string" && value.trim() !== "");
  if (own) return own.trim();
  for (const list of Object.values(settings)) if (Array.isArray(list)) for (const item of list) {
    const first = ownHeading(item);
    if (first) return first;
  }
  return null;
}

export function useSectionName(apps: ReadonlyMap<string, AppSectionEntry>) {
  const store = useMessages(onlineStoreCommonMessages);
  // The merchant's own heading names a section; its type otherwise.
  return (section: StorefrontSection): string => {
    const known = isStorefrontAppSection(section) ? apps.get(section.settings.app)?.section.name : undefined;
    if (known) return known;
    // A part its app no longer has: by its own heading, else its type read as words ("product tabs").
    if (isStorefrontAppSection(section)) return ownHeading(section.settings.values) ?? section.settings.app.split("/").at(-1)!.replaceAll("_", " ");
    const { title, heading } = section.settings as { title?: unknown; heading?: unknown };
    const fill = storefrontProductFillOf(section);
    // Goods are named by what fills them ("Best sellers"), not by how they stand.
    return ownHeading({ title, heading }) ?? (fill ? store(`productFill_${fill}`) : null) ?? store(`section_${section.type}` as keyof (typeof onlineStoreCommonMessages)["en"]);
  };
}
