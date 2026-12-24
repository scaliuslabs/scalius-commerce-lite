import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { INTENT_PREFETCH_MOUNT_GRACE_MS } from "~/lib/route-query-warming";
import {
  type ColumnDef,
  type PaginationState,
  type Row,
  type RowSelectionState,
  type SortingState,
  type Table,
  type TableRowData,
  type VisibilityState,
  serverTableFeatures,
  useTable,
} from "./table-config";
import {
  hashKey,
  useQuery,
  type UseQueryOptions,
} from "@tanstack/react-query";
import type { PageInfo } from "~/lib/list-helpers";

interface ServerTablePagination {
  total: number;
  page: number;
  limit: number;
  totalPages: number;
  /** `total` is a lower bound ("1,000+"). */
  totalIsCapped?: boolean;
  /** Zero-based index of the page's first row; null deeper than the API counts. */
  offset?: number | null;
}

const defaultPagination: ServerTablePagination = {
  total: 0,
  page: 1,
  limit: 20,
  totalPages: 0,
};


function shouldRefetchServerTableOnMount(query: {
  state: { dataUpdatedAt: number; isInvalidated: boolean };
  isStale: () => boolean;
}): false | "always" {
  if (
    query.state.isInvalidated ||
    query.state.dataUpdatedAt <= 0 ||
    query.isStale()
  ) {
    return "always";
  }

  return Date.now() - query.state.dataUpdatedAt > INTENT_PREFETCH_MOUNT_GRACE_MS
    ? "always"
    : false;
}

/** The previous rows may stand in for the next ones only within one row scope (`rowScope`). */
function keepRowsAcross(previousScope: unknown, nextScope: string | undefined): boolean {
  return (previousScope ?? undefined) === nextScope;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyQueryOptions = UseQueryOptions<any, any, any, any>;

export interface UseServerTableOptions<TData extends TableRowData> {
  columns: ColumnDef<TData, unknown>[];
  queryOptions: AnyQueryOptions;
  dataSelector: (raw: unknown) => {
    data: TData[];
    pagination: ServerTablePagination;
    /** Cursor-paged lists: where the list continues. */
    pageInfo?: PageInfo;
  };
  // URL state — read from Route.useSearch(), writes via callbacks
  currentPage: number;
  currentLimit: number;
  currentSort?: string;
  currentOrder?: "asc" | "desc";
  onPaginationChange: (page: number, limit: number) => void;
  /** `sort` is undefined for the list's default order. */
  onSortingChange: (sort: string | undefined, order: "asc" | "desc" | undefined) => void;
  /**
   * What the rows are, when a view changes it: a Trash or Archived view's rows
   * are not live records, and the columns and row actions follow the view.
   * While the next rows load, the rows on screen stay only if they belong to
   * the same scope; rows of another scope give way to the loading state, so
   * a live record is never shown, or acted on, as if it were in the trash.
   */
  rowScope?: string;
  // Options
  enableRowSelection?: boolean | ((row: Row<TData>) => boolean);
  enableSorting?: boolean;
  defaultPageSize?: number;
  initialColumnVisibility?: Record<string, boolean>;
}

export interface UseServerTableReturn<TData extends TableRowData> {
  table: Table<TData>;
  rawData: unknown;
  error: unknown;
  isError: boolean;
  isFetching: boolean;
  isLoading: boolean;
  refetch: () => Promise<unknown>;
  pagination: ServerTablePagination;
  /** Cursor-paged lists: where the list continues. */
  pageInfo: PageInfo | undefined;
  selectedRows: TData[];
  selectedIds: string[];
  clearSelection: () => void;
  deselectIds: (ids: readonly string[]) => void;
}

export function useServerTable<TData extends TableRowData>({
  columns,
  queryOptions: qOpts,
  dataSelector,
  currentPage,
  currentLimit,
  currentSort,
  currentOrder,
  onPaginationChange,
  onSortingChange,
  rowScope,
  enableRowSelection = true,
  enableSorting = true,
  defaultPageSize = 10,
  initialColumnVisibility = {},
}: UseServerTableOptions<TData>): UseServerTableReturn<TData> {
  // Show cached rows immediately. Suppress only the immediate duplicate after
  // an intent preload; ordinary route returns and invalidated rows still
  // revalidate even when their domain staleTime is relatively long.
  const {
    data: rawData,
    error,
    isError,
    isFetching,
    isLoading,
    refetch,
  } = useQuery({
    ...qOpts,
    meta: { ...qOpts.meta, rowScope },
    placeholderData: (previous: unknown, previousQuery?: { meta?: Record<string, unknown> }) =>
      keepRowsAcross(previousQuery?.meta?.rowScope, rowScope) ? previous : undefined,
    refetchOnMount: shouldRefetchServerTableOnMount,
  });

  // Extract typed data from API response
  const { data, pagination, pageInfo } = useMemo(() => {
    if (!rawData) return { data: [] as TData[], pagination: defaultPagination, pageInfo: undefined };
    return dataSelector(rawData);
  }, [rawData, dataSelector]);

  // Table state
  const [rowSelection, setRowSelection] = useState<RowSelectionState>({});
  const [columnVisibility, setColumnVisibility] = useState<VisibilityState>(initialColumnVisibility);
  const queryScopeHash = useMemo(() => hashKey(qOpts.queryKey), [qOpts.queryKey]);
  const previousQueryScopeHash = useRef(queryScopeHash);
  const rowSelectionForCurrentScope =
    previousQueryScopeHash.current === queryScopeHash ? rowSelection : {};

  useEffect(() => {
    if (previousQueryScopeHash.current === queryScopeHash) return;
    previousQueryScopeHash.current = queryScopeHash;
    setRowSelection({});
  }, [queryScopeHash]);

  // Map URL params to TanStack Table state
  const paginationState: PaginationState = {
    pageIndex: (currentPage || 1) - 1,
    pageSize: currentLimit || defaultPageSize,
  };

  const sortingState: SortingState = currentSort
    ? [{ id: currentSort, desc: currentOrder === "desc" }]
    : [];

  const table = useTable({
    features: serverTableFeatures,
    data,
    columns,
    // Server-side modes
    manualPagination: true,
    manualSorting: true,
    // State
    state: {
      pagination: paginationState,
      sorting: sortingState,
      rowSelection: rowSelectionForCurrentScope,
      columnVisibility,
    },
    // Page count from server
    pageCount: pagination.totalPages || -1,
    rowCount: pagination.total,
    // Handlers → URL params via callbacks
    onPaginationChange: (updater) => {
      const next =
        typeof updater === "function" ? updater(paginationState) : updater;
      onPaginationChange(next.pageIndex + 1, next.pageSize);
    },
    onSortingChange: (updater) => {
      const next =
        typeof updater === "function" ? updater(sortingState) : updater;
      const col = next[0];
      onSortingChange(col?.id, col ? (col.desc ? "desc" : "asc") : undefined);
    },
    onRowSelectionChange: setRowSelection,
    onColumnVisibilityChange: setColumnVisibility,
    // Feature options
    enableRowSelection,
    enableSorting,
    getRowId: (row) => (row as { id: string }).id,
  });

  // Derived
  const selectedRows = table.getSelectedRowModel().rows.map((r) => r.original);
  const selectedIds = selectedRows.map((r) => (r as { id: string }).id);
  const clearSelection = useCallback(() => setRowSelection({}), []);
  const deselectIds = useCallback((ids: readonly string[]) => {
    if (ids.length === 0) return;
    const idSet = new Set(ids);
    setRowSelection((prev) => {
      let changed = false;
      const next: RowSelectionState = {};
      for (const [id, selected] of Object.entries(prev)) {
        if (idSet.has(id)) {
          changed = true;
          continue;
        }
        next[id] = selected;
      }
      return changed ? next : prev;
    });
  }, []);

  return {
    table,
    rawData,
    error,
    isError,
    isFetching,
    isLoading,
    refetch,
    pagination,
    pageInfo,
    selectedRows,
    selectedIds,
    clearSelection,
    deselectIds,
  };
}
