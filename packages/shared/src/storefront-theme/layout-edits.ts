// The layouts a merchant chooses from, and what he does with them: make one,
// rename it, remove it, use it for all. Reading a document needs none of this
// (layouts.ts).

import type { AppWords } from "../plugins/reader-text";
import { trimCharacter } from "../text-scan";
import type { StorefrontThemeDocument } from "./document";
import { STOREFRONT_DEFAULT_LAYOUT, STOREFRONT_LAYOUTS_MAX } from "./layout-ids";
import {
  STOREFRONT_LAYOUT_NAME_MAX, STOREFRONT_LAYOUT_SKIN_UNIT, STOREFRONT_OWN_LAYOUTS_MAX, STOREFRONT_REMOVED_LAYOUTS_MAX, storefrontLayoutSkin,
  type StorefrontLayout, type StorefrontLayoutKind,
} from "./layout-shape";
import { storefrontDefaultLayout, storefrontLayoutOf, storefrontReadyLayout, storefrontReadyLayoutIn, storefrontThemeWithLayout } from "./layouts";
import { STOREFRONT_READY_LAYOUTS } from "./layouts-ready";

type Theme = StorefrontThemeDocument;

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
  const usual = storefrontDefaultLayout(theme, kind);
  return [
    { id: STOREFRONT_DEFAULT_LAYOUT, kind, name: usual.name, for: null, source: "default", changed: false, theme: null, layout: usual },
    ...own.map(([id, layout]): StorefrontLayoutOption => ({
      id, kind, name: layout.name, for: layout.for ?? null, source: "own", changed: storefrontReadyLayout(kind, id) !== null, theme: layout.from ?? null, layout,
    })),
    ...STOREFRONT_READY_LAYOUTS.filter((each) => each.kind === kind && !own.some(([id]) => id === each.id)).map((each): StorefrontLayoutOption => ({
      id: each.id, kind, name: each.name, for: each.for, source: "ready", changed: false, theme: null, layout: storefrontReadyLayoutIn(theme, each),
    })),
  ];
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
  const skin = storefrontLayoutSkin(source) === undefined && unit ? theme.apps?.skins?.[unit] : storefrontLayoutSkin(source);
  const { for: _for, from: _from, ...copy } = source;
  const id = freeLayoutId(theme, name);
  const layout = { ...structuredClone(copy), name: name.trim().slice(0, STOREFRONT_LAYOUT_NAME_MAX), ...(skin === undefined ? {} : { skin: structuredClone(skin) }) } as StorefrontLayout;
  return { theme: { ...theme, layouts: { ...theme.layouts, [id]: layout } }, id };
}

/** The document with a layout renamed; a ready-made one is the merchant's from then on, under its id. */
export function renameStorefrontLayout(theme: Theme, id: string, name: string): Theme {
  const made = STOREFRONT_READY_LAYOUTS.find((each) => each.id === id);
  const layout = theme.layouts?.[id] ?? (made && storefrontReadyLayoutIn(theme, made));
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
  const original = storefrontReadyLayout(layout.kind, id) !== null;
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
