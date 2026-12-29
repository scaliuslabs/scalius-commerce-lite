// The layouts a store can use and the things that use them (layouts.ts in
// @scalius/shared/storefront-theme): what the dashboard's forms and the
// customiser list, which things name each layout, giving one to many things at
// once, and an agent's edits of the draft's layouts. Which layout a thing
// draws is `resolveStorefrontLayout` alone.
import { and, eq, isNotNull, isNull, sql, type SQL } from "drizzle-orm";
import { brands, categories, collections, pages, products } from "@scalius/database/schema";
import { holdCacheClock, safeBatch, type Database } from "@scalius/database/client";
import { ConflictError, NotFoundError, ValidationError } from "@scalius/core/errors";
import type { AppWords } from "@scalius/shared/plugins/reader-text";
import {
  STOREFRONT_DEFAULT_LAYOUT,
  STOREFRONT_LAYOUT_BLOCK,
  STOREFRONT_LAYOUT_KINDS,
  STOREFRONT_LAYOUT_SKIN_UNIT,
  STOREFRONT_READY_LAYOUTS,
  addStorefrontLayout,
  removeStorefrontLayout,
  renameStorefrontLayout,
  storefrontLayoutList,
  storefrontLayoutOf,
  storefrontLayoutSketch,
  storefrontThemeFromLayoutView,
  storefrontThemeWithLayout,
  type StorefrontLayoutKind,
  type StorefrontLayoutSketch,
  type StorefrontLayoutSuit,
  type StorefrontSection,
  type StorefrontSkinRef,
  type StorefrontThemeDocument,
} from "@scalius/shared/storefront-theme";
import { inJsonArray } from "../../utils/in-json-array";
import { getThemeWorkspace, saveThemeDraft, type ThemeDraftDocument } from "./site-settings.service";

/** Kinds of thing a layout is given to; each names one column. */
export const LAYOUT_USERS = {
  products: { kind: "product", table: products, column: products.layout, field: "layout", revision: "aggregateRevision" },
  /** The products in a category and below it. */
  productCategories: { kind: "product", table: categories, column: categories.productLayout, field: "productLayout", revision: "revision" },
  categories: { kind: "collection", table: categories, column: categories.layout, field: "layout", revision: "revision" },
  collections: { kind: "collection", table: collections, column: collections.layout, field: "layout", revision: "version" },
  brands: { kind: "collection", table: brands, column: brands.layout, field: "layout", revision: "revision" },
  pages: { kind: "page", table: pages, column: pages.layout, field: "layout", revision: "revision" },
  posts: { kind: "post", table: pages, column: pages.layout, field: "layout", revision: "revision" },
} as const satisfies Record<string, { kind: StorefrontLayoutKind; table: object; column: object; field: string; revision: string }>;
export type LayoutUser = keyof typeof LAYOUT_USERS;
export const LAYOUT_USER_KINDS = Object.keys(LAYOUT_USERS) as LayoutUser[];

/** The most things one call gives a layout to. */
export const LAYOUT_ASSIGN_MAX = 100;

const ofType = (user: LayoutUser): SQL | undefined =>
  user === "pages" ? eq(pages.contentType, "page") : user === "posts" ? eq(pages.contentType, "article") : undefined;

/** How many things of each kind name a layout; `search` is 1 when the live theme's search page does. */
export type LayoutUses = Partial<Record<LayoutUser | "search", number>>;

/** Who names which layout: the things out of the trash, counted by layout id and kind of page. */
async function readLayoutUses(db: Database): Promise<Map<string, LayoutUses>> {
  const results = await safeBatch(db, LAYOUT_USER_KINDS.map((user) => {
    const { table, column } = LAYOUT_USERS[user] as { table: typeof products; column: typeof products.layout };
    return db.select({ layout: column, count: sql<number>`count(*)` }).from(table)
      .where(and(isNotNull(column), isNull(table.deletedAt), ofType(user))).groupBy(column);
  }) as never) as unknown as Array<Array<{ layout: string; count: number }>>;
  const uses = new Map<string, LayoutUses>();
  LAYOUT_USER_KINDS.forEach((user, index) => {
    for (const row of results[index] ?? []) {
      const key = `${LAYOUT_USERS[user].kind}/${row.layout}`;
      uses.set(key, { ...uses.get(key), [user]: Number(row.count) });
    }
  });
  return uses;
}

/** A layout a thing can be given, or one things still name though the live theme has it no more. */
export interface LayoutListItem {
  id: string;
  kind: StorefrontLayoutKind;
  name: AppWords;
  for: AppWords | null;
  source: "default" | "own" | "ready";
  /** The merchant changed a ready-made one: removing it brings the original back. */
  changed: boolean;
  /** The app theme that brought it. */
  theme: string | null;
  /** `live`: buyers see it. `draft`: from the next publish on. `gone`: things name it, and draw `use` instead. */
  state: "live" | "draft" | "gone";
  /** A gone one's successor: a layout, `default`, or null as if nothing had been named. */
  use: string | null;
  sketch: StorefrontLayoutSketch | null;
  /** The kinds of thing it suits by itself, until somebody chooses. */
  suits: readonly StorefrontLayoutSuit[];
  uses: LayoutUses;
}

/** Every layout to choose from (the live theme's, then those only the draft has) with who uses it, and the gone ones still named. */
export async function listThemeLayouts(db: Database): Promise<{ layouts: LayoutListItem[]; publishedRevision: number; draftRevision: number }> {
  const [workspace, uses] = await Promise.all([getThemeWorkspace(db), readLayoutUses(db)]);
  const [live, draft] = [workspace.published.theme, workspace.draft.theme];
  if (live.pages.searchLayout) {
    const key = `collection/${live.pages.searchLayout}`;
    uses.set(key, { ...uses.get(key), search: 1 });
  }
  const layouts = STOREFRONT_LAYOUT_KINDS.flatMap((kind) => {
    const shown = storefrontLayoutList(live, kind);
    const listed = [
      ...shown.map((option) => ({ option, state: "live" as const })),
      ...storefrontLayoutList(draft, kind).filter((option) => !shown.some((each) => each.id === option.id)).map((option) => ({ option, state: "draft" as const })),
    ].map(({ option: { layout, ...option }, state }): LayoutListItem => ({
      ...option, state, use: null, sketch: storefrontLayoutSketch(layout),
      suits: STOREFRONT_READY_LAYOUTS.find((each) => each.kind === kind && each.id === option.id)?.suits ?? [], uses: uses.get(`${kind}/${option.id}`) ?? {},
    }));
    const known = new Set(listed.map((each) => each.id));
    const gone = [...uses.keys()].filter((key) => key.startsWith(`${kind}/`)).map((key) => key.slice(kind.length + 1)).filter((id) => !known.has(id))
      .map((id): LayoutListItem => {
        const removed = live.removedLayouts?.[id];
        return {
          id, kind, name: removed?.kind === kind ? removed.name : id, for: null, source: "own", changed: false, theme: null, state: "gone",
          use: removed?.kind === kind ? removed.use : null, sketch: null, suits: [], uses: uses.get(`${kind}/${id}`)!,
        };
      });
    return [...listed, ...gone];
  });
  return { layouts, publishedRevision: workspace.published.revision, draftRevision: workspace.draft.revision };
}

/**
 * Gives a layout to many things at once (null: they follow again). What
 * already names it is left untouched; a change moves the thing's own
 * revision, so an open form elsewhere is told. Nothing in the theme changes.
 */
export async function assignThemeLayout(
  db: Database,
  { kind, layout, things }: { kind: StorefrontLayoutKind; layout: string | null; things: Partial<Record<LayoutUser, readonly string[]>> },
): Promise<{ changed: number }> {
  const given = LAYOUT_USER_KINDS.flatMap((user) => (things[user]?.length ? [{ user, ids: [...new Set(things[user])] }] : []));
  const wrong = given.find(({ user }) => LAYOUT_USERS[user].kind !== kind);
  if (wrong) throw new ValidationError(`A ${kind} layout is not for ${wrong.user}.`, { field: wrong.user });
  const count = given.reduce((sum, { ids }) => sum + ids.length, 0);
  if (count === 0) throw new ValidationError("Choose what to give the layout to.");
  if (count > LAYOUT_ASSIGN_MAX) throw new ValidationError(`Give a layout to at most ${LAYOUT_ASSIGN_MAX} things at once.`);
  if (layout !== null && layout !== STOREFRONT_DEFAULT_LAYOUT) {
    const { published, draft } = await getThemeWorkspace(db);
    if (!storefrontLayoutOf(published.theme, kind, layout) && !storefrontLayoutOf(draft.theme, kind, layout)) throw new NotFoundError("The theme has no such layout.");
  }
  const results = await holdCacheClock(() => safeBatch(db, given.map(({ user, ids }) => {
    const { table, column, field, revision } = LAYOUT_USERS[user] as unknown as { table: typeof products; column: typeof products.layout; field: "layout"; revision: "aggregateRevision" };
    return db.update(table)
      .set({ [field]: layout, [revision]: sql`${table[revision]} + 1`, updatedAt: sql`unixepoch()` })
      .where(and(inJsonArray(table.id, ids), sql`+${table.deletedAt} IS NULL`, ofType(user), sql`${column} IS NOT ${layout}`))
      .returning({ id: table.id });
  }) as never)) as unknown as Array<Array<{ id: string }>>;
  return { changed: results.reduce((sum, rows) => sum + rows.length, 0) };
}

/** What an agent sets in a layout: whole parts, each as the theme document holds it. */
export interface ThemeLayoutChanges {
  name?: string | undefined;
  /** The fixed part's choices: `blocks.product`, `.listing`, `.page` or `.post`. */
  block?: unknown;
  /** The app design of the fixed part; null: the store draws it. */
  skin?: StorefrontSkinRef | null | undefined;
  sections?: StorefrontSection[] | undefined;
  main?: number | undefined;
}

async function draftAt(db: Database, expectedDraftRevision: number, basePublishedRevision: number) {
  const { draft } = await getThemeWorkspace(db);
  if (draft.revision !== expectedDraftRevision || draft.basePublishedRevision !== basePublishedRevision) {
    throw new ConflictError("The storefront style draft changed. Read it again.");
  }
  return draft.theme;
}

/** Makes a layout in the draft (a copy of `from`) or changes one, a ready-made one too (kept under its id as the merchant's). */
export async function saveThemeLayout(
  db: Database,
  input: { kind: StorefrontLayoutKind; id?: string | undefined; from?: string | undefined; changes: ThemeLayoutChanges },
  expectedDraftRevision: number,
  basePublishedRevision: number,
  actorId: string | null = null,
): Promise<ThemeDraftDocument & { id: string }> {
  const { kind, changes } = input;
  const current = await draftAt(db, expectedDraftRevision, basePublishedRevision);
  let theme: StorefrontThemeDocument = current;
  let id = input.id;
  if (id === undefined) {
    if (!changes.name) throw new ValidationError("Name the new layout.", { field: "name" });
    const added = addStorefrontLayout(theme, { kind, name: changes.name, ...(input.from ? { from: input.from } : {}) });
    if ("refused" in added) throw added.refused === "limit" ? new ValidationError("The theme holds as many layouts as it can. Remove one first.") : new NotFoundError("The theme has no such layout to copy.");
    ({ theme, id } = added);
  } else if (id === STOREFRONT_DEFAULT_LAYOUT || !storefrontLayoutOf(theme, kind, id)) {
    throw new NotFoundError("The theme has no such layout.");
  }
  const view = storefrontThemeWithLayout(theme, kind, id);
  const unit = STOREFRONT_LAYOUT_SKIN_UNIT[kind];
  if (changes.skin !== undefined && !unit) throw new ValidationError("Only product pages and listings take an app's design.", { field: "skin" });
  const template = view.pages.templates[kind];
  const { [unit ?? "product_main"]: _skin, ...skins } = view.apps?.skins ?? {};
  const edited = {
    ...view,
    blocks: { ...view.blocks, ...(changes.block === undefined ? {} : { [STOREFRONT_LAYOUT_BLOCK[kind]]: changes.block }) },
    pages: { ...view.pages, templates: { ...view.pages.templates, [kind]: { sections: changes.sections ?? template.sections, main: changes.main ?? (changes.sections ? Math.min(template.main, changes.sections.length) : template.main) } } },
    ...(changes.skin === undefined ? {} : { apps: { ...view.apps, skins: changes.skin ? { ...skins, [unit!]: changes.skin } : skins } }),
  } as StorefrontThemeDocument;
  theme = storefrontThemeFromLayoutView(theme, kind, id, edited);
  if (input.id !== undefined && changes.name) theme = renameStorefrontLayout(theme, id, changes.name);
  return { ...await saveThemeDraft(db, theme, expectedDraftRevision, basePublishedRevision, actorId, current), id };
}

/** Removes a layout from the draft; while things name it, it remembers what they use instead. */
export async function removeThemeLayout(
  db: Database,
  { id, use }: { id: string; use: string | null },
  expectedDraftRevision: number,
  basePublishedRevision: number,
  actorId: string | null = null,
): Promise<ThemeDraftDocument> {
  const [theme, uses] = await Promise.all([draftAt(db, expectedDraftRevision, basePublishedRevision), readLayoutUses(db)]);
  const layout = theme.layouts?.[id];
  if (!layout) throw new NotFoundError("The draft has no such layout of its own.");
  if (use !== null && use !== STOREFRONT_DEFAULT_LAYOUT && (use === id || !storefrontLayoutOf(theme, layout.kind, use))) {
    throw new ValidationError("Choose another layout of the same kind for its things.", { field: "use" });
  }
  const next = removeStorefrontLayout(theme, id, { inUse: uses.has(`${layout.kind}/${id}`), use });
  return saveThemeDraft(db, next, expectedDraftRevision, basePublishedRevision, actorId, theme);
}
