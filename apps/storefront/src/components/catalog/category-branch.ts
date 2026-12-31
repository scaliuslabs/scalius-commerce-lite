import type { CategoryTreeNode } from "@/components/header/nav-tree";

export interface BranchRow {
  name: string;
  href: string;
  /** 0 is the main category. */
  depth: number;
  current: boolean;
  /** The last of its siblings: its line ends at its name. */
  last: boolean;
  /** For each level between the main category and this row's own: whether that level's line passes this row. */
  through: boolean[];
}

const hrefOf = (node: CategoryTreeNode) => node.canonicalPath ?? `/categories/${encodeURIComponent(node.slug)}`;

/**
 * The rows of the tree beside a category's list, from the layout's flat list
 * of categories (each names its parent): the main category with everything in
 * it, open only along the way to the page and one level below it. Null where
 * there is no tree to show (a category alone, or one the list does not hold).
 */
export function categoryBranch(nodes: readonly CategoryTreeNode[], pathname: string): BranchRow[] | null {
  const own = nodes.find((node) => pathname.endsWith(hrefOf(node)) || pathname.endsWith(`/categories/${encodeURIComponent(node.slug)}`));
  if (!own) return null;
  const byId = new Map(nodes.map((node) => [node.id, node]));
  const childrenOf = (node: CategoryTreeNode) => nodes.filter((each) => each.parentId === node.id);
  const way = [own];
  for (let parent = byId.get(own.parentId ?? ""); parent && !way.includes(parent); parent = byId.get(parent.parentId ?? "")) way.unshift(parent);
  const root = way[0]!;
  if (childrenOf(root).length === 0) return null;
  const rows: BranchRow[] = [];
  const shown = new Set<string>();
  const add = (node: CategoryTreeNode, depth: number, last: boolean, through: boolean[]) => {
    rows.push({ name: node.name, href: hrefOf(node), depth, current: node === own, last, through });
    shown.add(node.id);
    if (!way.includes(node)) return;
    const children = childrenOf(node).filter((child) => !shown.has(child.id));
    children.forEach((child, at) => add(child, depth + 1, at === children.length - 1, depth === 0 ? [] : [...through, !last]));
  };
  add(root, 0, true, []);
  return rows;
}
