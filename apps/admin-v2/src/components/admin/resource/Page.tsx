import type { HTMLAttributes, ReactNode } from "react";
import { cn } from "@scalius/shared/utils";

/**
 * Page widths by kind (DESIGN.md S8, Polaris Page): lists use the full
 * width; a record's detail or form page the default width (main ⅔ and side ⅓
 * from 1024px); settings and one-card tasks are narrow.
 */
const PAGE_WIDTH = {
  index: "max-w-7xl",
  detail: "max-w-5xl",
  form: "max-w-5xl",
  settings: "max-w-3xl",
  task: "max-w-2xl",
} as const;

export type PageWidth = keyof typeof PAGE_WIDTH;

/** The page's column, centred at the width of its kind. */
export function Page({ width, className, ...props }: HTMLAttributes<HTMLDivElement> & { width: PageWidth }) {
  return <div data-page-width={width} className={cn("mx-auto w-full min-w-0", PAGE_WIDTH[width], className)} {...props} />;
}

/**
 * The side ⅓ of a form page's grid (P2). Beside the main column from 1024px;
 * narrower, its `first` card, the record's status, stands above the main cards
 * and the others follow them. A flex gap, not `space-y`: those margins would
 * stack on the grid's gap once the column is `contents`.
 */
export function SideColumn({ first, children }: { first: ReactNode; children?: ReactNode }) {
  return (
    <div data-slot="side-column" className="flex min-w-0 flex-col gap-4 max-lg:contents">
      <div className="min-w-0 max-lg:order-first">{first}</div>
      {children}
    </div>
  );
}
