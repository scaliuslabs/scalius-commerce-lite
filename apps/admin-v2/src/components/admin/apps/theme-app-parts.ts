// The parts of a theme an app draws, in the same plain words everywhere: an
// app's page lists the published ones before it is turned off, and the Theme
// page and the publish window list those the store does not show.
import { isStorefrontAppSection, storefrontThemeAppPart, storefrontThemePartsNotShown, type StorefrontSection, type StorefrontThemeAppPart, type StorefrontThemeDocument } from "@scalius/shared/storefront-theme";
import { ownHeading } from "~/components/admin/online-store/theme-editor/section-names";
import type { themeAppPartsMessages } from "~/i18n/theme-app-parts";
import type { ThemeWorkspaceDocument } from "~/lib/api-query-options/online-store";

/** One part, as the API describes it (its names are open words there). */
export type ThemeAppPart = Omit<StorefrontThemeAppPart, "target"> & { target?: string };

/** The parts of one app a theme names and the store does not show. */
export interface ThemePartsNotShown {
  pluginId: string;
  /** The app's name; null when it is not installed. */
  name: string | null;
  /** Off (or waiting for approval) and not installed can come back; gone is a part the running app no longer has. */
  reason: "off" | "missing" | "gone";
  parts: StorefrontThemeAppPart[];
}

/** The merchant's own heading in the section a reference sits in (`pages.home.5.settings.app`). */
function headingAt(theme: StorefrontThemeDocument, path: string): string | null {
  const keys = path.split(".");
  if (keys[0] !== "pages") return null;
  const section = keys.slice(0, keys.findIndex((key) => key === "settings" || key === "skin")).reduce<unknown>((node, key) => (node as Record<string, unknown> | undefined)?.[key], theme) as StorefrontSection | undefined;
  return section ? ownHeading(isStorefrontAppSection(section) ? section.settings.values : section.settings) : null;
}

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
    const heading = headingAt(theme, reference.path);
    group.parts.push({ ...storefrontThemeAppPart(reference), ...(heading ? { name: heading } : {}) });
    groups.set(pluginId, group);
  }
  return [...groups.values()];
}

/** The running app that no longer has the part of `key` (`<plugin id>/<part>`); null while its app is off or not installed. */
export function goneFromApp(apps: readonly ThemeWorkspaceDocument["apps"][number][], key: string): string | null {
  return apps.find((app) => app.id === key.split("/")[0])?.name ?? null;
}

type PartKey = keyof (typeof themeAppPartsMessages)["en"];
type Translate = (key: PartKey, vars?: Record<string, string | number>) => string;

const UNITS: Record<string, PartKey> = {
  header: "unit_header",
  footer: "unit_footer",
  product_card: "unit_product_card",
  product_main: "unit_product_main",
  listing_main: "unit_listing_main",
};

function pageText(place: ThemeAppPart["place"], t: Translate): string {
  if (place.page === "landing") return t("page_landing", { slug: place.slug ?? "" });
  if (place.page === "template") return t(`template_${place.template ?? "page"}` as PartKey);
  return t("page_home");
}

/** A part in plain words: "Header (skin)", "Home page: section 3 'Studio hero'", "Product page app component". */
export function themeAppPartText(part: ThemeAppPart, t: Translate): string {
  const named = part.name ? { name: part.name } : null;
  if (part.kind === "skin") {
    const unit = t(UNITS[part.target ?? ""] ?? "unit_section");
    return named ? t("partSkinNamed", { unit, ...named }) : t("partSkin", { unit });
  }
  if (part.kind === "product_block") return named ? t("partProductBlockNamed", named) : t("partProductBlock");
  const vars = { page: pageText(part.place, t), position: (part.place.index ?? 0) + 1 };
  if (part.kind === "section_skin") return named ? t("partSectionSkinNamed", { ...vars, ...named }) : t("partSectionSkin", vars);
  return named ? t("partSectionNamed", { ...vars, ...named }) : t("partSection", vars);
}
