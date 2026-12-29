// The parts of a theme an app draws, in the same plain words everywhere: an
// app's page lists the published ones before it is turned off, and the Theme
// page and the publish window list those the store does not show
// (./theme-parts-not-shown finds them: it reads the theme's schema, which an
// app's page and the store setup have no use for).
import type { StorefrontThemeAppPart } from "@scalius/shared/storefront-theme";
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
  if (place.page === "layout") return t("page_layout", { layout: place.layout ?? "" });
  if (place.page === "template") return t(`template_${place.template ?? "page"}` as PartKey);
  return t("page_home");
}

/** A part in plain words: "Header (its design)", "Home page: section 3 'Studio hero'", "Product page: app component". */
export function themeAppPartText(part: ThemeAppPart, t: Translate): string {
  const named = part.name ? { name: part.name } : null;
  if (part.kind === "skin") {
    const unit = part.place.page === "layout" ? pageText(part.place, t) : t(UNITS[part.target ?? ""] ?? "unit_section");
    return named ? t("partSkinNamed", { unit, ...named }) : t("partSkin", { unit });
  }
  const vars = { page: pageText(part.place, t), position: (part.place.index ?? 0) + 1 };
  if (part.kind === "product_block") return named ? t("partProductBlockNamed", { ...vars, ...named }) : t("partProductBlock", vars);
  if (part.kind === "section_skin") return named ? t("partSectionSkinNamed", { ...vars, ...named }) : t("partSectionSkin", vars);
  return named ? t("partSectionNamed", { ...vars, ...named }) : t("partSection", vars);
}
