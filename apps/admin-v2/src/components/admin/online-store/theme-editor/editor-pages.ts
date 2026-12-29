/**
 * The theme editor's pages, Shopify's Online Store 2.0 shape: the homepage
 * and landing pages are sections; product, listing (collection, category),
 * CMS pages and blog posts are layouts whose ordinary sections sit before
 * and after one fixed part; search results are the listing alone. A page kind
 * has the theme's default layout and any number of named ones (layouts.ts):
 * the editor works on the document as the open layout's pages see it
 * (`pageView`), so nothing below it knows of layouts. Every page
 * shares the announcement bar, header and footer. The buyer's checkout,
 * receipt and account are each one fixed part, previewed on the editor's
 * sample pages (fixed sample orders: a buyer's own page never draws a draft).
 */
import {
  STOREFRONT_PRODUCT_MODULES,
  type StorefrontPageTemplate,
  type StorefrontPreviewScope,
  type StorefrontProductModule,
  type StorefrontSection,
  type StorefrontSectionListPlace,
  storefrontLayoutOf,
  storefrontThemeSections,
  storefrontLayoutPreviewPath,
  storefrontThemeFromLayoutView,
  storefrontThemeWithLayout,
  STOREFRONT_DEFAULT_LAYOUT,
  type StorefrontThemeDocument,
} from "@scalius/shared/storefront-theme";
import { THEME_EDITOR_MARKS, themeEditorModuleMark } from "@scalius/shared/theme-editor-bridge";
import { themePreviewSamplePath } from "@scalius/shared/theme-preview-path";

type Theme = StorefrontThemeDocument;

export type EditorPage =
  | { kind: "home" }
  | { kind: "landing"; slug: string }
  /** `layout`: a named one; without it, the theme's default. */
  | { kind: ResourcePageKind; layout?: string }
  | { kind: "search" }
  | { kind: "cart" }
  | { kind: "checkout" }
  | { kind: "receipt" }
  | { kind: "account" };

/** Pages previewed with one of the store's own resources (a product, a collection...): the ones that have layouts. */
export type ResourcePageKind = "product" | "collection" | "category" | "page" | "post";
export const RESOURCE_PAGE_KINDS: readonly ResourcePageKind[] = ["product", "collection", "category", "page", "post"];

/** The store's pages in the page switcher: where shoppers look, then where they buy, each in the order they meet them. */
export const STORE_PAGE_GROUPS = [
  { id: "store", kinds: ["home", "product", "collection", "category", "search", "page", "post"] },
  { id: "buying", kinds: ["cart", "checkout", "receipt", "account"] },
] as const;

/** The buyer's pages the editor previews with a sample order. */
const SAMPLE_PAGE_KINDS = ["checkout", "receipt", "account"] as const;
export type SamplePageKind = (typeof SAMPLE_PAGE_KINDS)[number];

export function isSamplePage(page: EditorPage): page is { kind: SamplePageKind } {
  return (SAMPLE_PAGE_KINDS as readonly string[]).includes(page.kind);
}

export function isResourcePage(page: EditorPage): page is { kind: ResourcePageKind; layout?: string } {
  return (RESOURCE_PAGE_KINDS as readonly string[]).includes(page.kind);
}

export function samePage(left: EditorPage, right: EditorPage): boolean {
  const which = (page: EditorPage) => (page.kind === "landing" ? page.slug : isResourcePage(page) ? page.layout : undefined);
  return left.kind === right.kind && which(left) === which(right);
}

/** The template a page edits, if it is a template page. Categories and brands share the collection template. */
export function pageTemplate(page: EditorPage): StorefrontPageTemplate | null {
  switch (page.kind) {
    case "product": return "product";
    case "collection":
    case "category": return "collection";
    case "page": return "page";
    case "post": return "post";
    default: return null;
  }
}

/** The kind of layout that draws a page, and the named one (null: the theme's default); null for a page without layouts. */
export function pageLayout(theme: Theme, page: EditorPage): { kind: StorefrontPageTemplate; id: string | null } | null {
  // Search results are a listing too: the theme itself says which layout they take.
  if (page.kind === "search") return { kind: "collection", id: theme.pages.searchLayout ?? null };
  const kind = pageTemplate(page);
  return kind ? { kind, id: (page as { layout?: string }).layout ?? null } : null;
}

/** The document as the page sees it: its layout in the default's place. */
export function pageView(theme: Theme, page: EditorPage): Theme {
  const layout = pageLayout(theme, page);
  return layout?.id ? storefrontThemeWithLayout(theme, layout.kind, layout.id) : theme;
}

/** The document after an edit made on `pageView`: the layout takes its parts, the theme the rest. */
export function editPageView(theme: Theme, page: EditorPage, update: (view: Theme) => Theme): Theme {
  const layout = pageLayout(theme, page);
  if (!layout?.id) return update(theme);
  const view = storefrontThemeWithLayout(theme, layout.kind, layout.id);
  const next = update(view);
  return next === view ? theme : storefrontThemeFromLayoutView(theme, layout.kind, layout.id, next);
}

/** The page a section list stands on. */
export function pageOfPlace(place: StorefrontSectionListPlace): EditorPage {
  switch (place.page) {
    case "home": return { kind: "home" };
    case "landing": return { kind: "landing", slug: place.slug };
    case "template": return { kind: place.template };
    case "layout": return { kind: place.template, layout: place.layout };
  }
}

/** Whether the document holds what the page shows (a landing page or a layout may be undone or removed). */
export function pageExists(theme: Theme, page: EditorPage): boolean {
  if (page.kind === "landing") return theme.pages.landing[page.slug] !== undefined;
  const layout = pageLayout(theme, page);
  return !layout?.id || theme.removedLayouts?.[layout.id] === undefined && storefrontLayoutOf(theme, layout.kind, layout.id) !== null;
}

/** Where a page's sections live, for the preview's render route (`view`: see `pageView`); null for search. */
export function pageScope(view: Theme, page: EditorPage): StorefrontPreviewScope | null {
  if (page.kind === "home") return { kind: "home" };
  if (page.kind === "landing") return view.pages.landing[page.slug] ? { kind: "landing", slug: page.slug } : null;
  const template = pageTemplate(page);
  const layout = isResourcePage(page) ? page.layout : undefined;
  return template ? { kind: "template", template, main: view.pages.templates[template].main, ...(layout ? { layout } : {}) } : null;
}

/** The page's sections, for the pages that have them. */
export function pageSections(theme: Theme, page: EditorPage): StorefrontSection[] | null {
  if (page.kind === "home") return theme.pages.home;
  if (page.kind === "landing") return theme.pages.landing[page.slug]?.sections ?? null;
  const template = pageTemplate(page);
  return template ? theme.pages.templates[template].sections : null;
}

/** How many of a template page's sections come before its fixed part (null without one). */
export function pageMain(theme: Theme, page: EditorPage): number | null {
  const template = pageTemplate(page);
  return template ? theme.pages.templates[template].main : null;
}

/** The document with the page's sections (and a template's fixed part's place) replaced. */
export function withPageSections(theme: Theme, page: EditorPage, sections: StorefrontSection[], main?: number): Theme {
  if (page.kind === "landing") {
    const landing = theme.pages.landing[page.slug];
    if (!landing) return theme;
    return { ...theme, pages: { ...theme.pages, landing: { ...theme.pages.landing, [page.slug]: { ...landing, sections } } } };
  }
  const template = pageTemplate(page);
  if (template) {
    const current = theme.pages.templates[template];
    const nextMain = Math.max(0, Math.min(sections.length, main ?? current.main));
    return { ...theme, pages: { ...theme.pages, templates: { ...theme.pages.templates, [template]: { sections, main: nextMain } } } };
  }
  if (page.kind === "home") return { ...theme, pages: { ...theme.pages, home: sections } };
  return theme;
}

/**
 * Parts that are not sections. The announcement bar, header and footer are
 * on every page but the cart; `page` is the page's own settings; each
 * template has one fixed part; the product's modules and the listing's
 * pieces are that fixed part's blocks. The parts the storefront marks in a
 * preview carry the bridge's mark ids, so a click in the preview selects them.
 */
export const EDITOR_PARTS = {
  header: THEME_EDITOR_MARKS.header,
  announcement: THEME_EDITOR_MARKS.announcement,
  footer: THEME_EDITOR_MARKS.footer,
  page: "page-settings",
  productMain: THEME_EDITOR_MARKS.productMain,
  productApps: THEME_EDITOR_MARKS.productApps,
  listing: THEME_EDITOR_MARKS.listing,
  listingFilters: THEME_EDITOR_MARKS.listingFilters,
  listingToolbar: "listing-toolbar",
  pageContent: THEME_EDITOR_MARKS.pageContent,
  cart: THEME_EDITOR_MARKS.cart,
  checkout: THEME_EDITOR_MARKS.checkout,
  receipt: THEME_EDITOR_MARKS.receipt,
  account: THEME_EDITOR_MARKS.account,
} as const;

export const PRODUCT_MODULES = Object.keys(STOREFRONT_PRODUCT_MODULES) as StorefrontProductModule[];

/** The product module a selection names (`module-reviews`), or null. */
export function selectedModule(selected: string | null): StorefrontProductModule | null {
  const module = selected?.startsWith("module-") ? selected.slice("module-".length) : null;
  return module && (PRODUCT_MODULES as string[]).includes(module) ? module as StorefrontProductModule : null;
}

export { themeEditorModuleMark as moduleId };

/** A page's fixed part (the template's), or null for the homepage and landing pages. */
export function pageFixedPart(page: EditorPage): string | null {
  switch (page.kind) {
    case "product": return EDITOR_PARTS.productMain;
    case "collection":
    case "category":
    case "search": return EDITOR_PARTS.listing;
    case "cart": return EDITOR_PARTS.cart;
    case "page":
    case "post": return EDITOR_PARTS.pageContent;
    case "checkout": return EDITOR_PARTS.checkout;
    case "receipt": return EDITOR_PARTS.receipt;
    case "account": return EDITOR_PARTS.account;
    default: return null;
  }
}

/** Whether the page shows the shared announcement bar, header and footer (the cart and checkout hide them). */
export function pageShowsSharedParts(page: EditorPage): boolean {
  return page.kind !== "cart" && page.kind !== "checkout";
}

/**
 * Where the preview opens a page: home `/`, a landing page `/pages/<slug>`,
 * search `/search`, the cart `/cart`, the checkout, receipt and account on
 * their sample pages, and a product, listing, CMS page or post at the chosen
 * resource's own address (null until there is one) with the layout to draw it
 * in: the one being edited, whichever that resource uses.
 */
export function previewPath(page: EditorPage, resourceUrl: string | null): string | null {
  switch (page.kind) {
    case "home":
      return "/";
    case "landing":
      return `/pages/${page.slug}`;
    case "search":
      return "/search";
    case "cart":
      return "/cart";
    case "checkout":
    case "receipt":
    case "account":
      return themePreviewSamplePath(page.kind);
    default:
      return resourceUrl === null ? null : storefrontLayoutPreviewPath(resourceUrl, page.layout ?? STOREFRONT_DEFAULT_LAYOUT);
  }
}

/** The section types that draw product cards. */
const CARD_SECTIONS: ReadonlySet<string> = new Set(["product_rail", "product_grid", "product_tabs", "collections", "deal_block", "endless_grid"]);

/** The first part of the previewed page with product cards on it (`marks`, in page order), or null: what a change to the cards brings into view. */
export function productCardsMark(theme: StorefrontThemeDocument, marks: readonly string[]): string | null {
  const cards = new Set(storefrontThemeSections(theme).filter((section) => CARD_SECTIONS.has(section.type)).map((section) => section.id));
  return marks.find((mark) => cards.has(mark) || mark === THEME_EDITOR_MARKS.listing || mark === themeEditorModuleMark("related")) ?? null;
}
