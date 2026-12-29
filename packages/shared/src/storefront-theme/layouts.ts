// Layouts: what one kind of page looks like, its fixed part and the sections
// before and after it. Each kind (`STOREFRONT_PAGE_TEMPLATES`) has one default
// layout, which stands in the document itself (`blocks.product` with
// `pages.templates.product` and `apps.skins.product_main`, and so on), and any
// number of named ones a single product, listing, page or post can use:
//
// - ready-made: data in layouts-ready.ts, under the same id in every theme,
//   each stating only what it changes of the theme's own default;
// - the merchant's own, whole, in `layouts`. One under a ready-made one's id is
//   that layout as the merchant changed it; without it the original draws again;
// - those an app's theme brought, in `layouts` too and marked `from`, until the
//   merchant changes one: from then on it is the merchant's.
//
// `resolveStorefrontLayout` is the one answer to which layout a thing uses, for
// the shop, the API, the previews and the dashboard. A page then draws the
// document as that layout's pages see it (`storefrontThemeWithLayout`: the
// layout put in the default's place), so nothing below it knows of layouts.

import { z } from "zod";
import { appWordsSchema } from "../plugins/reader-text-schema";
import { wordsIn, type AppWords } from "../plugins/reader-text";
import { parsePluginSurfaceKey } from "../plugins/storefront";
import { trimCharacter } from "../text-scan";
import { STOREFRONT_LAYOUT_PREVIEW_QUERY, storefrontLayoutPreviewPath } from "../storefront-cache-path";
import type { StorefrontSkinRef, storefrontSkinRefSchema } from "./apps";
import type { StorefrontThemeBlocks, storefrontThemeBlocksSchema } from "./blocks";
import type { StorefrontThemeDocument } from "./document";
import { chooseStorefrontLayout, type StorefrontLayoutDecision } from "./layout-choice";
import { STOREFRONT_DEFAULT_LAYOUT, STOREFRONT_LAYOUTS_MAX, storefrontLayoutChoiceSchema, storefrontLayoutIdSchema } from "./layout-ids";
import { STOREFRONT_READY_LAYOUTS } from "./layouts-ready";
import { STOREFRONT_PAGE_TEMPLATES, type StorefrontPageTemplate } from "./pages";
import { STOREFRONT_MAX_SECTIONS, type StorefrontSection, type storefrontSectionListSchema } from "./sections";

/** The kinds of page that have layouts; `collection` is every listing (category, collection, brand, search). */
export const STOREFRONT_LAYOUT_KINDS = STOREFRONT_PAGE_TEMPLATES;
export type StorefrontLayoutKind = StorefrontPageTemplate;

/** The most layouts a merchant makes, and the most a document reads (a theme's own included; it only rises). */
export const STOREFRONT_OWN_LAYOUTS_MAX = 30;
/** The most layouts of one kind an app's theme brings. */
export const STOREFRONT_THEME_LAYOUTS_PER_KIND = 4;
/** The most removed layouts remembered for the things that still name them; the oldest is forgotten first. */
export const STOREFRONT_REMOVED_LAYOUTS_MAX = 60;
export const STOREFRONT_LAYOUT_NAME_MAX = 40;
export const STOREFRONT_LAYOUT_PURPOSE_MAX = 120;

type Shape = typeof storefrontThemeBlocksSchema.shape;

/** The schemas of `layouts` and `removedLayouts`; the API passes its named parts, so its contract states each once. */
export function storefrontLayoutsSchemasOf(parts: {
  product: Shape["product"];
  listing: Shape["listing"];
  page: z.ZodType<StorefrontThemeBlocks["page"]>;
  post: z.ZodType<StorefrontThemeBlocks["post"]>;
  skin: typeof storefrontSkinRefSchema;
  sections: typeof storefrontSectionListSchema;
}) {
  const shared = {
    /** What the merchant calls it; an app's theme may name it by language. Never shown to buyers. */
    name: appWordsSchema(STOREFRONT_LAYOUT_NAME_MAX),
    /** Whom it is for, in a few words. */
    for: appWordsSchema(STOREFRONT_LAYOUT_PURPOSE_MAX).optional(),
    /** The app theme that brought it (`<app id>/<template id>`), while the merchant has not changed it. */
    from: z.string().max(120).optional(),
    sections: parts.sections,
    /** How many of the sections come before the fixed part. */
    main: z.number().int().min(0).max(STOREFRONT_MAX_SECTIONS),
  };
  /** The app design of the fixed part: absent, the theme's own; `null`, none (the store draws it). */
  const skin = z.union([parts.skin, z.null()]).optional();
  const layout = z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("product"), ...shared, product: parts.product, skin }).strict(),
    z.object({ kind: z.literal("collection"), ...shared, listing: parts.listing, skin }).strict(),
    z.object({ kind: z.literal("page"), ...shared, page: parts.page }).strict(),
    z.object({ kind: z.literal("post"), ...shared, post: parts.post }).strict(),
  ]).refine((value) => value.main <= value.sections.length, { path: ["main"], message: "The fixed part sits between the layout's sections." });
  const layouts = z.record(storefrontLayoutIdSchema, layout)
    .refine((all) => Object.keys(all).length <= STOREFRONT_LAYOUTS_MAX, `Keep at most ${STOREFRONT_LAYOUTS_MAX} layouts.`);
  const removed = z.record(storefrontLayoutIdSchema, z.object({
    kind: z.enum(STOREFRONT_LAYOUT_KINDS),
    name: appWordsSchema(STOREFRONT_LAYOUT_NAME_MAX),
    /** What its things use instead: a layout, `default`, or `null`, as if they had named none. */
    use: storefrontLayoutChoiceSchema.nullable(),
  }).strict()).refine((all) => Object.keys(all).length <= STOREFRONT_REMOVED_LAYOUTS_MAX, `Keep at most ${STOREFRONT_REMOVED_LAYOUTS_MAX} removed layouts.`);
  return { layouts, removed };
}

interface LayoutBase {
  name: AppWords;
  for?: AppWords | undefined;
  from?: string | undefined;
  sections: StorefrontSection[];
  main: number;
}
/** A whole layout, as `layouts` holds it. */
export type StorefrontLayout = LayoutBase & (
  | { kind: "product"; product: StorefrontThemeBlocks["product"]; skin?: StorefrontSkinRef | null | undefined }
  | { kind: "collection"; listing: StorefrontThemeBlocks["listing"]; skin?: StorefrontSkinRef | null | undefined }
  | { kind: "page"; page: StorefrontThemeBlocks["page"] }
  | { kind: "post"; post: StorefrontThemeBlocks["post"] }
);

/** Kinds of thing a ready-made layout suits by itself, until somebody chooses another. */
export const STOREFRONT_LAYOUT_SUITS = ["gift_card", "digital", "parent_category"] as const;
export type StorefrontLayoutSuit = (typeof STOREFRONT_LAYOUT_SUITS)[number];

/**
 * A layout as a theme states it (core's ready-made ones and an app
 * template's `layouts`): only what differs from the theme's own default, each
 * part of the fixed part whole.
 */
export type StorefrontLayoutDeclaration = {
  readonly name: AppWords;
  readonly for?: AppWords;
  readonly sections?: readonly StorefrontSection[];
  readonly main?: number;
} & (
  | { readonly kind: "product"; readonly product?: Partial<StorefrontThemeBlocks["product"]>; readonly skin?: StorefrontSkinRef | null }
  | { readonly kind: "collection"; readonly listing?: Partial<StorefrontThemeBlocks["listing"]>; readonly skin?: StorefrontSkinRef | null }
  | { readonly kind: "page"; readonly page?: Partial<StorefrontThemeBlocks["page"]> }
  | { readonly kind: "post"; readonly post?: Partial<StorefrontThemeBlocks["post"]> }
);
export type StorefrontReadyLayout = StorefrontLayoutDeclaration & {
  readonly id: string;
  readonly name: { readonly en: string; readonly bn: string };
  readonly for: { readonly en: string; readonly bn: string };
  readonly suits?: readonly StorefrontLayoutSuit[];
};

type Theme = StorefrontThemeDocument;

/** The app skin unit that draws a kind's fixed part, for the kinds that have one. */
export const STOREFRONT_LAYOUT_SKIN_UNIT = { product: "product_main", collection: "listing_main", page: null, post: null } as const satisfies Record<StorefrontLayoutKind, string | null>;

/** The block a kind's fixed part is. */
export const STOREFRONT_LAYOUT_BLOCK = { product: "product", collection: "listing", page: "page", post: "post" } as const satisfies Record<StorefrontLayoutKind, keyof StorefrontThemeBlocks>;

const blockOf = (layout: StorefrontLayout): unknown => (layout as unknown as Record<string, unknown>)[STOREFRONT_LAYOUT_BLOCK[layout.kind]];
const skinOf = (layout: StorefrontLayout): StorefrontSkinRef | null | undefined => ("skin" in layout ? layout.skin : undefined);
const ready = (kind: StorefrontLayoutKind, id: string) => STOREFRONT_READY_LAYOUTS.find((each) => each.kind === kind && each.id === id) ?? null;
const same = (left: unknown, right: unknown) => JSON.stringify(left) === JSON.stringify(right);

const DEFAULT_NAME = { en: "Theme default", bn: "থিমের ডিফল্ট" } as const;

/** The theme's own default layout of a kind, as a layout. */
export function storefrontDefaultLayout(theme: Theme, kind: StorefrontLayoutKind): StorefrontLayout {
  const block = STOREFRONT_LAYOUT_BLOCK[kind];
  return { kind, name: DEFAULT_NAME, ...theme.pages.templates[kind], [block]: theme.blocks[block] } as unknown as StorefrontLayout;
}

/** A declaration made whole: a choice it leaves out is the theme's default, sections it leaves out are none. */
export function completeStorefrontLayout(theme: Theme, declared: StorefrontLayoutDeclaration): StorefrontLayout {
  const block = STOREFRONT_LAYOUT_BLOCK[declared.kind];
  const own = (declared as unknown as Record<string, object | undefined>)[block];
  const skin = "skin" in declared ? declared.skin : undefined;
  return {
    kind: declared.kind,
    name: declared.name,
    ...(declared.for === undefined ? {} : { for: declared.for }),
    sections: [...declared.sections ?? []],
    main: declared.main ?? 0,
    // A choice declared as undefined takes the default's away: the key goes, as in the stored document.
    [block]: Object.fromEntries(Object.entries({ ...theme.blocks[block], ...own }).filter(([, value]) => value !== undefined)),
    ...(skin === undefined ? {} : { skin }),
  } as unknown as StorefrontLayout;
}

/** An app draws the fixed part: the layout's own design, or the theme's where the layout names none. */
function drawnByApp(theme: Theme, kind: StorefrontLayoutKind, layout?: StorefrontLayout): boolean {
  const unit = STOREFRONT_LAYOUT_SKIN_UNIT[kind];
  const skin = layout ? skinOf(layout) : undefined;
  return Boolean(unit && (skin === undefined ? theme.apps?.skins?.[unit] : skin));
}

/**
 * A ready-made layout in this theme. It keeps the merchant's own sections
 * around the fixed part, as his default page has them, unless it states others:
 * it may draw a thing by itself (`suits`, `fewFacts`), and what he placed on
 * every product page must not be missing from just those. The store draws it,
 * in the theme's colours, also where an app draws the theme's own page: an
 * app's design has one arrangement, and the merchant chose this one.
 */
function readyLayoutIn(theme: Theme, made: StorefrontReadyLayout): StorefrontLayout {
  const whole = completeStorefrontLayout(theme, made.sections ? made : { ...made, ...theme.pages.templates[made.kind] });
  return drawnByApp(theme, made.kind, whole) ? { ...whole, skin: null } as StorefrontLayout : whole;
}

/** The kinds of thing a ready-made layout draws by itself in this theme: none where an app draws the page, whose design is for every thing. */
export function storefrontLayoutSuits(theme: Theme, kind: StorefrontLayoutKind, id: string): readonly StorefrontLayoutSuit[] {
  return drawnByApp(theme, kind) ? [] : ready(kind, id)?.suits ?? [];
}

/**
 * What an id draws for a kind: the layout with the id it was found under (a
 * removed one's successor), `"default"`, `"follow"` (removed: as if nothing had
 * been named), or null for an id the theme does not hold.
 */
function lookUp(theme: Theme, kind: StorefrontLayoutKind, id: string): { id: string; layout: StorefrontLayout } | "default" | "follow" | null {
  const seen = new Set<string>();
  for (let at: string | null = id; at !== null; ) {
    if (at === STOREFRONT_DEFAULT_LAYOUT) return "default";
    if (seen.has(at)) return null;
    seen.add(at);
    const own: StorefrontLayout | undefined = theme.layouts?.[at];
    if (own?.kind === kind) return { id: at, layout: own };
    const made = ready(kind, at);
    if (made) return { id: at, layout: readyLayoutIn(theme, made) };
    const removed: { kind: StorefrontLayoutKind; use: string | null } | undefined = theme.removedLayouts?.[at];
    if (removed?.kind !== kind) return null;
    if (removed.use === null) return "follow";
    at = removed.use;
  }
  return null;
}

/** The whole layout an id draws for a kind; the default for `default`, null for one the theme does not hold. */
export function storefrontLayoutOf(theme: Theme, kind: StorefrontLayoutKind, id: string): StorefrontLayout | null {
  const found = lookUp(theme, kind, id);
  return found === "default" ? storefrontDefaultLayout(theme, kind) : found === "follow" || found === null ? null : found.layout;
}

/** What is known of the thing whose layout is asked for. */
export interface StorefrontLayoutFacts {
  /** What kind of thing it is: a ready-made layout may suit it by itself. */
  suits?: readonly StorefrontLayoutSuit[];
  /** How many facts a product has to show (`fewFacts` of a product layout). */
  count?: number;
}

export interface ResolvedStorefrontLayout extends Pick<StorefrontLayoutDecision, "id" | "from" | "unknown"> {
  /** The whole layout; the default's when `id` is null. */
  layout: StorefrontLayout;
}

/**
 * Which layout a thing uses (`chooseStorefrontLayout`), whole. A product
 * layout the store draws may name another for a product with few facts to show.
 */
export function resolveStorefrontLayout(
  theme: Theme,
  kind: StorefrontLayoutKind,
  { named, facts = {} }: { named: ReadonlyArray<string | null | undefined>; facts?: StorefrontLayoutFacts },
): ResolvedStorefrontLayout {
  const suited = STOREFRONT_READY_LAYOUTS.find((each) => each.kind === kind && storefrontLayoutSuits(theme, kind, each.id).some((suit) => facts.suits?.includes(suit)))?.id ?? null;
  const { id, from, unknown } = chooseStorefrontLayout({ named, means: (named) => lookUp(theme, kind, named), suited });
  const layout = id === null ? storefrontDefaultLayout(theme, kind) : storefrontLayoutOf(theme, kind, id)!;
  const few = layout.kind === "product" && !drawnByApp(theme, kind, layout) ? layout.product.fewFacts : undefined;
  if (few && facts.count !== undefined && facts.count < few.below) {
    const other = lookUp(theme, kind, few.use);
    if (other === "default") return { id: null, layout: storefrontDefaultLayout(theme, kind), from, unknown };
    if (other !== null && other !== "follow") return { ...other, from, unknown };
  }
  return { id, layout, from, unknown };
}

/** The document with a whole layout in its kind's default place. */
export function storefrontThemeDrawing(theme: Theme, layout: StorefrontLayout): Theme {
  const block = STOREFRONT_LAYOUT_BLOCK[layout.kind];
  const unit = STOREFRONT_LAYOUT_SKIN_UNIT[layout.kind];
  const skin = skinOf(layout);
  return {
    ...theme,
    blocks: { ...theme.blocks, [block]: blockOf(layout) },
    pages: { ...theme.pages, templates: { ...theme.pages.templates, [layout.kind]: { sections: layout.sections, main: layout.main } } },
    ...(unit && skin !== undefined ? { apps: withUnitSkin(theme.apps, unit, skin) } : {}),
  };
}

function withUnitSkin(apps: Theme["apps"], unit: "product_main" | "listing_main", skin: StorefrontSkinRef | null | undefined): NonNullable<Theme["apps"]> {
  const { [unit]: _before, ...rest } = apps?.skins ?? {};
  const skins = skin ? { ...rest, [unit]: skin } : rest;
  const { skins: _skins, ...others } = apps ?? {};
  return Object.keys(skins).length > 0 ? { ...others, skins } : others;
}

/**
 * The document as a layout's pages see it: its parts in the default's place,
 * so whatever draws, edits or previews a default draws, edits or previews it.
 * An id the theme does not hold, or `default`, is the document itself.
 */
export function storefrontThemeWithLayout(theme: Theme, kind: StorefrontLayoutKind, id: string | null): Theme {
  const found = id === null ? null : lookUp(theme, kind, id);
  return found && found !== "default" && found !== "follow" ? storefrontThemeDrawing(theme, found.layout) : theme;
}

/**
 * The reverse: an edited view (`storefrontThemeWithLayout`) back into the
 * document. The layout takes what stood in the default's place, the default
 * gets its own back, and everything else edited (colours, header, words) is the
 * theme's. A changed ready-made layout is kept under its id in `layouts`; a
 * changed one of an app's theme is the merchant's from then on.
 */
export function storefrontThemeFromLayoutView(theme: Theme, kind: StorefrontLayoutKind, id: string, view: Theme): Theme {
  const found = lookUp(theme, kind, id);
  if (!found || found === "default" || found === "follow") return view;
  const { from: _from, ...before } = found.layout;
  const unit = STOREFRONT_LAYOUT_SKIN_UNIT[kind];
  const block = STOREFRONT_LAYOUT_BLOCK[kind];
  const shownSkin = unit ? view.apps?.skins?.[unit] ?? null : null;
  const themeSkin = unit ? theme.apps?.skins?.[unit] ?? null : null;
  const skin = skinOf(found.layout) === undefined && same(shownSkin, themeSkin) ? undefined : shownSkin;
  const { skin: _skin, ...rest } = before as typeof before & { skin?: unknown };
  const next = {
    ...rest,
    [block]: view.blocks[block],
    ...view.pages.templates[kind],
    ...(unit && skin !== undefined ? { skin } : {}),
  } as unknown as StorefrontLayout;
  const restored: Theme = {
    ...view,
    blocks: { ...view.blocks, [block]: theme.blocks[block] },
    pages: { ...view.pages, templates: { ...view.pages.templates, [kind]: theme.pages.templates[kind] } },
    ...(unit && !same(shownSkin, themeSkin) ? { apps: withUnitSkin(view.apps, unit, themeSkin) } : {}),
  };
  if (restored.apps && Object.keys(restored.apps).length === 0) delete restored.apps;
  const changed = !same(next, storefrontLayoutKeyOrder(before as StorefrontLayout, next));
  return changed ? { ...restored, layouts: { ...view.layouts, [found.id]: next } } : restored;
}

/** `layout` with its keys in `like`'s order, so the two compare as JSON. */
function storefrontLayoutKeyOrder(layout: StorefrontLayout, like: StorefrontLayout): Record<string, unknown> {
  const from = layout as unknown as Record<string, unknown>;
  return Object.fromEntries([...new Set([...Object.keys(like), ...Object.keys(from)])].flatMap((key) => (from[key] === undefined ? [] : [[key, from[key]]])));
}

/** A layout to choose from. */
export interface StorefrontLayoutOption {
  /** `default` for the theme's own. */
  id: string;
  kind: StorefrontLayoutKind;
  name: AppWords;
  /** Whom it is for, where the layout says so. */
  for: AppWords | null;
  source: "default" | "own" | "ready";
  /** Own, and a ready-made layout stands under the same id: removing it brings the original back. */
  changed: boolean;
  /** The app theme that brought it, while the merchant has not changed it. */
  theme: string | null;
  layout: StorefrontLayout;
}

/** Every layout of a kind to choose from: the theme's default, the ones in the document, then the ready-made ones. */
export function storefrontLayoutList(theme: Theme, kind: StorefrontLayoutKind): StorefrontLayoutOption[] {
  const own = Object.entries(theme.layouts ?? {}).filter(([, layout]) => layout.kind === kind) as Array<[string, StorefrontLayout]>;
  return [
    { id: STOREFRONT_DEFAULT_LAYOUT, kind, name: DEFAULT_NAME, for: null, source: "default", changed: false, theme: null, layout: storefrontDefaultLayout(theme, kind) },
    ...own.map(([id, layout]): StorefrontLayoutOption => ({
      id, kind, name: layout.name, for: layout.for ?? null, source: "own", changed: ready(kind, id) !== null, theme: layout.from ?? null, layout,
    })),
    ...STOREFRONT_READY_LAYOUTS.filter((each) => each.kind === kind && !own.some(([id]) => id === each.id)).map((each): StorefrontLayoutOption => ({
      id: each.id, kind, name: each.name, for: each.for, source: "ready", changed: false, theme: null, layout: readyLayoutIn(theme, each),
    })),
  ];
}

/** A layout's name in the reader's language. */
export function storefrontLayoutName(layout: { name: AppWords }, language: string | null = null): string {
  return wordsIn(layout.name, language);
}

/** A free id for a layout of this name. */
function freeLayoutId(theme: Theme, name: string): string {
  const taken = new Set([STOREFRONT_DEFAULT_LAYOUT, ...STOREFRONT_READY_LAYOUTS.map((each) => each.id), ...Object.keys(theme.layouts ?? {}), ...Object.keys(theme.removedLayouts ?? {})]);
  const parts = name.toLowerCase().normalize("NFKD").split(/[^a-z0-9]+/).filter(Boolean);
  // It starts with a letter (layout-ids.ts).
  const from = parts.findIndex((part) => /^[a-z]/.test(part));
  const slug = from < 0 ? "" : trimCharacter(parts.slice(from).join("-").slice(0, 32), "-");
  const base = slug || "layout";
  for (let next = slug ? 1 : 2; ; next += 1) {
    const id = next === 1 ? base : `${base}-${next}`;
    if (!taken.has(id)) return id;
  }
}

/** How many layouts the merchant made (an app theme's untouched ones do not count). */
export function storefrontOwnLayoutCount(theme: Pick<Theme, "layouts">): number {
  return Object.values(theme.layouts ?? {}).filter((layout) => layout.from === undefined).length;
}

/** The document with a new layout, a copy of `from` (any id to choose, or the default); refused at the limit. */
export function addStorefrontLayout(
  theme: Theme,
  { kind, name, from = STOREFRONT_DEFAULT_LAYOUT }: { kind: StorefrontLayoutKind; name: string; from?: string },
): { theme: Theme; id: string } | { refused: "limit" | "unknown" } {
  if (storefrontOwnLayoutCount(theme) >= STOREFRONT_OWN_LAYOUTS_MAX || Object.keys(theme.layouts ?? {}).length >= STOREFRONT_LAYOUTS_MAX) return { refused: "limit" };
  const source = storefrontLayoutOf(theme, kind, from);
  if (!source) return { refused: "unknown" };
  const unit = STOREFRONT_LAYOUT_SKIN_UNIT[kind];
  // A copy keeps what its original shows today: the app design with its settings, not "as the theme does".
  const skin = skinOf(source) === undefined && unit ? theme.apps?.skins?.[unit] : skinOf(source);
  const { for: _for, from: _from, ...copy } = source;
  const id = freeLayoutId(theme, name);
  const layout = { ...structuredClone(copy), name: name.trim().slice(0, STOREFRONT_LAYOUT_NAME_MAX), ...(skin === undefined ? {} : { skin: structuredClone(skin) }) } as StorefrontLayout;
  return { theme: { ...theme, layouts: { ...theme.layouts, [id]: layout } }, id };
}

/** The document with a layout renamed; a ready-made one is the merchant's from then on, under its id. */
export function renameStorefrontLayout(theme: Theme, id: string, name: string): Theme {
  const made = STOREFRONT_READY_LAYOUTS.find((each) => each.id === id);
  const layout = theme.layouts?.[id] ?? (made && readyLayoutIn(theme, made));
  if (!layout) return theme;
  const { from: _from, ...own } = layout;
  return { ...theme, layouts: { ...theme.layouts, [id]: { ...own, name: name.trim().slice(0, STOREFRONT_LAYOUT_NAME_MAX) } as StorefrontLayout } };
}

/**
 * The document without a layout. While things name it (`inUse`), it remembers
 * what they use instead, so no row is written: a publish, an undo or a restored
 * version changes both together. A changed ready-made layout simply becomes the
 * original again.
 */
export function removeStorefrontLayout(theme: Theme, id: string, { inUse, use = null }: { inUse: boolean; use?: string | null }): Theme {
  const layout = theme.layouts?.[id];
  if (!layout) return theme;
  const { [id]: _gone, ...rest } = theme.layouts!;
  const { layouts: _layouts, removedLayouts: before = {}, ...others } = theme;
  const original = ready(layout.kind, id) !== null;
  const instead = use === id ? null : use;
  // What was sent on to this layout goes on to its successor.
  const removed = Object.entries(before).filter(([each]) => each !== id)
    .map(([each, entry]) => [each, !original && entry.use === id ? { ...entry, use: instead } : entry] as const);
  if (inUse && !original) removed.push([id, { kind: layout.kind, name: layout.name, use: instead }]);
  const kept = Object.fromEntries(removed.slice(-STOREFRONT_REMOVED_LAYOUTS_MAX));
  const { searchLayout, ...pages } = theme.pages;
  const search = searchLayout === id && !original ? instead : searchLayout;
  return {
    ...others,
    pages: search && search !== STOREFRONT_DEFAULT_LAYOUT ? { ...pages, searchLayout: search } : pages,
    ...(Object.keys(rest).length > 0 ? { layouts: rest } : {}),
    ...(Object.keys(kept).length > 0 ? { removedLayouts: kept } : {}),
  };
}

/** "Use for all": the document with a layout copied into its kind's default place. */
export function setStorefrontDefaultLayout(theme: Theme, kind: StorefrontLayoutKind, id: string): Theme {
  return structuredClone(storefrontThemeWithLayout(theme, kind, id));
}

/** The document with a layout for the search page; null: the default listing. */
export function setStorefrontSearchLayout(theme: Theme, id: string | null): Theme {
  const { searchLayout: _before, ...pages } = theme.pages;
  return { ...theme, pages: id && id !== STOREFRONT_DEFAULT_LAYOUT ? { ...pages, searchLayout: id } : pages };
}

export { STOREFRONT_LAYOUT_PREVIEW_QUERY, storefrontLayoutPreviewPath };

/**
 * The layouts after the store goes to another theme. The merchant's own stay,
 * less an app design of the theme it leaves (they are then drawn as the new
 * theme draws that page); those the old theme brought go, those the new one
 * brings come in, except under an id the merchant's own layout has.
 */
export function storefrontLayoutsAfterTheme(
  source: Pick<Theme, "layouts">,
  theme: { from: string; to: string; brings: Readonly<Record<string, StorefrontLayout>> },
): Record<string, StorefrontLayout> | undefined {
  const app = (key: string) => parsePluginSurfaceKey(key)?.pluginId ?? null;
  const left = app(theme.from) === app(theme.to) ? null : app(theme.from);
  const own = Object.entries(source.layouts ?? {}).filter(([, layout]) => layout.from === undefined).map(([id, layout]) => {
    const skin = skinOf(layout as StorefrontLayout);
    if (!left || !skin || app(skin.app) !== left) return [id, layout as StorefrontLayout] as const;
    const { skin: _skin, ...rest } = layout as StorefrontLayout & { skin?: unknown };
    return [id, rest as StorefrontLayout] as const;
  });
  const ids = new Set(own.map(([id]) => id));
  const brought = Object.entries(theme.brings).filter(([id]) => !ids.has(id)).slice(0, Math.max(0, STOREFRONT_LAYOUTS_MAX - own.length))
    .map(([id, layout]) => [id, { ...layout, from: theme.to }] as const);
  const all = Object.fromEntries([...own, ...brought]);
  return Object.keys(all).length > 0 ? all : undefined;
}
