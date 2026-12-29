import * as React from "react";

import { cn } from "@scalius/shared/utils";


/**
 * Polaris IndexTable density: subdued header row, 14px rows, tabular numbers.
 *
 * The header row is sticky. While the table fits its width, the wrapper does
 * not scroll, so the header sticks to the page's scroll container, just
 * under the top bar, as the page scrolls (Polaris). When the columns are
 * wider than the card, the wrapper scrolls both ways inside a viewport-high
 * box and the header sticks to that box, so horizontal scrolling never
 * breaks it. Ancestors between the table and the page must use
 * `overflow-clip`, never `overflow-hidden`, or sticky stops working.
 */
const Table = React.forwardRef<HTMLTableElement, React.HTMLAttributes<HTMLTableElement>>(({ className, ...props }, ref) => {
  const wrapperRef = React.useRef<HTMLDivElement>(null);
  const [scrolls, setScrolls] = React.useState(false);

  React.useLayoutEffect(() => {
    const wrapper = wrapperRef.current;
    const table = wrapper?.firstElementChild;
    if (!wrapper || !table || typeof ResizeObserver === "undefined") return;
    const measure = () => setScrolls(table.scrollWidth > wrapper.clientWidth + 1);
    const observer = new ResizeObserver(measure);
    observer.observe(wrapper);
    observer.observe(table);
    measure();
    return () => observer.disconnect();
  }, []);

  return (
    <div
      ref={wrapperRef}
      tabIndex={scrolls ? 0 : undefined}
      data-scrolls={scrolls || undefined}
      className="relative w-full data-[scrolls]:max-h-[calc(100svh-8rem)] data-[scrolls]:overflow-auto"
    >
      <table ref={ref} data-slot="table" className={cn("w-full caption-bottom text-body", className)} {...props} />
    </div>
  );
});
Table.displayName = "Table";

const TableHeader = React.forwardRef<HTMLTableSectionElement, React.HTMLAttributes<HTMLTableSectionElement>>(
  ({ className, ...props }, ref) => <thead ref={ref} className={cn("bg-muted [&_tr]:border-b", className)} {...props} />,
);
TableHeader.displayName = "TableHeader";

const TableBody = React.forwardRef<HTMLTableSectionElement, React.HTMLAttributes<HTMLTableSectionElement>>(
  ({ className, ...props }, ref) => <tbody ref={ref} className={cn("[&_tr:last-child]:border-0", className)} {...props} />,
);
TableBody.displayName = "TableBody";

/**
 * Row density (polish bar T3): "default" rows hold a two-line title or a
 * 40px thumbnail (52px in English), "compact" rows one line (40px). Every
 * row of a list has its density's height whatever its data, so rows never
 * jump; the height follows the language's line height (Bangla is taller).
 */
export type RowDensity = "default" | "compact";

/**
 * A list row: `density` fixes its height, `clickable` shows it opens on a
 * click, `still` keeps a row that is not a record (a skeleton, an empty or
 * error state) from lighting up on hover.
 */
const TableRow = React.forwardRef<
  HTMLTableRowElement,
  React.HTMLAttributes<HTMLTableRowElement> & { density?: RowDensity; clickable?: boolean; still?: boolean }
>(({ className, density, clickable, still, ...props }, ref) => (
  <tr
    ref={ref}
    data-density={density}
    data-clickable={clickable || undefined}
    data-still={still || undefined}
    className={cn(
      "group border-b data-[state=selected]:bg-accent data-[state=selected]:hover:bg-secondary",
      still ? null : "hover:bg-muted",
      clickable && "cursor-pointer",
      density === "compact" && "h-[calc(1lh+20px)]",
      density === "default" && "h-[calc(2lh+12px)]",
      className,
    )}
    {...props}
  />
));
TableRow.displayName = "TableRow";

/*
 * Column layout from the list table (`data-table/column-attributes.ts`):
 * - `data-numeric`: right aligned, tabular, never wrapped.
 * - `data-pin`: when the table scrolls sideways (the wrapper's `data-scrolls`),
 *   the checkbox and the title column after
 *   it (`columnAttributes` sets `--pin-min` on the checkbox and `--pin-start`
 *   on the title from `PINNED_SELECT_WIDTH`) stick left and the actions column right,
 *   each with a soft fade over the content passing under it. Body cells then
 *   take the row's background so nothing shows through.
 *   The row menu is 44px on touch: it reaches over its cell's padding, so the
 *   column is as wide as with a mouse and no other gives way for it.
 * - `data-capped` with `--column-max`: the cell's content is at most that
 *   wide, so a long name truncates instead of widening its column (an auto
 *   table never makes a column narrower than its widest unbreakable line).
 * - `data-after-numeric`: a start-aligned column right after an end-aligned
 *   number starts 20px in (32px from the numbers), so "৳1,250" never touches "Paid" (T6).
 *
 * The header sticks under `--index-sticky-top` (the list's sticky bulk bar
 * while rows are selected, else 0).
 */
const LAYOUT =
  "data-[capped]:*:max-w-(--column-max) data-[numeric]:whitespace-nowrap data-[numeric]:text-end data-[numeric]:tabular-nums data-[pin=actions]:w-px data-[pin=actions]:*:-mx-2 sm:pointer-fine:data-[pin=actions]:*:mx-0 data-[pin=actions]:whitespace-nowrap data-[pin=actions]:text-end data-[pin=primary]:min-w-(--primary-min) data-[pin=select]:min-w-(--pin-min) in-data-[scrolls]:data-[pin]:sticky data-[pin=select]:inset-s-0 data-[pin=primary]:inset-s-(--pin-start) data-[pin=actions]:inset-e-0 in-data-[scrolls]:data-[pin=primary]:before:pointer-events-none in-data-[scrolls]:data-[pin=primary]:before:absolute in-data-[scrolls]:data-[pin=primary]:before:inset-y-0 in-data-[scrolls]:data-[pin=primary]:before:-inset-e-3 in-data-[scrolls]:data-[pin=primary]:before:w-3 in-data-[scrolls]:data-[pin=primary]:before:bg-linear-to-r in-data-[scrolls]:data-[pin=primary]:before:from-foreground/10 in-data-[scrolls]:data-[pin=primary]:before:to-transparent in-data-[scrolls]:data-[pin=actions]:before:pointer-events-none in-data-[scrolls]:data-[pin=actions]:before:absolute in-data-[scrolls]:data-[pin=actions]:before:inset-y-0 in-data-[scrolls]:data-[pin=actions]:before:-inset-s-3 in-data-[scrolls]:data-[pin=actions]:before:w-3 in-data-[scrolls]:data-[pin=actions]:before:bg-linear-to-l in-data-[scrolls]:data-[pin=actions]:before:from-foreground/10 in-data-[scrolls]:data-[pin=actions]:before:to-transparent";

/** A start-aligned column after a numeric one starts 20px in (32px from the numbers, T6). */
const afterNumeric = (props: object) => ("data-after-numeric" in props ? "ps-5" : null);

const TableHead = React.forwardRef<HTMLTableCellElement, React.ThHTMLAttributes<HTMLTableCellElement>>(
  ({ className, ...props }, ref) => (
    <th
      ref={ref}
      className={cn(
        // Sticky with its own 1px bottom rule: a collapsed `border-b` would scroll away.
        // eslint-disable-next-line no-restricted-syntax -- the ::after line is the sticky border
        "sticky top-[var(--index-sticky-top,0px)] z-10 h-9 whitespace-nowrap bg-muted px-3 text-start align-middle in-data-[scrolls]:top-0 text-caption font-medium text-muted-foreground after:pointer-events-none after:absolute after:inset-x-0 after:bottom-0 after:h-px after:bg-border has-[[role=checkbox]]:w-10 has-[[role=checkbox]]:pe-0 in-data-[scrolls]:data-[pin]:z-20",
        LAYOUT,
        className,
        // After className: the list kit's `px-1.5` padding would otherwise merge this away.
        afterNumeric(props),
      )}
      {...props}
    />
  ),
);
TableHead.displayName = "TableHead";

const TableCell = React.forwardRef<HTMLTableCellElement, React.TdHTMLAttributes<HTMLTableCellElement>>(
  ({ className, ...props }, ref) => (
    <td
      ref={ref}
      className={cn(
        "px-3 py-1.5 align-middle has-[[role=checkbox]]:pe-0 in-data-[scrolls]:data-[pin]:z-10 in-data-[scrolls]:data-[pin]:bg-card in-data-[scrolls]:data-[pin]:group-hover:bg-muted in-data-[scrolls]:data-[pin]:group-data-[state=selected]:bg-accent",
        LAYOUT,
        className,
        // After className: the list kit's `px-1.5` padding would otherwise merge this away.
        afterNumeric(props),
      )}
      {...props}
    />
  ),
);
TableCell.displayName = "TableCell";

export { Table, TableHeader, TableBody, TableHead, TableRow, TableCell };
