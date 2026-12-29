import { createElement, useState, type ComponentType, type ReactNode } from "react";

/**
 * Per-column hints. `mobile` places the cell in the automatic phone card:
 * "primary" (title line), "secondary" (muted second line) or "status" (right).
 * Columns without it are left out of the card.
 */
export interface ServerColumnMeta {
  mobile?: "primary" | "secondary" | "status";
  /** Money, counts and quantities: right-aligned with tabular figures. */
  numeric?: boolean;
  /**
   * A money column (the order total, a balance, a price): numeric, and never
   * stepped aside to fit the width, like the title column.
   */
  money?: boolean;
  /**
   * The number says itself what it counts ("12 products"). A phone card, which
   * has no headings, writes the column's name before every other number.
   */
  named?: boolean;
  /** The column's name in the column menu (needed when the header is not plain text). */
  label?: string;
  /**
   * The title column: always shown, never hidden by width, pinned left when
   * the table scrolls sideways. One per list.
   */
  primary?: boolean;
  /** Higher stays longer when the table runs out of width (default 50). */
  priority?: number;
  /**
   * Never stepped aside to fit the width (the orders list's Date): the
   * merchant can still hide it in the column menu.
   */
  keep?: boolean;
  /**
   * A stand-in for these columns (ids): the two lines of one cell, shown in
   * their place where that keeps a column of at least this one's `priority`
   * that would otherwise step aside (an order's date goes under its number, so
   * its payment stays). Stand-ins fold in the order the list gives them. It is
   * not in the column menu: it follows the columns it stands for.
   */
  combines?: readonly string[];
  /** Narrowest width (px) the column still reads well at (default 120). */
  minWidth?: number;
  /**
   * Widest the column grows (px). Free text (a customer's name) is cut with
   * an ellipsis there, with the whole value on hover, so one long value
   * never pushes the money and status columns out of the table.
   */
  maxWidth?: number;
}

// Rows are records of any shape; each list names its own.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type TableRowData = Record<string, any> | unknown[];

export interface PaginationState { pageIndex: number; pageSize: number }
export type SortingState = { id: string; desc: boolean }[];
export type RowSelectionState = Record<string, boolean>;

interface HeaderContext<TData extends TableRowData> { table: Table<TData>; column: Column<TData> }
export interface CellContext<TData extends TableRowData, TValue = unknown> extends HeaderContext<TData> {
  row: Row<TData>;
  cell: Cell<TData, TValue>;
  getValue: () => TValue;
}
// A header or cell is a component (it may use hooks) or, for a header, plain text.
type Template<TContext extends object> = ReactNode | ComponentType<TContext> | ((context: TContext) => ReactNode);

/** `id` defaults to the accessor key; a column with neither accessor cannot sort. */
export interface ColumnDef<TData extends TableRowData, TValue = unknown> {
  id?: string;
  accessorKey?: string;
  accessorFn?: (row: TData, index: number) => TValue;
  header?: Template<HeaderContext<TData>>;
  cell?: Template<CellContext<TData, TValue>>;
  enableSorting?: boolean;
  /** Pixels; a column without one takes its natural width. */
  size?: number;
  meta?: ServerColumnMeta;
}

export interface TableOptions<TData extends TableRowData> {
  data: TData[];
  columns: ColumnDef<TData, unknown>[];
  getRowId?: (row: TData, index: number) => string;
  /** State the caller keeps; what it leaves out has no value. */
  state?: { pagination?: PaginationState; sorting?: SortingState; rowSelection?: RowSelectionState };
  /** Pages in all; -1 when unknown. Default: from `rowCount`. */
  pageCount?: number;
  rowCount?: number;
  onPaginationChange?: (next: PaginationState) => void;
  onSortingChange?: (next: SortingState) => void;
  onRowSelectionChange?: (change: (current: RowSelectionState) => RowSelectionState) => void;
  enableRowSelection?: boolean | ((row: Row<TData>) => boolean);
  enableSorting?: boolean;
}

const FIRST_PAGE: PaginationState = { pageIndex: 0, pageSize: 10 };

/** One column of a table: its definition, and how the list sorts by it. */
export class Column<TData extends TableRowData, TValue = unknown> {
  readonly id: string;
  readonly columnDef: ColumnDef<TData, TValue>;
  constructor(readonly table: Table<TData>, definition: ColumnDef<TData, TValue>) {
    this.columnDef = { cell: ({ getValue }: CellContext<TData, TValue>) => String(getValue() ?? ""), ...definition };
    this.id = definition.id ?? definition.accessorKey ?? (typeof definition.header === "string" ? definition.header : "");
  }
  getCanSort(): boolean {
    const { accessorFn, accessorKey, enableSorting } = this.columnDef;
    return Boolean(accessorFn ?? accessorKey) && (enableSorting ?? true) && (this.table.options.enableSorting ?? true);
  }
  getIsSorted(): false | "asc" | "desc" {
    const sort = this.table.state.sorting.find((entry) => entry.id === this.id);
    return sort ? (sort.desc ? "desc" : "asc") : false;
  }
  toggleSorting(desc: boolean): void {
    this.table.setSorting([{ id: this.id, desc }]);
  }
}

export class Cell<TData extends TableRowData, TValue = unknown> {
  readonly id: string;
  constructor(readonly row: Row<TData>, readonly column: Column<TData, TValue>) {
    this.id = `${row.id}_${column.id}`;
  }
  getContext(): CellContext<TData, TValue> {
    const { row, column } = this;
    const { accessorFn, accessorKey } = column.columnDef;
    const getValue = () => (accessorFn ? accessorFn(row.original, row.index) : (row.original as Record<string, TValue>)[accessorKey ?? ""]!);
    return { table: row.table, row, column: column as Column<TData>, cell: this, getValue };
  }
}

export class Row<TData extends TableRowData> {
  #cells?: Cell<TData>[];
  constructor(readonly table: Table<TData>, readonly id: string, readonly index: number, readonly original: TData) {}
  /** The same cells for as long as the row holds, so an unchanged row does not render again. */
  getAllCells(): Cell<TData>[] {
    return (this.#cells ??= this.table.getAllLeafColumns().map((column) => new Cell(this, column)));
  }
  getIsSelected(): boolean {
    return this.table.state.rowSelection[this.id] === true;
  }
  getCanSelect(): boolean {
    const can = this.table.options.enableRowSelection ?? true;
    return typeof can === "function" ? can(this) : can;
  }
  /** The same function for as long as the row holds: a phone card that takes it is not drawn again for nothing. */
  readonly toggleSelected = (selected = !this.getIsSelected()): void => this.table.select([this], selected);
}

/**
 * One page of a list whose server pages, sorts and filters: its columns, its
 * rows, and which of them are selected. The instance lives as long as its
 * list, and its rows and columns as long as `data` and `columns` do, so rows
 * read the current selection when asked instead of being rebuilt for it.
 */
export class Table<TData extends TableRowData> {
  options!: TableOptions<TData>;
  state!: Required<NonNullable<TableOptions<TData>["state"]>>;
  #columns: Column<TData>[] = [];
  #rows: Row<TData>[] = [];

  update(options: TableOptions<TData>): this {
    const last = this.options as TableOptions<TData> | undefined;
    this.options = options;
    this.state = { pagination: FIRST_PAGE, sorting: [], rowSelection: {}, ...options.state };
    const sameColumns = last?.columns === options.columns;
    if (!sameColumns) this.#columns = options.columns.map((column) => new Column(this, column));
    if (!sameColumns || last?.data !== options.data) {
      this.#rows = options.data.map((row, index) => new Row(this, options.getRowId?.(row, index) ?? String(index), index, row));
    }
    return this;
  }

  getAllLeafColumns(): Column<TData>[] {
    return this.#columns;
  }
  getRowModel(): { rows: Row<TData>[] } {
    return { rows: this.#rows };
  }

  setSorting(sorting: SortingState): void {
    this.options.onSortingChange?.(sorting);
  }

  select(rows: Row<TData>[], selected: boolean): void {
    this.options.onRowSelectionChange?.((previous) => {
      const next = { ...previous };
      for (const row of rows) {
        if (!selected) delete next[row.id];
        else if (row.getCanSelect()) next[row.id] = true;
      }
      return next;
    });
  }
  getSelectedRows(): Row<TData>[] {
    return this.#rows.filter((row) => row.getIsSelected());
  }
  toggleAllPageRowsSelected(selected: boolean): void {
    this.select(this.#rows.filter((row) => row.getCanSelect()), selected);
  }
  getIsAllPageRowsSelected(): boolean {
    const selectable = this.#rows.filter((row) => row.getCanSelect());
    return selectable.length > 0 && selectable.every((row) => row.getIsSelected());
  }
  getIsSomePageRowsSelected(): boolean {
    return this.#rows.some((row) => row.getCanSelect() && row.getIsSelected());
  }

  getRowCount(): number {
    return this.options.rowCount ?? this.#rows.length;
  }
  getPageCount(): number {
    return this.options.pageCount ?? Math.ceil(this.getRowCount() / this.state.pagination.pageSize);
  }
  getCanPreviousPage(): boolean {
    return this.state.pagination.pageIndex > 0;
  }
  getCanNextPage(): boolean {
    const pages = this.getPageCount();
    return pages === -1 || this.state.pagination.pageIndex < pages - 1;
  }
  nextPage(): void {
    this.options.onPaginationChange?.({ ...this.state.pagination, pageIndex: this.state.pagination.pageIndex + 1 });
  }
  previousPage(): void {
    this.options.onPaginationChange?.({ ...this.state.pagination, pageIndex: Math.max(0, this.state.pagination.pageIndex - 1) });
  }
  /** Keeps the first row shown on the page shown. */
  setPageSize(pageSize: number): void {
    const { pagination } = this.state;
    this.options.onPaginationChange?.({ pageSize, pageIndex: Math.floor((pagination.pageIndex * pagination.pageSize) / pageSize) });
  }
}

export function useTable<TData extends TableRowData>(options: TableOptions<TData>): Table<TData> {
  const [table] = useState(() => new Table<TData>());
  return table.update(options);
}

/** Draws a column's header or cell: a component with its context, or the text itself. */
export function flexRender<TContext extends object>(template: Template<TContext>, context: TContext): ReactNode {
  return typeof template === "function" ? createElement(template as ComponentType<TContext>, context) : (template as ReactNode);
}
