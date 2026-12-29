// What changed between two theme documents, as short structured entries the
// dashboard translates ("Hero added to Home", "Colours changed"). Publishing
// stores the list with each version; the editor also compares a version with
// the current draft. Entries carry ids and area names only, never content.
import { z } from "zod";
import type { StorefrontThemeDocument } from "./document";
import { STOREFRONT_PAGE_TEMPLATES } from "./pages";

/** Theme-wide settings, grouped the way the editor shows them. */
export const THEME_CHANGE_AREAS = [
  "template", "colors", "typography", "style", "brand", "header", "announcement", "navigation", "footer",
  "productCard", "listing", "productPage", "homeMode", "translations", "buyerPages", "contentPage", "blogPost",
] as const;
export type ThemeChangeArea = (typeof THEME_CHANGE_AREAS)[number];

/** `home`, `landing/<slug>`, `template/<product|collection|page|post>` or `layout/<id>` (section-lists.ts). */
const pageKey = z.string().max(108);
const sectionRef = { page: pageKey, sectionId: z.string().max(40), sectionType: z.string().max(32) };

export const themeDocumentChangeSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("section-added"), ...sectionRef }).strict(),
  z.object({ kind: z.literal("section-removed"), ...sectionRef }).strict(),
  z.object({ kind: z.literal("section-changed"), ...sectionRef }).strict(),
  z.object({ kind: z.literal("sections-reordered"), page: pageKey }).strict(),
  z.object({ kind: z.literal("page-added"), page: pageKey }).strict(),
  z.object({ kind: z.literal("page-removed"), page: pageKey }).strict(),
  z.object({ kind: z.literal("page-changed"), page: pageKey }).strict(),
  z.object({ kind: z.literal("settings-changed"), area: z.enum(THEME_CHANGE_AREAS) }).strict(),
]);
export type ThemeDocumentChange = z.infer<typeof themeDocumentChangeSchema>;

/** Most changes a version keeps; the rest are counted. */
export const THEME_VERSION_CHANGES_MAX = 20;

const TOKEN_AREA: Record<string, ThemeChangeArea> = {
  // The colour scheme, its dark colours and the buyers' switch are set with the colours.
  colors: "colors", colorScheme: "colors", darkColors: "colors", colorSchemeToggle: "colors",
  typography: "typography",
};
const BLOCK_AREA: Record<string, ThemeChangeArea> = {
  topBar: "announcement", header: "header", navigation: "navigation", desktopNav: "navigation", mobileNav: "navigation",
  card: "productCard", listing: "listing", product: "productPage", footer: "footer",
  page: "contentPage", post: "blogPost",
  checkout: "buyerPages", receipt: "buyerPages", account: "buyerPages",
};

const SKIN_AREA: Record<string, ThemeChangeArea> = { header: "header", footer: "footer", "product_card": "productCard", "product_main": "productPage", "listing_main": "listing" };

/**
 * Equal as stored JSON: a key whose value is undefined is the same as no key
 * (an editor's working document has them; the saved one never does), so the
 * publish summary lists only what really changes.
 */
function equal(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true;
  if (Array.isArray(left) && Array.isArray(right)) {
    return left.length === right.length && left.every((value, index) => equal(value, right[index]));
  }
  if (left && right && typeof left === "object" && typeof right === "object" && !Array.isArray(left) && !Array.isArray(right)) {
    const a = left as Record<string, unknown>;
    const b = right as Record<string, unknown>;
    const keys = (record: Record<string, unknown>) => Object.keys(record).filter((key) => record[key] !== undefined);
    const own = keys(a);
    return own.length === keys(b).length && own.every((key) => equal(a[key], b[key]));
  }
  return false;
}

type SectionLike = { id: string; type: string };
type PageAround = { sections: readonly SectionLike[]; main: number };

function compareSections(page: string, before: readonly SectionLike[], after: readonly SectionLike[]): ThemeDocumentChange[] {
  const previous = new Map(before.map((section) => [section.id, section]));
  const current = new Map(after.map((section) => [section.id, section]));
  const changes: ThemeDocumentChange[] = [];
  const ref = (section: SectionLike) => ({ page, sectionId: section.id, sectionType: section.type });
  for (const section of before) if (!current.has(section.id)) changes.push({ kind: "section-removed", ...ref(section) });
  for (const section of after) {
    const old = previous.get(section.id);
    if (!old) changes.push({ kind: "section-added", ...ref(section) });
    else if (!equal(old, section)) changes.push({ kind: "section-changed", ...ref(section) });
  }
  const kept = (list: readonly SectionLike[], other: Map<string, SectionLike>) => list.filter((section) => other.has(section.id)).map((section) => section.id);
  if (!equal(kept(before, current), kept(after, previous))) changes.push({ kind: "sections-reordered", page });
  return changes;
}

/** One theme-wide value: where it sits in the document, and the area the editor shows it under. */
export interface ThemeSetting {
  area: ThemeChangeArea;
  path: readonly string[];
  value: unknown;
}

/** Every value of a document outside its page sections, each under one area. */
export function themeSettings(theme: StorefrontThemeDocument): ThemeSetting[] {
  // The compiled stylesheet follows its source: only what the merchant or the theme wrote counts.
  const { compiled: _compiled, ...privatePages } = theme.privatePages;
  const each = (record: object, at: readonly string[], areaOf: (key: string) => ThemeChangeArea): ThemeSetting[] =>
    Object.entries(record).map(([key, value]) => ({ area: areaOf(key), path: [...at, key], value }));
  return [
    { area: "template", path: ["template"], value: theme.template },
    { area: "template", path: ["start"], value: theme.start },
    { area: "template", path: ["apps", "template"], value: theme.apps?.template },
    ...each(theme.tokens, ["tokens"], (key) => TOKEN_AREA[key] ?? "style"),
    { area: "brand", path: ["brand"], value: theme.brand },
    ...each(theme.blocks, ["blocks"], (key) => BLOCK_AREA[key] ?? "style"),
    ...each(theme.apps?.skins ?? {}, ["apps", "skins"], (key) => SKIN_AREA[key] ?? "template"),
    { area: "homeMode", path: ["pages", "homeMode"], value: theme.pages.homeMode },
    { area: "listing", path: ["pages", "searchLayout"], value: theme.pages.searchLayout },
    { area: "translations", path: ["translations"], value: theme.translations ?? [] },
    ...each(privatePages, ["privatePages"], () => "buyerPages"),
  ];
}

/** The changes from `before` to `after`, in a stable order: pages first, then theme settings. */
export function compareThemeDocuments(before: StorefrontThemeDocument, after: StorefrontThemeDocument): ThemeDocumentChange[] {
  const changes = compareSections("home", before.pages.home, after.pages.home);
  const slugs = new Set([...Object.keys(before.pages.landing), ...Object.keys(after.pages.landing)]);
  for (const slug of slugs) {
    const page = `landing/${slug}`;
    const old = before.pages.landing[slug];
    const next = after.pages.landing[slug];
    if (!old) changes.push({ kind: "page-added", page });
    else if (!next) changes.push({ kind: "page-removed", page });
    else {
      if (!equal({ ...old, sections: null }, { ...next, sections: null })) changes.push({ kind: "page-changed", page });
      changes.push(...compareSections(page, old.sections, next.sections));
    }
  }
  const around = (page: string, old: PageAround, next: PageAround) => {
    const sections = compareSections(page, old.sections, next.sections);
    // The fixed part moving among the sections is a reorder too.
    if (old.main !== next.main && !sections.some((change) => change.kind === "sections-reordered")) {
      sections.push({ kind: "sections-reordered", page });
    }
    changes.push(...sections);
  };
  for (const kind of STOREFRONT_PAGE_TEMPLATES) around(`template/${kind}`, before.pages.templates[kind], after.pages.templates[kind]);
  const [oldLayouts, newLayouts] = [before.layouts ?? {}, after.layouts ?? {}];
  for (const id of new Set([...Object.keys(oldLayouts), ...Object.keys(newLayouts)])) {
    const page = `layout/${id}`;
    const old = oldLayouts[id];
    const next = newLayouts[id];
    if (!old) changes.push({ kind: "page-added", page });
    else if (!next) changes.push({ kind: "page-removed", page });
    else {
      const own = { sections: null, main: null, from: null };
      if (!equal({ ...old, ...own }, { ...next, ...own })) changes.push({ kind: "page-changed", page });
      around(page, old, next);
    }
  }
  const byPath = (theme: StorefrontThemeDocument) => new Map(themeSettings(theme).map((setting) => [setting.path.join("/"), setting]));
  const [old, next] = [byPath(before), byPath(after)];
  // Each value is judged alone: a colour change never names fonts.
  const changed = new Set([...new Map([...old, ...next])].filter(([path]) => !equal(old.get(path)?.value, next.get(path)?.value)).map(([, setting]) => setting.area));
  for (const area of THEME_CHANGE_AREAS) if (changed.has(area)) changes.push({ kind: "settings-changed", area });
  return changes;
}
