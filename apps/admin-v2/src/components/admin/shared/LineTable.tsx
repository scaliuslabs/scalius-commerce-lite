// A short table inside a page (a purchase order's products, a price list's, the store's languages):
// a table while its columns fit the card it stands in, a list of stacked rows where they don't.
import { type LocaleWidth, localeWidth, useElementWidth } from "~/hooks/use-fit";
import { useRef, type CSSProperties, type HTMLAttributes, type ReactNode, type RefObject } from "react";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "~/components/ui/table";
import { useIsMobile } from "~/hooks/use-mobile";

/** The narrowest a line's product or name reads well at, its padding included. */
export const LINE_NAME_WIDTH = 200;

export const LINE_NAME_CLAMP = "line-clamp-2";

/** The room a start-aligned column keeps from the numbers before it (T6), beside its own padding. */
const AFTER_NUMERIC_PX = 8;

export interface LineColumn<T> {
  key: string;
  head: ReactNode;
  cell: (line: T) => ReactNode;
  /** The widest content it usually holds, padding included. The first column takes what the others leave. */
  width: LocaleWidth;
  numeric?: boolean;
  /** Holds the row's controls: it stays in view should the table scroll. */
  actions?: boolean;
  /** Starts at the top of a row whose fields differ in height. */
  top?: boolean;
}

/**
 * Whether a grid this wide fits the element. Its own width decides, never the
 * window's: a card beside a side column is half a window. The window only
 * stands in until the element is measured.
 */
export function useFitsGrid(ref: RefObject<HTMLElement | null>, needed: number): boolean {
  const width = useElementWidth(ref);
  const isMobile = useIsMobile();
  return width > 0 ? width >= needed : !isMobile;
}

/**
 * A name that is a link: 44px to press on a phone and 24px with a mouse, over
 * the lines around it rather than pushing them apart. The clamp goes on the
 * words inside (`LINE_NAME_CLAMP`): on the link the padding would show a third
 * line, and around it a clamp can't cut a link, which is a box of its own here.
 */
export const LINE_NAME_LINK = "-my-3 block py-3 hover:underline sm:pointer-fine:-my-0.5 sm:pointer-fine:py-0.5";
/** A "…" button at the end of a line of words: it lies over the lines around it, its dots on the card's edge. */
export const LINE_MENU_BUTTON = "-my-3 -me-3.5 sm:pointer-fine:-my-1 sm:pointer-fine:-me-1.5";

/**
 * What a line is: its name in two lines, its option in one, its code in two (a
 * code's end is what tells its variants apart, so it wraps before it is cut).
 * `link` puts the name in its link.
 */
export function LineName({ name, detail, code, link }: {
  name: string;
  detail?: string | null;
  code: string;
  link?: (name: ReactNode) => ReactNode;
}) {
  const words = <span className={LINE_NAME_CLAMP}>{name}</span>;
  return (
    <span className="block min-w-0 space-y-0.5">
      <span className="block break-words font-medium" title={name}>{link ? link(words) : words}</span>
      {detail ? <span className="block truncate text-muted-foreground" title={detail}>{detail}</span> : null}
      <span className="line-clamp-2 font-mono wrap-anywhere text-muted-foreground" title={code}><bdi dir="ltr">{code}</bdi></span>
    </span>
  );
}

/** Words keep their width beside a name that takes all there is; a number is as wide as it is. */
const wordsOf = ({ width }: Pick<LineColumn<never>, "width">) => ({ "data-words": "", style: { "--words-min": `${localeWidth(width)}px` } as CSSProperties });

/** `columns[0]` names the line; `stacked` is the same line where the columns don't fit. */
export function LineTable<T>({ lines, columns, stacked, rowKey, rowProps, fullBleed = false }: {
  lines: readonly T[];
  /** An absent column is one this staff member or record doesn't show. */
  columns: ReadonlyArray<LineColumn<T> | null>;
  stacked: (line: T) => ReactNode;
  rowKey: (line: T) => string;
  /** Marks the row for its page, such as the one a scan brings into view. */
  rowProps?: (line: T) => HTMLAttributes<HTMLElement> & Record<`data-${string}`, string>;
  /** The stacked row reaches the card's edges itself: it is one link. */
  fullBleed?: boolean;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const shown = columns.filter((column) => column !== null);
  const afterNumeric = (index: number) => Boolean(shown[index - 1]?.numeric) && !shown[index]!.numeric && !shown[index]!.actions;
  const fits = useFitsGrid(ref, shown.reduce((sum, column, index) => sum + localeWidth(column.width) + (afterNumeric(index) ? AFTER_NUMERIC_PX : 0), 0));
  const kindOf = ({ numeric, actions }: LineColumn<T>, index: number) => ({
    ...(index === 0 ? { "data-name": "" } : {}),
    ...(numeric ? { "data-numeric": "" } : {}),
    ...(afterNumeric(index) ? { "data-after-numeric": "" } : {}),
    ...(actions ? { "data-pin": "actions" } : {}),
  });
  return (
    <div ref={ref}>
      {fits ? (
        <Table>
          <TableHeader>
            <TableRow>
              {shown.map((column, index) => (
                <TableHead
                  key={column.key}
                  {...kindOf(column, index)}
                  {...(index > 0 && !column.numeric && !column.actions ? wordsOf(column) : {})}
                >
                  {column.actions ? <span className="sr-only">{column.head}</span> : column.head}
                </TableHead>
              ))}
            </TableRow>
          </TableHeader>
          <TableBody>
            {lines.map((line) => (
              // `relative`: a line's link may cover its whole row.
              <TableRow key={rowKey(line)} {...rowProps?.(line)} className="relative">
                {shown.map((column, index) => (
                  <TableCell key={column.key} {...kindOf(column, index)} className={column.top ? "py-2 align-top" : "py-2"}>{column.cell(line)}</TableCell>
                ))}
              </TableRow>
            ))}
          </TableBody>
        </Table>
      ) : (
        <ul data-slot="line-list" className="divide-y">
          {lines.map((line) => <li key={rowKey(line)} {...rowProps?.(line)} className={fullBleed ? undefined : "px-4 py-3"}>{stacked(line)}</li>)}
        </ul>
      )}
    </div>
  );
}
