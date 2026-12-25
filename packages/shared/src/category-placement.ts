// The category tree's depth and where a category may go, without the template
// schemas (catalog-tree.ts): the category screens load no validator.

/** Deepest 0-based depth: a tree has at most four levels. */
export const CATEGORY_TREE_MAX_DEPTH = 3;
export const CATEGORY_TREE_MAX_LEVELS = CATEGORY_TREE_MAX_DEPTH + 1;

/** The ancestor ids of a stored path, root first, ending with the category itself. */
export function categoryPathIds(path: string): string[] {
  if (!path.startsWith("/") || !path.endsWith("/") || path.length < 3) {
    throw new RangeError("A category path is '/root/…/self/'.");
  }
  const ids = path.slice(1, -1).split("/");
  if (ids.some((id) => id.length === 0) || ids.length > CATEGORY_TREE_MAX_LEVELS) {
    throw new RangeError("A category path has one to four non-empty segments.");
  }
  return ids;
}

/** The 0-based depth a stored path encodes. */
export function categoryDepthFromPath(path: string): number {
  return categoryPathIds(path).length - 1;
}

export type CategoryPlacementProblem = "cycle" | "too_deep";

/**
 * Why moving a category (whose subtree is `subtreeHeight` levels below it,
 * 0 for a leaf) under a parent at `parentDepth` would be refused, or null.
 * `parentDepth` is null for a move to the root. `parentIsInSubtree` is true
 * when the new parent is the category itself or one of its descendants.
 */
export function categoryPlacementProblem(input: {
  parentDepth: number | null;
  subtreeHeight: number;
  parentIsInSubtree: boolean;
}): CategoryPlacementProblem | null {
  if (input.parentIsInSubtree) return "cycle";
  const depth = input.parentDepth === null ? 0 : input.parentDepth + 1;
  return depth + input.subtreeHeight > CATEGORY_TREE_MAX_DEPTH ? "too_deep" : null;
}
