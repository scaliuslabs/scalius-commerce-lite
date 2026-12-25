import { createContext, useContext } from "react";
import { downloadExport, type ExportResult } from "~/lib/download-export";
import { adminCalendarDateKey } from "~/lib/admin-time";
import type { OrdersQuery } from "~/lib/api-query-options/orders";

export type OrderExportScope = "page" | "all" | "selected";
export type OrderExportFormat = "summary" | "items";

/** The server's hard cap for one export of all matching orders. */
export const ORDER_EXPORT_MAX_ROWS = 5000;

/**
 * Export request: exact orders (the page or a selection, by id) or every order
 * matching the list's filters and search.
 */
export function buildOrderExportParams(input: {
  filters: Omit<OrdersQuery, "page" | "limit">;
  ids: readonly string[] | null;
  format: OrderExportFormat;
}): URLSearchParams {
  const params = new URLSearchParams();
  params.set("format", input.format);
  if (input.ids) {
    params.set("ids", input.ids.join(","));
    params.set("maxRows", String(input.ids.length));
    return params;
  }
  for (const [key, value] of Object.entries(input.filters)) {
    if (value !== undefined && value !== null && value !== "") params.set(key, String(value));
  }
  params.set("maxRows", String(ORDER_EXPORT_MAX_ROWS));
  return params;
}

/** Downloads the orders CSV. */
export function downloadOrderExport(params: URLSearchParams): Promise<ExportResult> {
  return downloadExport(`/api/v1/admin/orders/export?${params.toString()}`, `orders-${adminCalendarDateKey()}.csv`);
}

/** Lets the Orders page header's Export button open the list's export dialog. */
export const OrderExportContext = createContext<{ open: boolean; setOpen: (open: boolean) => void }>({
  open: false,
  setOpen: () => undefined,
});

export const useOrderExportDialog = () => useContext(OrderExportContext);

/**
 * The orders list tells its frame that no order exists yet: the frame then
 * draws the first-run card alone, without tabs or header actions (E1).
 */
export const OrdersFirstRunContext = createContext<(nothingYet: boolean) => void>(() => {});
