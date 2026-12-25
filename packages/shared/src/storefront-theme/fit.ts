// Data fit: a small summary of the store (StoreShape) and the conditions a
// block variant or section declares over it. Conditions are data, not
// functions, so the resolver, the dashboard ("why is this unavailable") and
// the tests all read the same rule.
import { z } from "zod";

/** Counts are read with a LIMIT: anything at or above the cap reads as the cap. */
export const STORE_SHAPE_COUNT_CAP = 1000;

const count = z.number().int().min(0).max(STORE_SHAPE_COUNT_CAP);

/**
 * What the store holds, as far as layout choices care. The API computes it
 * with bounded reads (`@scalius/core` storefront/store-shape.ts, one
 * statement in the layout batch) and serves it beside the theme, so the
 * storefront and the dashboard resolve the same document against the same
 * facts. Category facts count only what a buyer can reach: published, live
 * categories whose every ancestor is published, holding public products.
 */
export const storeShapeSchema = z.object({
  /** Active, listed products. */
  productCount: count,
  /** Sellable SKUs (product variants) of those products. */
  skuCount: count,
  /** Published root categories with a public product in their published subtree. */
  topCategoryCount: count,
  /**
   * Levels of the category tree that hold public products (1 for a flat
   * list, up to 4): 1 + the deepest `category_closure` depth of a published
   * category, every ancestor published, with a public product of its own.
   */
  categoryDepth: z.number().int().min(0).max(4),
  /**
   * Tree groups, as `menuGroups` for the menu: the most published
   * second-level categories with two or more published children under one
   * published root (mega panels built from the tree need two).
   */
  categoryGroups: count,
  /** Header menu (Online store -> Navigation): top-level items... */
  menuTopItems: count,
  /** ...its levels (0 without a menu)... */
  menuDepth: z.number().int().min(0).max(3),
  /** ...and mega-panel groups: the most second-level items with two or more links under one top item. */
  menuGroups: count,
  /** Published brands with a public product. */
  brandCount: count,
  hasCollections: z.boolean(),
  hasDeliveryMethods: z.boolean(),
  /** A live attribute flagged `key_spec` has a value on a public product (spec cards, spec tables). */
  hasKeySpecs: z.boolean(),
  /** The store's EMI document is on with at least one plan (Settings -> EMI). */
  hasEmiPlans: z.boolean(),
  /** A live SKU of an active product is a digital line. */
  hasDigitalLines: z.boolean(),
  /** Reviews are on and a review is published. */
  hasReviews: z.boolean(),
  /**
   * A public product has a content block the product page renders
   * (`STOREFRONT_RENDERED_CONTENT_BLOCK_TYPES`, outside the description tabs).
   */
  hasContentBlocks: z.boolean(),
}).strict();

export type StoreShape = z.infer<typeof storeShapeSchema>;

/** A store with nothing in it yet. */
export const EMPTY_STORE_SHAPE: StoreShape = Object.freeze({
  productCount: 0,
  skuCount: 0,
  topCategoryCount: 0,
  categoryDepth: 0,
  categoryGroups: 0,
  menuTopItems: 0,
  menuDepth: 0,
  menuGroups: 0,
  brandCount: 0,
  hasCollections: false,
  hasDeliveryMethods: false,
  hasKeySpecs: false,
  hasEmiPlans: false,
  hasDigitalLines: false,
  hasReviews: false,
  hasContentBlocks: false,
});

/**
 * The store shape another build of this platform sent, fact by fact: a fact
 * this build does not know is left out, and one that is missing or out of
 * its bound (an older or a newer API) reads as an empty store's, so only the
 * fit conditions over that fact fall back to their always-fitting variant.
 * `repaired` names the facts read that way (and `unknown` the count of facts
 * left out); a value that is not an object reads as the empty store.
 */
export function readSentStoreShape(value: unknown): { shape: StoreShape; repaired: string[]; unknown: number } {
  const strict = storeShapeSchema.safeParse(value);
  if (strict.success) return { shape: strict.data, repaired: [], unknown: 0 };
  if (typeof value !== "object" || value === null || Array.isArray(value)) return { shape: EMPTY_STORE_SHAPE, repaired: [], unknown: 0 };
  const sent = value as Record<string, unknown>;
  const facts = storeShapeSchema.shape;
  const shape: Record<string, unknown> = {};
  const repaired: string[] = [];
  for (const key of Object.keys(facts) as Array<keyof StoreShape>) {
    const fact = facts[key].safeParse(sent[key]);
    shape[key] = fact.success ? fact.data : EMPTY_STORE_SHAPE[key];
    if (!fact.success) repaired.push(key);
  }
  return { shape: shape as StoreShape, repaired, unknown: Object.keys(sent).filter((key) => !Object.hasOwn(facts, key)).length };
}

/**
 * Where the header menus take their links from (`blocks.navigation.source`):
 * the merchant's header menu, the published category tree, or both: the
 * menu first (`menu+tree`, what a theme that says nothing gets) or the tree
 * first (`tree+menu`). Declared here because the navigation facts below
 * depend on it.
 */
export const STOREFRONT_NAVIGATION_SOURCES = ["menu+tree", "tree+menu", "menu", "category-tree"] as const;
export type StorefrontNavigationSource = (typeof STOREFRONT_NAVIGATION_SOURCES)[number];

/**
 * The facts fit conditions read: the store shape plus the navigation the
 * header actually renders (its source resolved, top items capped by
 * `maxTopItems`). Menu patterns fit against `nav*`, so a tree-driven header
 * is judged by the tree and a menu-driven one by the menu.
 */
export interface StorefrontFitFacts extends StoreShape {
  /** Top-level entries on a header surface: the source's roots, at most `maxTopItems`. */
  navTopItems: number;
  /** Levels the header menus can show (0-3). */
  navDepth: number;
  /** Groups with two or more links under one top entry (mega panels). */
  navGroups: number;
}

type KeysOfType<T, V> = { [K in keyof T]: T[K] extends V ? K : never }[keyof T];
export type StoreShapeCountFact = KeysOfType<StorefrontFitFacts, number>;
export type StoreShapeFlagFact = KeysOfType<StorefrontFitFacts, boolean>;

export type FitCondition =
  | { readonly fact: StoreShapeCountFact; readonly min?: number; readonly max?: number }
  | { readonly fact: StoreShapeFlagFact; readonly equals: boolean }
  | { readonly anyOf: readonly FitCondition[] }
  /** Another block of the same document resolved to one of these variants. */
  | { readonly block: string; readonly variants: readonly string[] };

export const atLeast = (fact: StoreShapeCountFact, min: number): FitCondition => ({ fact, min });
export const atMost = (fact: StoreShapeCountFact, max: number): FitCondition => ({ fact, max });
export const between = (fact: StoreShapeCountFact, min: number, max: number): FitCondition => ({ fact, min, max });
export const has = (fact: StoreShapeFlagFact): FitCondition => ({ fact, equals: true });
export const anyOf = (...conditions: FitCondition[]): FitCondition => ({ anyOf: conditions });

export interface FitContext {
  facts: StorefrontFitFacts;
  /** Variant ids of the blocks resolved so far, by slot. */
  blocks: Readonly<Record<string, string>>;
}

/**
 * The fit facts for a store shape and a resolved navigation source:
 * - `menu`: the header menu's own top items, levels and groups;
 * - `category-tree`: the tree's roots, levels (at most 3 in a menu) and groups;
 * - `menu+tree`, `tree+menu`: roots plus menu items (an upper bound: an item that points at
 *   a root merges into it), the deeper and richer of the two.
 * Top items are capped by `maxTopItems`: a surface shows that many and puts
 * the rest behind "More" or "All categories".
 */
export function storefrontFitFacts(
  shape: StoreShape,
  navigation: { source: StorefrontNavigationSource; maxTopItems: number },
): StorefrontFitFacts {
  const menu = { top: shape.menuTopItems, depth: shape.menuDepth, groups: shape.menuGroups };
  const tree = { top: shape.topCategoryCount, depth: Math.min(3, shape.categoryDepth), groups: shape.categoryGroups };
  const nav = navigation.source === "menu"
    ? menu
    : navigation.source === "category-tree"
      ? tree
      : { top: tree.top + menu.top, depth: Math.max(tree.depth, menu.depth), groups: Math.max(tree.groups, menu.groups) };
  return {
    ...shape,
    navTopItems: Math.min(nav.top, navigation.maxTopItems, STORE_SHAPE_COUNT_CAP),
    navDepth: nav.depth,
    navGroups: nav.groups,
  };
}

function conditionHolds(condition: FitCondition, context: FitContext): boolean {
  if ("anyOf" in condition) return condition.anyOf.some((each) => conditionHolds(each, context));
  if ("block" in condition) {
    const variant = context.blocks[condition.block];
    return variant !== undefined && condition.variants.includes(variant);
  }
  if ("equals" in condition) return context.facts[condition.fact] === condition.equals;
  const value = context.facts[condition.fact];
  return (condition.min === undefined || value >= condition.min)
    && (condition.max === undefined || value <= condition.max);
}

/** The conditions that fail (empty when everything fits). */
export function failedFitConditions(
  requires: readonly FitCondition[],
  context: FitContext,
): FitCondition[] {
  return requires.filter((condition) => !conditionHolds(condition, context));
}

/** A menu tree as the storefront's navigation payload carries it. */
export interface StoreShapeMenuItem {
  subMenu?: readonly StoreShapeMenuItem[] | null;
}

function menuDepth(items: readonly StoreShapeMenuItem[]): number {
  if (items.length === 0) return 0;
  return 1 + Math.max(...items.map((item) => menuDepth(item.subMenu ?? [])));
}

const capped = (value: number) => Math.min(Math.max(0, Math.floor(value)), STORE_SHAPE_COUNT_CAP);

/** The store shape from counted facts and the header menu tree. */
export function storeShapeFromFacts(facts: {
  productCount: number;
  skuCount: number;
  topCategoryCount: number;
  categoryDepth: number;
  categoryGroups?: number;
  menu: readonly StoreShapeMenuItem[];
  brandCount?: number;
  hasCollections: boolean;
  hasDeliveryMethods: boolean;
  hasKeySpecs?: boolean;
  hasEmiPlans?: boolean;
  hasDigitalLines?: boolean;
  hasReviews?: boolean;
  hasContentBlocks?: boolean;
}): StoreShape {
  const groups = facts.menu.map((item) =>
    (item.subMenu ?? []).filter((child) => (child.subMenu?.length ?? 0) >= 2).length);
  return storeShapeSchema.parse({
    productCount: capped(facts.productCount),
    skuCount: capped(facts.skuCount),
    topCategoryCount: capped(facts.topCategoryCount),
    categoryDepth: Math.min(4, Math.max(0, Math.floor(facts.categoryDepth))),
    categoryGroups: capped(facts.categoryGroups ?? 0),
    menuTopItems: capped(facts.menu.length),
    menuDepth: Math.min(3, menuDepth(facts.menu)),
    menuGroups: capped(Math.max(0, ...groups)),
    brandCount: capped(facts.brandCount ?? 0),
    hasCollections: facts.hasCollections,
    hasDeliveryMethods: facts.hasDeliveryMethods,
    hasKeySpecs: facts.hasKeySpecs ?? false,
    hasEmiPlans: facts.hasEmiPlans ?? false,
    hasDigitalLines: facts.hasDigitalLines ?? false,
    hasReviews: facts.hasReviews ?? false,
    hasContentBlocks: facts.hasContentBlocks ?? false,
  });
}
