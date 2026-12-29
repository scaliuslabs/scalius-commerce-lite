/** Where a row sits in the tree a list shows, and which lines run past it. */
export interface TreeRowLines {
  /** For each level down to the row's own: another row of that level follows, so its line runs on. */
  open: boolean[];
  /** A row of the next level follows directly: a line leaves this row downwards. */
  hasChildren: boolean;
  /** The row above it in the lines is its real parent (or it has none): its path adds nothing. */
  underParent: boolean;
}

/**
 * The lines of a tree of which a list shows only some rows (a page, a search,
 * one status), in tree order: each parent somewhere above its children. A row
 * whose parent is not on show hangs from its nearest ancestor that is, else it
 * stands at the start of the list, so no line ever leads to nothing.
 */
export function treeLines<T extends { id: string; parentId?: string | null }>(
  rows: readonly T[],
  parentOf: (id: string) => string | null | undefined,
): Map<string, TreeRowLines> {
  const levels = new Map<string, number>();
  const underParent = rows.map((row) => {
    const parent = row.parentId ?? null;
    const seen = new Set<string>();
    let above = parent;
    // The database refuses cycles; the guard only keeps a stale lookup from looping.
    while (above !== null && !levels.has(above) && !seen.has(above)) {
      seen.add(above);
      above = parentOf(above) ?? null;
    }
    levels.set(row.id, above !== null && levels.has(above) ? levels.get(above)! + 1 : 0);
    return parent === null || levels.has(parent);
  });
  const lines = new Map<string, TreeRowLines>();
  // From the last row up: `below[level]` tells whether that level goes on under the row at hand.
  const below: boolean[] = [];
  for (let index = rows.length - 1; index >= 0; index -= 1) {
    const { id } = rows[index]!;
    const level = levels.get(id)!;
    lines.set(id, {
      open: Array.from({ length: level }, (_, above) => below[above + 1] === true),
      hasChildren: below[level + 1] === true,
      underParent: underParent[index]!,
    });
    below.length = level;
    below[level] = true;
  }
  return lines;
}
