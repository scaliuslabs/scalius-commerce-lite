import { useElementWidth } from "~/hooks/use-element-width";
import {
  Suspense,
  useLayoutEffect,
  useRef,
  useState,
  type MouseEvent,
  type ComponentType,
  type ReactNode,
} from "react";
import {
  flexRender,
  type Column,
  type Row,
  type Table,
  type TableRowData,
} from "./table-config";
import { ACTIONS_COLUMN, SELECT_COLUMN, isPrimaryColumn, useColumnLayout } from "./column-layout";
import { ColumnLayoutContext, ColumnMenuContext, DataTableColumnMenu, columnLabel } from "./DataTableColumnMenu";
import { TableSortMenu } from "./DataTableSortMenu";
import {
  Table as UITable,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { useIsMobile } from "@/hooks/use-mobile";
import { cn } from "@scalius/shared/utils";
import { useMessages } from "~/i18n";
import { resourceMessages } from "~/i18n/resource";
import { DataTablePagination, type DataTableCursorPaging } from "./DataTablePagination";
import { DataTableRefetchBar } from "./DataTableRefetchBar";
import { isNumericColumn } from "./column-attributes";
import { DataTableBodyRow, DataTableHeadCell, rowClickHandler, type RowDensity } from "./DataTableBodyRow";
import { Link, useNavigate } from "@tanstack/react-router";
import { CardRowContext } from "./RowLink";
import { withDashboardBasePath } from "~/lib/dashboard-base-path";
import { lazy } from "~/lib/lazy";
import { DataTableInitialCards, DataTableInitialRows } from "./DataTableInitialLoading";
import { useRowDensity } from "./row-density";
import { useShownAfter } from "../states/loading-sign";
import type { SortableDataTableContentProps } from "./SortableDataTableContent";

// Only a failed read shows it: its own chunk, off the list's first render.
const ErrorState = lazy(() => import("~/components/admin/states/ErrorState").then((module) => ({ default: module.ErrorState })));

const SortableDataTableContent = lazy(async () => {
  const module = await import("./SortableDataTableContent");
  return {
    default: module.SortableDataTableContent as ComponentType<
      SortableDataTableContentProps<TableRowData>
    >,
  };
});

interface DataTableProps<TData extends TableRowData> {
  table: Table<TData>;
  isFetching: boolean;
  isLoading: boolean;
  toolbar?: ReactNode;
  /** Where the rows go when there are none: a `FilteredEmptyState` (E2). */
  emptyState?: ReactNode;
  error?: unknown;
  onRetry?: () => void;
  /** What the rows are, for the failed read's title: "orders" reads "Couldn't load orders". */
  what?: string;
  mobileCardRenderer?: (row: Row<TData>) => ReactNode;
  itemLabel?: string;
  pageSizeOptions?: readonly number[];
  className?: string;
  /**
   * Row height (T3). Left out, the table picks it: compact (40px) unless a
   * cell has two lines or a picture, then 52px (`row-density.ts`).
   */
  density?: RowDensity;
  /** Enable drag-and-drop row reordering. Rows must have an `id` field. */
  sortable?: boolean;
  /** Called after a drag-and-drop reorder with old and new index. */
  onReorder?: (oldIndex: number, newIndex: number) => void;
  /** Names a row for its reorder handle ("Reorder Eid picks"). */
  getRowLabel?: (row: TData) => string;
  /**
   * "card": one bordered card holding toolbar, rows and pagination.
   * "bare": no frame of its own, for a table placed inside the caller's card.
   */
  variant?: "default" | "card" | "bare";
  /** Opens a row from a click anywhere on it (not on its checkbox, links or menu). */
  getRowHref?: (row: TData) => string | undefined;
  /**
   * Names the list for the merchant's saved column choice and page size
   * (this browser only), e.g. "orders". Without it the choice lasts for the page.
   */
  layoutKey?: string;
  /** False for a short list that shows every row at once (no page footer). */
  paginate?: boolean;
  /**
   * Previous/Next by the API's cursors with an approximate count ("51–100 of
   * 1,000+") for a list too large to count; without it the footer pages by number.
   */
  cursorPaging?: DataTableCursorPaging;
  /** A list paged by number whose total is a lower bound ("1–20 of 1,000+"). */
  totalIsCapped?: boolean;
  /** What the list is sorted by when no sort is chosen (the sort menu's first choice); false for none. */
  defaultSortLabel?: string | false;
  /** A sort menu of the list's own (orders sort by fields that are not columns); default: the columns' sort. */
  sortMenu?: ReactNode;
  /**
   * Below this width of the table's own container the rows become phone
   * cards: a 768px tablet with the sidebar open leaves a table too narrow for
   * more than two columns.
   */
  cardLayoutBelow?: number;
}

/** The container width under which rows become cards, unless a list says otherwise. */
export const CARD_LAYOUT_BELOW = 640;

/**
 * The index table (Polaris IndexTable): columns that step aside by priority
 * as the width shrinks (the title and money never do), one row height per
 * density, a sticky header, the skeleton of a full page, a progress line on
 * refetch that keeps rows readable, phone cards and the one pager.
 * `ResourceListPage` puts it in a page with tabs, search, filters and bulk actions.
 */
export function DataTable<TData extends TableRowData>({
  table,
  isFetching,
  isLoading,
  toolbar,
  emptyState,
  error,
  onRetry,
  what,
  mobileCardRenderer,
  itemLabel,
  pageSizeOptions,
  className,
  density: rowDensity,
  sortable = false,
  onReorder,
  getRowLabel,
  variant = "default",
  getRowHref,
  layoutKey,
  paginate = true,
  cursorPaging,
  totalIsCapped,
  defaultSortLabel,
  sortMenu,
  cardLayoutBelow = CARD_LAYOUT_BELOW,
}: DataTableProps<TData>) {
  const t = useMessages(resourceMessages);
  const navigate = useNavigate();
  const openRow = (row: Row<TData>) => {
    const href = getRowHref?.(row.original);
    if (!href) return undefined;
    return (event: MouseEvent) => {
      if (event.metaKey || event.ctrlKey) window.open(withDashboardBasePath(href), "_blank", "noopener");
      else void navigate({ to: href });
    };
  };
  const isMobile = useIsMobile();
  const isCard = variant === "card";
  const rows = table.getRowModel().rows;
  const hasRows = rows.length > 0;
  const showError = Boolean(error) && !isLoading;
  const loadingFirst = isLoading && !hasRows && !showError;
  // L3: the skeleton shows only for a wait over 300ms, then for at least
  // 300ms; before that its rows hold their place unseen, so nothing moves.
  const skeletonShown = useShownAfter(loadingFirst);
  const showInitialLoading = loadingFirst || (skeletonShown && !showError);
  const pageSize = table.state.pagination.pageSize;
  // Columns in the merchant's order, minus those hidden by choice or to fit this width.
  const resultsRef = useRef<HTMLDivElement>(null);
  const width = useElementWidth(resultsRef);
  // Cards by the space the table really has, not the window; the window only
  // decides before the container is measured, so phones never flash a table.
  const cardLayout = width > 0 ? width < cardLayoutBelow : isMobile;
  // When the rendered cells still overflow the minimums' estimate, step aside
  // one more column at a time; sideways scrolling is the last resort.
  const [extraHidden, setExtraHidden] = useState({ width, count: 0 });
  const extra = extraHidden.width === width ? extraHidden.count : 0;
  const layout = useColumnLayout(table, layoutKey ?? null, width - (sortable ? 40 : 0), extra);
  useLayoutEffect(() => {
    const rendered = resultsRef.current?.querySelector("table");
    const frame = rendered?.parentElement;
    if (!rendered || !frame || !layout.canHideMore || width === 0) return;
    const measure = () => {
      if (rendered.scrollWidth > frame.clientWidth + 1) setExtraHidden({ width, count: extra + 1 });
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    // What a cell draws later (a tree's indents, the Bangla font) widens the table under the same rows.
    const observer = new ResizeObserver(measure);
    observer.observe(rendered);
    return () => observer.disconnect();
    // Again when the width, the columns shown or the rows change.
  }, [layout.canHideMore, layout.visible.length, width, extra, rows]);
  const columns = layout.visible;
  const visibleColumnCount = columns.length;
  const density = useRowDensity(resultsRef, {
    density: rowDensity,
    layoutKey,
    ready: hasRows && !showInitialLoading,
    rows,
    columns: columns.map((column) => column.id).join(" "),
    width,
  });
  const hasSelect = columns.some((column) => column.id === SELECT_COLUMN);
  const cellsOf = (row: Row<TData>) => {
    const byColumn = new Map(row.getAllCells().map((cell) => [cell.column.id, cell]));
    return columns.flatMap((column) => {
      const cell = byColumn.get(column.id);
      return cell ? [cell] : [];
    });
  };
  const selectable = cardLayout ? rows.filter((row) => row.getCanSelect()) : [];
  const menus = {
    selectPage: selectable.some((row) => !row.getIsSelected())
      ? { count: selectable.length, select: () => table.toggleAllPageRowsSelected(true) }
      : null,
    sortMenu: sortMenu ?? <TableSortMenu table={table} defaultLabel={defaultSortLabel} />,
    // Cards show the same fields whatever the columns, so they offer no column choice.
    columnMenu: cardLayout ? null : <DataTableColumnMenu table={table} layout={layout} />,
  };
  const headerLayout = { toggle: layout.toggle, isHiddenByChoice: layout.isHiddenByChoice };

  const renderErrorState = () => (
    <Suspense fallback={null}>
      <ErrorState layout="card" error={error} what={what} onRetry={onRetry} />
    </Suspense>
  );

  const skeletonRows = (includeDragColumn: boolean) => (
    <DataTableInitialRows
      columns={columns}
      rowCount={pageSize}
      density={density}
      hasSelect={hasSelect}
      includeDragColumn={includeDragColumn}
    />
  );

  const renderDesktopTable = (includeDragColumn = false) => (
    <UITable>
      <TableHeader>
        <TableRow>
          {includeDragColumn && <TableHead className="w-[40px]" />}
          {columns.map((column, index) => (
            <DataTableHeadCell
              key={column.id}
              column={column}
              previous={columns[index - 1]}
              hasSelect={hasSelect}
              holdWidth={!showError && !hasRows && !showInitialLoading}
            />
          ))}
        </TableRow>
      </TableHeader>
      <TableBody className={cn(showInitialLoading && !skeletonShown && "invisible")}>
        {showError ? (
          <TableRow still>
            <TableCell colSpan={visibleColumnCount + (includeDragColumn ? 1 : 0)}>
              {renderErrorState()}
            </TableCell>
          </TableRow>
        ) : showInitialLoading ? (
          skeletonRows(includeDragColumn)
        ) : hasRows ? (
          rows.map((row) => (
            <DataTableBodyRow
              key={row.id}
              cells={cellsOf(row)}
              density={density}
              isSelected={row.getIsSelected()}
              includeDragColumn={includeDragColumn}
              hasSelect={hasSelect}
              onOpen={openRow(row)}
            />
          ))
        ) : (
          <TableRow still>
            <TableCell colSpan={visibleColumnCount + (includeDragColumn ? 1 : 0)}>
              {emptyState}
            </TableCell>
          </TableRow>
        )}
      </TableBody>
    </UITable>
  );

  // Phones without a list-specific card: the title with the checkbox before
  // it and the row menu after, then one line of facts over the whole width, the
  // status first and then the columns flagged for the card (or the first number).
  const defaultMobileCard = (row: Row<TData>) => {
    const cells = row.getAllCells();
    const render = (cell: (typeof cells)[number]) => (
      <div key={cell.id} className="min-w-0 empty:hidden">{flexRender(cell.column.columnDef.cell, cell.getContext())}</div>
    );
    // A card has no headings, so a bare number brings its column's name.
    const renderFact = (cell: (typeof cells)[number]) => isNumericColumn(cell.column) && !cell.column.columnDef.meta?.named
      ? <div key={cell.id} className="flex min-w-0 gap-1"><span>{columnLabel(cell.column)}</span>{render(cell)}</div>
      : render(cell);
    const slot = (name: "primary" | "secondary" | "status") =>
      cells.filter((cell) => cell.column.columnDef.meta?.mobile === name);
    const primary = cells.filter((cell) => isPrimaryColumn(cell.column));
    const secondary = slot("secondary").length
      ? slot("secondary")
      : cells.filter((cell) => cell.column.columnDef.meta?.numeric || cell.column.columnDef.meta?.money).slice(0, 1);
    const select = cells.find((cell) => cell.column.id === SELECT_COLUMN);
    const actions = cells.find((cell) => cell.column.id === ACTIONS_COLUMN);
    const href = getRowHref?.(row.original);
    // The primary text links to the row (T14, C6: a 44px target). Secondary
    // destinations stay outside that link, so cards never nest anchors.
    const body = (
      <CardRowContext.Provider value={Boolean(href)}>
        {primary.map(render)}
      </CardRowContext.Provider>
    );
    const status = slot("status");
    return (
      <div data-row-card="" className={cn("grid gap-x-3 px-3 py-1", select ? "grid-cols-[auto_minmax(0,1fr)_auto]" : "grid-cols-[minmax(0,1fr)_auto]")}>
        {select ? <div className="flex h-11 items-center">{render(select)}</div> : null}
        {href ? (
          <Link
            to={href}
            className="flex min-h-11 min-w-0 flex-col justify-center gap-1 rounded-md py-1.5 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          >
            {body}
          </Link>
        ) : (
          <div className="flex min-h-11 min-w-0 flex-col justify-center gap-1 py-1.5 has-[button]:py-0">{body}</div>
        )}
        <div className="flex h-11 items-center">{actions ? render(actions) : null}</div>
        {status.length + secondary.length > 0 ? (
          // A link among the facts keeps its 44px without making its card taller than the others.
          <div data-card-facts="" className={cn("col-end-[-1] -mt-1 flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 pb-2 text-body text-muted-foreground [&_:is(a,button)]:over-note", select ? "col-start-2" : "col-start-1")}>
            {status.map(render)}
            {secondary.map(renderFact)}
          </div>
        ) : null}
      </div>
    );
  };
  const mobileCard = mobileCardRenderer ?? defaultMobileCard;

  return (
    <ColumnLayoutContext.Provider value={headerLayout}>
    <div data-slot="index-table" className={cn("max-sm:pb-(--index-bottom-bar)", isCard && "overflow-clip rounded-xl bg-card shadow-card", className)}>
      <ColumnMenuContext.Provider value={menus}>{toolbar}</ColumnMenuContext.Provider>

      <div
        ref={resultsRef}
        className={cn("relative", variant === "default" ? "rounded-md border" : "border-t")}
        aria-busy={showInitialLoading || (isFetching && !isLoading) || undefined}
        data-data-table-results=""
      >
        <span className="sr-only" role="status" aria-live="polite">
          {showInitialLoading && skeletonShown ? itemLabel ?? t("loading") : ""}
        </span>
        <DataTableRefetchBar busy={isFetching && !isLoading && !showError} />

        {cardLayout ? (
          <div className={cn("divide-y", showInitialLoading && !skeletonShown && "invisible")}>
            {showError ? (
              renderErrorState()
            ) : showInitialLoading ? (
              <DataTableInitialCards count={pageSize} />
            ) : hasRows ? (
              rows.map((row) => {
                const open = openRow(row);
                return (
                  <div key={row.id} onClick={rowClickHandler(open)} className={open ? "cursor-pointer" : undefined}>
                    {mobileCard(row)}
                  </div>
                );
              })
            ) : (
              emptyState
            )}
          </div>
        ) : showError || showInitialLoading || !sortable ? (
          renderDesktopTable(sortable && !showError)
        ) : (
          <Suspense fallback={renderDesktopTable(true)}>
            <SortableDataTableContent
              columns={columns as unknown as Column<TableRowData, unknown>[]}
              rows={rows as unknown as Row<TableRowData>[]}
              hasRows={hasRows}
              showInitialLoading={showInitialLoading}
              density={density}
              emptyState={emptyState}
              onReorder={onReorder}
              getRowLabel={getRowLabel as ((row: TableRowData) => string) | undefined}
            />
          </Suspense>
        )}
      </div>

      {!showError && paginate && !showInitialLoading && (
        <DataTablePagination
          table={table}
          pageSizeOptions={pageSizeOptions}
          cursorPaging={cursorPaging}
          totalIsCapped={totalIsCapped}
          layoutKey={layoutKey}
          busy={isFetching}
        />
      )}
    </div>
    </ColumnLayoutContext.Provider>
  );
}
