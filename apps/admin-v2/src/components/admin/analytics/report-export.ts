// A report's CSV export. The request carries only the report id, dates and sort: never a
// customer name, phone or e-mail.
import { downloadExport, type ExportResult } from "~/lib/download-export";

export interface ReportExportParams {
  from?: string;
  to?: string;
  granularity?: string;
  sort?: string;
  direction?: "asc" | "desc";
}

function reportExportUrl(reportId: string, params: ReportExportParams): string {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value) search.set(key, value);
  }
  const query = search.toString();
  return `/api/v1/admin/reports/${encodeURIComponent(reportId)}/export${query ? `?${query}` : ""}`;
}

/** Downloads a report's CSV. */
export function downloadReportExport(reportId: string, params: ReportExportParams): Promise<ExportResult> {
  return downloadExport(reportExportUrl(reportId, params), `${reportId}.csv`);
}
