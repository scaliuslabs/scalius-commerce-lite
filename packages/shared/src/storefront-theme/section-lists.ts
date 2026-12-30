// The one walk over every section list of a theme document: the homepage,
// the landing pages, the default layouts (`pages.templates`) and the named
// ones (`layouts`). A new place for sections is added here, and media,
// samples, stylesheets, app parts and binding checks then see it.
import type { StorefrontSkinRef } from "./apps";
import type { StorefrontThemeDocument } from "./document";
import type { StorefrontPageTemplate } from "./pages";
import type { StorefrontSection } from "./sections";

/** Where a section list stands: the homepage, a landing page, a kind's default layout, or a named layout. */
export type StorefrontSectionListPlace =
  | { page: "home" }
  | { page: "landing"; slug: string }
  | { page: "template"; template: StorefrontPageTemplate }
  | { page: "layout"; template: StorefrontPageTemplate; layout: string };

export interface StorefrontSectionListAt {
  place: StorefrontSectionListPlace;
  /** Its path in the document (`pages.landing.eid.sections`). */
  path: string;
  /** Its key among the changes a version lists (`home`, `landing/<slug>`, `template/<kind>`, `layout/<id>`). */
  key: string;
  sections: StorefrontSection[];
}

type Pages = Pick<StorefrontThemeDocument, "pages" | "layouts">;

/** Every section list of the document, in document order. */
export function storefrontThemeSectionLists(theme: Pages): StorefrontSectionListAt[] {
  const { home, landing, templates } = theme.pages;
  return [
    { place: { page: "home" }, path: "pages.home", key: "home", sections: home },
    ...Object.entries(landing).map(([slug, page]): StorefrontSectionListAt =>
      ({ place: { page: "landing", slug }, path: `pages.landing.${slug}.sections`, key: `landing/${slug}`, sections: page.sections })),
    ...(Object.entries(templates) as Array<[StorefrontPageTemplate, { sections: StorefrontSection[] }]>).map(([template, value]): StorefrontSectionListAt =>
      ({ place: { page: "template", template }, path: `pages.templates.${template}.sections`, key: `template/${template}`, sections: value.sections })),
    ...Object.entries(theme.layouts ?? {}).map(([layout, value]): StorefrontSectionListAt =>
      ({ place: { page: "layout", template: value.kind, layout }, path: `layouts.${layout}.sections`, key: `layout/${layout}`, sections: value.sections })),
  ];
}

/** Every section of the document, in document order. */
export function storefrontThemeSections(theme: Pages): StorefrontSection[] {
  return storefrontThemeSectionLists(theme).flatMap((list) => list.sections);
}

/** Every design of an app a page of the document is drawn in: the units' (`apps.skins`), then the named layouts' own. */
export function storefrontThemeSkinValues(theme: Pick<StorefrontThemeDocument, "apps" | "layouts">): StorefrontSkinRef[] {
  return [...Object.values(theme.apps?.skins ?? {}), ...Object.values(theme.layouts ?? {}).map((layout) => "skin" in layout ? layout.skin : undefined)]
    .filter((skin): skin is StorefrontSkinRef => Boolean(skin));
}

/** The document with each section list through `map` (which keeps a list's length); the same document when no list changed. */
export function mapStorefrontThemeSections<Theme extends Pages>(theme: Theme, map: (sections: StorefrontSection[]) => StorefrontSection[]): Theme {
  const each = <Page extends { sections: StorefrontSection[] }>(pages: Record<string, Page>): Record<string, Page> => {
    let next: Record<string, Page> | null = null;
    for (const [key, page] of Object.entries(pages)) {
      const sections = map(page.sections);
      if (sections !== page.sections) (next ??= { ...pages })[key] = { ...page, sections };
    }
    return next ?? pages;
  };
  const { pages, layouts } = theme;
  const home = map(pages.home);
  const landing = each(pages.landing);
  const templates = each(pages.templates) as typeof pages.templates;
  const named = layouts ? each(layouts) as typeof layouts : layouts;
  const samePages = home === pages.home && landing === pages.landing && templates === pages.templates;
  if (samePages && named === layouts) return theme;
  return { ...theme, ...(samePages ? {} : { pages: { ...pages, home, landing, templates } }), ...(named === layouts ? {} : { layouts: named }) };
}
