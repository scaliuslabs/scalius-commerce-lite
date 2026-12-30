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
//
// What a layout is stands in layout-shape.ts, the choice of one and every edit in
// layout-edits.ts.

import { wordsIn, type AppWords } from "../plugins/reader-text";
import { STOREFRONT_LAYOUT_PREVIEW_QUERY, storefrontLayoutPreviewPath } from "../storefront-cache-path";
import type { StorefrontSkinRef } from "./apps";
import type { StorefrontThemeDocument } from "./document";
import { chooseStorefrontLayout, type StorefrontLayoutDecision } from "./layout-choice";
import { STOREFRONT_DEFAULT_LAYOUT } from "./layout-ids";
import {
  STOREFRONT_LAYOUT_BLOCK, STOREFRONT_LAYOUT_SKIN_UNIT, completeStorefrontLayout, storefrontLayoutSkin,
  type StorefrontLayout, type StorefrontLayoutKind, type StorefrontLayoutSuit, type StorefrontReadyLayout,
} from "./layout-shape";
import { STOREFRONT_READY_LAYOUTS } from "./layouts-ready";

type Theme = StorefrontThemeDocument;

const blockOf = (layout: StorefrontLayout): unknown => (layout as unknown as Record<string, unknown>)[STOREFRONT_LAYOUT_BLOCK[layout.kind]];
/** The ready-made layout a kind has under an id. */
export const storefrontReadyLayout = (kind: StorefrontLayoutKind, id: string): StorefrontReadyLayout | null => STOREFRONT_READY_LAYOUTS.find((each) => each.kind === kind && each.id === id) ?? null;
const same = (left: unknown, right: unknown) => JSON.stringify(left) === JSON.stringify(right);

/** The theme's own default layout of a kind, as a layout. */
export function storefrontDefaultLayout(theme: Theme, kind: StorefrontLayoutKind): StorefrontLayout {
  const block = STOREFRONT_LAYOUT_BLOCK[kind];
  return { kind, name: { en: "Theme default", bn: "থিমের ডিফল্ট" }, ...theme.pages.templates[kind], [block]: theme.blocks[block] } as unknown as StorefrontLayout;
}

/** An app draws the fixed part: the layout's own design, or the theme's where the layout names none. */
function drawnByApp(theme: Theme, kind: StorefrontLayoutKind, layout?: StorefrontLayout): boolean {
  const unit = STOREFRONT_LAYOUT_SKIN_UNIT[kind];
  const skin = layout ? storefrontLayoutSkin(layout) : undefined;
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
export function storefrontReadyLayoutIn(theme: Theme, made: StorefrontReadyLayout): StorefrontLayout {
  const whole = completeStorefrontLayout(theme, made.sections ? made : { ...made, ...theme.pages.templates[made.kind] });
  return drawnByApp(theme, made.kind, whole) ? { ...whole, skin: null } as StorefrontLayout : whole;
}

/** The kinds of thing a ready-made layout draws by itself in this theme: none where an app draws the page, whose design is for every thing. */
export function storefrontLayoutSuits(theme: Theme, kind: StorefrontLayoutKind, id: string): readonly StorefrontLayoutSuit[] {
  return drawnByApp(theme, kind) ? [] : storefrontReadyLayout(kind, id)?.suits ?? [];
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
    const made = storefrontReadyLayout(kind, at);
    if (made) return { id: at, layout: storefrontReadyLayoutIn(theme, made) };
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
  const skin = storefrontLayoutSkin(layout);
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
  const skin = storefrontLayoutSkin(found.layout) === undefined && same(shownSkin, themeSkin) ? undefined : shownSkin;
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

/** A layout's name in the reader's language. */
export function storefrontLayoutName(layout: { name: AppWords }, language: string | null = null): string {
  return wordsIn(layout.name, language);
}

export { STOREFRONT_LAYOUT_PREVIEW_QUERY, storefrontLayoutPreviewPath };
