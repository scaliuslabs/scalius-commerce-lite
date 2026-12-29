import { trimTrailingCharacter } from "@scalius/shared/text-scan";
/**
 * The one tree every menu renders from (`blocks.navigation.source`): the
 * merchant's header menu (Online store -> Navigation, up to three levels) and
 * the categories that hold goods (up to four, `navigationFromCategoryTree`),
 * each target once. A large tree is drilled into, never dumped:
 * `pruneNavigation` cuts it to the header's links, top levels first, so deep
 * levels live on their category pages.
 */
import type { StorefrontNavigationSource } from "@scalius/shared/storefront-theme";
import type { NavigationItem } from "@/lib/api";

/** Links the whole header HTML may carry (a large reference store, Star Tech, ships 1,634). */
export const HEADER_LINK_BUDGET = 150;
/** Levels any menu renders (categories allow 4; manual menus 3). */
const NAVIGATION_MAX_DEPTH = 4;

/** A category as the tree read serves it, nested or flat with `parentId`. */
export interface CategoryTreeNode {
  id: string;
  name: string;
  slug: string;
  /** A same-store `/categories/<slug>` override; blank uses the slug route. */
  canonicalPath?: string | null;
  imageUrl?: string | null;
  parentId?: string | null;
  children?: CategoryTreeNode[];
}

/** Menu items with a title, children normalised to arrays, depth capped. */
export function navigationTree(items: readonly NavigationItem[] | null | undefined, depth = 1): NavigationItem[] {
  if (!Array.isArray(items)) return [];
  return items
    .filter((item) => typeof item?.title === "string" && item.title.trim().length > 0)
    .map((item) => {
      const children = depth < NAVIGATION_MAX_DEPTH ? navigationTree(item.subMenu, depth + 1) : [];
      const node: NavigationItem = { ...item, title: item.title.trim() };
      if (children.length > 0) node.subMenu = children;
      else delete node.subMenu;
      return node;
    });
}

function categoryHref(node: CategoryTreeNode): string {
  const override = node.canonicalPath?.trim();
  return override && override.startsWith("/categories/") ? override : `/categories/${encodeURIComponent(node.slug)}`;
}

/**
 * The category tree as a menu: nested nodes as they are, or a flat list
 * linked by `parentId` (roots are nodes without a known parent; cycles and
 * orphans cannot loop because each node is placed once).
 */
export function navigationFromCategoryTree(nodes: readonly CategoryTreeNode[]): NavigationItem[] {
  const flat = nodes.some((node) => node.parentId !== undefined && !node.children);
  const toItem = (node: CategoryTreeNode, children: NavigationItem[]): NavigationItem => ({
    id: node.id,
    title: node.name,
    href: categoryHref(node),
    ...(node.imageUrl ? { imageUrl: node.imageUrl } : {}),
    ...(children.length > 0 ? { subMenu: children } : {}),
  });
  if (!flat) {
    const nested = (list: readonly CategoryTreeNode[], depth: number): NavigationItem[] =>
      list.map((node) => toItem(node, depth < NAVIGATION_MAX_DEPTH ? nested(node.children ?? [], depth + 1) : []));
    return navigationTree(nested(nodes, 1));
  }
  const ids = new Set(nodes.map((node) => node.id));
  const byParent = new Map<string | null, CategoryTreeNode[]>();
  for (const node of nodes) {
    const parent = node.parentId && ids.has(node.parentId) && node.parentId !== node.id ? node.parentId : null;
    byParent.set(parent, [...(byParent.get(parent) ?? []), node]);
  }
  const placed = new Set<string>();
  const build = (parent: string | null, depth: number): NavigationItem[] =>
    (byParent.get(parent) ?? [])
      .filter((node) => !placed.has(node.id) && placed.add(node.id))
      .map((node) => toItem(node, depth < NAVIGATION_MAX_DEPTH ? build(node.id, depth + 1) : []));
  return navigationTree(build(null, 1));
}

export interface NavigationLinkCost {
  /** A parent that has a link and children adds a "Shop all" / "All X" link (panels and drill levels). */
  allLinks?: boolean;
  /** A heading (no link of its own) costs as much as a link: an app skin draws every item, linked or not. */
  headings?: boolean;
}

/** The anchors a rendering of this tree emits. */
export function countNavigationLinks(items: readonly NavigationItem[], cost: NavigationLinkCost = {}): number {
  return items.reduce((sum, item) => {
    const children = item.subMenu ?? [];
    const own = item.href || cost.headings ? 1 : 0;
    const all = cost.allLinks && item.href && children.length > 0 ? 1 : 0;
    return sum + own + all + countNavigationLinks(children, cost);
  }, 0);
}

interface Slot {
  item: NavigationItem;
  path: number[];
  parent: Slot | null;
  kept: boolean;
  keptChildren: number;
}

/**
 * The tree cut to at most `maxLinks` anchors. Level by level (every top
 * item before any second-level item), and within a level round-robin across
 * parents, so each department keeps its first links. A parent whose
 * children were cut keeps its own link (its category page lists the rest);
 * a parent without a link and without kept children is dropped.
 */
export function pruneNavigation(
  items: readonly NavigationItem[],
  maxLinks: number,
  cost: NavigationLinkCost = {},
): NavigationItem[] {
  const tree = navigationTree(items);
  if (countNavigationLinks(tree, cost) <= maxLinks) return tree;

  let used = 0;
  let level: Slot[] = tree.map((item, index) => ({ item, path: [index], parent: null, kept: false, keptChildren: 0 }));
  const kept = new Set<string>();
  while (level.length > 0) {
    // Round-robin: the first child of every parent, then the second...
    const byParent = new Map<Slot | null, Slot[]>();
    for (const slot of level) byParent.set(slot.parent, [...(byParent.get(slot.parent) ?? []), slot]);
    const queues = [...byParent.values()];
    const order: Slot[] = [];
    for (let rank = 0; queues.some((queue) => rank < queue.length); rank += 1) {
      for (const queue of queues) if (rank < queue.length) order.push(queue[rank]!);
    }
    const next: Slot[] = [];
    for (const slot of order) {
      if (slot.parent && !slot.parent.kept) continue;
      const own = slot.item.href || cost.headings ? 1 : 0;
      const parent = slot.parent;
      const allLink = cost.allLinks && parent?.item.href && parent.keptChildren === 0 ? 1 : 0;
      if (used + own + allLink > maxLinks) continue;
      used += own + allLink;
      slot.kept = true;
      if (parent) parent.keptChildren += 1;
      kept.add(slot.path.join("."));
      (slot.item.subMenu ?? []).forEach((child, index) =>
        next.push({ item: child, path: [...slot.path, index], parent: slot, kept: false, keptChildren: 0 }));
    }
    level = next;
  }

  const rebuild = (list: readonly NavigationItem[], prefix: number[]): NavigationItem[] =>
    list.flatMap((item, index) => {
      const path = [...prefix, index];
      if (!kept.has(path.join("."))) return [];
      const children = rebuild(item.subMenu ?? [], path);
      if (!item.href && children.length === 0) return [];
      const node: NavigationItem = { ...item };
      if (children.length > 0) node.subMenu = children;
      else delete node.subMenu;
      return [node];
    });
  return rebuild(tree, []);
}

// ── Sources: the menu, the category tree, or both ───────────────────────

const LOCAL_ORIGIN = "https://store.invalid";

/**
 * What a link points at, for de-duplication: the same-store path (no
 * trailing slash, case-folded) plus its query, or the full external URL.
 * Items without a link have no target.
 */
function navigationTargetKey(href: string | undefined): string | null {
  const value = href?.trim();
  if (!value || value.startsWith("#")) return null;
  try {
    const url = new URL(value, LOCAL_ORIGIN);
    const path = url.pathname.length > 1 ? trimTrailingCharacter(url.pathname, "/") : url.pathname;
    const origin = url.origin === LOCAL_ORIGIN ? "" : url.origin;
    return `${origin}${path.toLowerCase()}${url.search}`;
  } catch {
    return value.toLowerCase();
  }
}

/** The label a buyer reads, compared without case or spacing differences. */
function labelKey(title: string): string {
  return title.replace(/\s+/g, " ").trim().toLowerCase();
}

/**
 * Every target once: the first occurrence wins, top levels before deeper
 * ones (breadth-first), so a department keeps its place and a repeat deeper
 * down disappears with its children (the kept one's page lists them). Among
 * siblings, linkless items with the same label merge into one group.
 */
export function dedupeNavigation(items: readonly NavigationItem[]): NavigationItem[] {
  const tree = navigationTree(items);
  const seen = new Set<string>();
  const claimed = new Set<NavigationItem>();
  let level: NavigationItem[] = tree;
  while (level.length > 0) {
    const next: NavigationItem[] = [];
    for (const item of level) {
      const key = navigationTargetKey(item.href);
      if (key !== null) {
        if (seen.has(key)) continue;
        seen.add(key);
      }
      claimed.add(item);
      next.push(...(item.subMenu ?? []));
    }
    level = next;
  }
  const rebuild = (list: readonly NavigationItem[]): NavigationItem[] => {
    const out: NavigationItem[] = [];
    const groups = new Map<string, NavigationItem>();
    for (const item of list) {
      if (!claimed.has(item)) continue;
      const children = rebuild(item.subMenu ?? []);
      const group = item.href ? undefined : groups.get(labelKey(item.title));
      if (group) {
        group.subMenu = [...(group.subMenu ?? []), ...children];
        continue;
      }
      if (!item.href && children.length === 0) continue;
      const node: NavigationItem = { ...item };
      if (children.length > 0) node.subMenu = children;
      else delete node.subMenu;
      if (!node.href) groups.set(labelKey(node.title), node);
      out.push(node);
    }
    return out;
  };
  return rebuild(tree);
}

/**
 * `first`'s items then `second`'s other ones. A target in both keeps
 * `first`'s position and the label, link attributes and leading children of
 * the side `labels` names (the merchant's menu); its children merge the same way.
 */
export function mergeNavigation(
  first: readonly NavigationItem[],
  second: readonly NavigationItem[],
  labels: "first" | "second",
): NavigationItem[] {
  const out: NavigationItem[] = first.map((item) => ({ ...item }));
  const byKey = new Map<string, number>();
  out.forEach((item, index) => {
    const key = navigationTargetKey(item.href);
    if (key !== null && !byKey.has(key)) byKey.set(key, index);
  });
  for (const item of second) {
    const key = navigationTargetKey(item.href);
    const index = key === null ? undefined : byKey.get(key);
    if (index === undefined) {
      out.push({ ...item });
      if (key !== null) byKey.set(key, out.length - 1);
      continue;
    }
    const base = out[index]!;
    const [labelled, other] = labels === "second" ? [item, base] : [base, item];
    // The labelled side (the merchant's menu) lists its children first.
    const children = mergeNavigation(labelled.subMenu ?? [], other.subMenu ?? [], "first");
    const merged: NavigationItem = { ...other, ...labelled };
    const imageUrl = labelled.imageUrl ?? other.imageUrl;
    if (imageUrl) merged.imageUrl = imageUrl;
    if (children.length > 0) merged.subMenu = children;
    else delete merged.subMenu;
    out[index] = merged;
  }
  return out;
}

/** The tree every header surface renders, each target once: the merchant's own menu, or his links and then the categories that hold goods. */
export function sourceNavigation(
  source: StorefrontNavigationSource,
  menu: readonly NavigationItem[] | null | undefined,
  categories: readonly CategoryTreeNode[] | null | undefined,
): NavigationItem[] {
  if (source === "none") return [];
  const menuTree = navigationTree(menu);
  return dedupeNavigation(source === "menu" ? menuTree : mergeNavigation(menuTree, navigationFromCategoryTree(categories ?? []), "first"));
}
