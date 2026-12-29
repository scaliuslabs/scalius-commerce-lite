import type { ReactNode } from "react";
import type { TreeRowLines } from "~/lib/tree-lines";

const LINE = "pointer-events-none absolute start-[calc(var(--tree-node,1.75rem)/2)] border-s border-input in-data-row-card:hidden in-data-tree-moving:hidden";

/**
 * A row's place in a tree, drawn as the navigation draws its open section: a
 * line leaves the middle of the parent's picture (`children`) and bends to each
 * of its rows, 28px further in per level. It stands at the start of a flex row
 * and reaches 8px out of it, over the row's padding, to meet the next row's
 * lines. A phone card, which stands apart from the next, keeps only the indent,
 * and a row being dragged (`data-tree-moving`) leaves its lines behind.
 *
 * `--tree-node` is the picture's size where it is not 28px, `--tree-reach` how
 * far before the row's own picture the line ends (4px).
 */
export function TreeNode({ lines, children }: { lines: TreeRowLines; children: ReactNode }) {
  return (
    <>
      {lines.open.map((runsOn, level) => (
        <span key={level} aria-hidden className="relative w-7 shrink-0 self-stretch in-data-row-card:w-4">
          {runsOn ? <span className={`${LINE} -inset-y-2`} /> : null}
          {level === lines.open.length - 1 ? <span className={`${LINE} -top-2 bottom-1/2 end-(--tree-reach,0.25rem) rounded-es-md border-b`} /> : null}
        </span>
      ))}
      <span className="relative flex shrink-0 items-center self-stretch">
        {children}
        {lines.hasChildren ? <span aria-hidden className={`${LINE} -bottom-2 top-[calc(50%+var(--tree-node,1.75rem)/2)]`} /> : null}
      </span>
    </>
  );
}
