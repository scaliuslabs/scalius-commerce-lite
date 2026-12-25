// The category tree's depth and where a category may go, without the template
// schemas (catalog-tree.ts): the category screens load no validator.

/** Deepest 0-based depth: a tree has at most four levels. */
export const CATEGORY_TREE_MAX_DEPTH = 3;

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
