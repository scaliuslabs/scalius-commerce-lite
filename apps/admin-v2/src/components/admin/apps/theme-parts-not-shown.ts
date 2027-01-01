// What of a theme buyers miss, in names: sections and product blocks no app
// draws, and the apps that are off with what is seen in their place. A design
// an app no longer has is none of it: the store draws that part.
import {
  storefrontThemeAppReferences,
  storefrontThemePartsNotShown,
  storefrontThemeSectionLists,
  type StorefrontSection,
  type StorefrontThemeAppReference,
  type StorefrontThemeDocument,
} from "@scalius/shared/storefront-theme";
import type { ThemeWorkspaceDocument } from "~/lib/api-query-options/online-store";

export interface ThemePartsNotShown {
  /** Apps that are off (or wait for approval) and have a part in the theme; `draws`: a design of theirs, or the theme itself. */
  off: Array<{ id: string; name: string; draws: boolean; sections: string[] }>;
  /** Sections and product blocks whose app is not installed or dropped them: they come back with nothing he does here. */
  gone: Array<{ name: string; path: string }>;
}

/** What a theme names that buyers do not see, in the order it stands there. */
export function themePartsNotShown(theme: StorefrontThemeDocument, { apps, stoppedApps }: Pick<ThemeWorkspaceDocument, "apps" | "stoppedApps">, sectionName: (section: StorefrontSection) => string): ThemePartsNotShown {
  const lists = storefrontThemeSectionLists(theme);
  /** A section by its name, a product block by its type read as words. */
  const nameOf = ({ path, type, place }: StorefrontThemeAppReference) => {
    const list = lists.find((each) => path.startsWith(`${each.path}.`));
    return list ? sectionName(list.sections[place.index!]!) : type.replaceAll("_", " ");
  };
  const missed = storefrontThemePartsNotShown(theme, apps.map((app) => ({ ...app, pluginId: app.id, sections: app.sections.map((section) => section.type) })));
  const drawing = new Set(storefrontThemeAppReferences(theme).filter((reference) => reference.target).map((reference) => reference.pluginId));
  const template = theme.apps?.template?.split("/")[0];
  return {
    off: stoppedApps.flatMap(({ id, name }) => {
      const sections = missed.filter((reference) => reference.pluginId === id).map(nameOf);
      const draws = template === id || drawing.has(id);
      return draws || sections.length > 0 ? [{ id, name, draws, sections }] : [];
    }),
    gone: missed.filter((reference) => !stoppedApps.some((app) => app.id === reference.pluginId)).map((reference) => ({ name: nameOf(reference), path: reference.path })),
  };
}
