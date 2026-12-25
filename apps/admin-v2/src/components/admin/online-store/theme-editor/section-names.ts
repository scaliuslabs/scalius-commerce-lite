// What a section is called: by its own heading, its type, or its app's name.
// Apart from the layer tree and the editor's state, so the Theme page names
// sections without either.
import { isStorefrontAppSection, type StorefrontSection } from "@scalius/shared/storefront-theme";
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

export function useSectionName(apps: ReadonlyMap<string, AppSectionEntry>) {
  const store = useMessages(onlineStoreCommonMessages);
  // The merchant's own heading names a section; its type otherwise.
  return (section: StorefrontSection): string => {
    const known = isStorefrontAppSection(section) ? apps.get(section.settings.app)?.section.name : undefined;
    if (known) return known;
    const settings = (isStorefrontAppSection(section) ? section.settings.values : section.settings) as { title?: unknown; heading?: unknown };
    const own = [settings.title, settings.heading].find((value): value is string => typeof value === "string" && value.trim() !== "");
    // A part its app no longer has: by its own heading, else its type read as words ("product tabs").
    if (isStorefrontAppSection(section)) return own?.trim() || section.settings.app.split("/").at(-1)!.replaceAll("_", " ");
    return own?.trim() || store(`section_${section.type}` as keyof (typeof onlineStoreCommonMessages)["en"]);
  };
}
