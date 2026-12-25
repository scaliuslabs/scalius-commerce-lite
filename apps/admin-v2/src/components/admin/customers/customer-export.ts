// The customers CSV export. The
// request carries only a tag, a segment id, a channel or customer ids: never
// a search term, phone or e-mail.
import { downloadExport, type ExportResult } from "~/lib/download-export";
import { adminCalendarDateKey } from "~/lib/admin-time";
import type { CustomerChannel } from "./customer-list-search";

/** The server's cap for one export of a filter. */
export const CUSTOMER_EXPORT_MAX_ROWS = 10_000;
/** The server takes at most this many chosen ids in one export. */
export const CUSTOMER_EXPORT_MAX_IDS = 100;

export interface CustomerExportFilters {
  tag?: string;
  segmentId?: string;
  subscribed?: CustomerChannel | "any";
}

/** Exact customers (ids, at most 100) or every live customer matching the filters. */
export function buildCustomerExportParams(input: { filters: CustomerExportFilters; ids: readonly string[] | null }): URLSearchParams {
  const params = new URLSearchParams();
  if (input.ids) {
    if (input.ids.length === 0 || input.ids.length > CUSTOMER_EXPORT_MAX_IDS) {
      throw new RangeError(`Export 1 to ${CUSTOMER_EXPORT_MAX_IDS} chosen customers.`);
    }
    params.set("ids", input.ids.join(","));
    params.set("maxRows", String(input.ids.length));
    return params;
  }
  for (const key of ["tag", "segmentId", "subscribed"] as const) {
    const value = input.filters[key];
    if (value) params.set(key, value);
  }
  params.set("maxRows", String(CUSTOMER_EXPORT_MAX_ROWS));
  return params;
}

/** Downloads the customers CSV. */
export function downloadCustomerExport(params: URLSearchParams): Promise<ExportResult> {
  return downloadExport(`/api/v1/admin/customers/export?${params.toString()}`, `customers-${adminCalendarDateKey()}.csv`);
}
