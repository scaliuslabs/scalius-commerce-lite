import { getLocale } from "~/i18n";
import { withDashboardBasePath } from "~/lib/dashboard-base-path";

/** What an export wrote: `limited` when the server stopped at its cap, so the screen says so. */
export interface ExportResult {
  rowCount: number | null;
  limited: boolean;
}

/** A file the API writes (an export, a paper), worded in the dashboard's language as the screen is. */
export async function fetchExport(path: string, init: RequestInit = {}): Promise<Response> {
  const headers = new Headers(init.headers);
  headers.set("Accept-Language", getLocale());
  const response = await fetch(withDashboardBasePath(path), {
    credentials: "same-origin",
    cache: "no-store",
    ...init,
    headers,
  });
  if (!response.ok) throw new Error(`Export failed with ${response.status}`);
  return response;
}

/**
 * Downloads a file the API writes, under the server's name for it or
 * `fallbackName`: the one way every screen does, so none forgets to say that
 * rows were left out.
 */
export async function downloadExport(path: string, fallbackName: string, init: RequestInit = {}): Promise<ExportResult> {
  const response = await fetchExport(path, init);
  const url = URL.createObjectURL(await response.blob());
  const link = document.createElement("a");
  link.href = url;
  link.download = /filename="?([\w.-]+)"?/i.exec(response.headers.get("Content-Disposition") ?? "")?.[1] ?? fallbackName;
  document.body.appendChild(link);
  link.click();
  link.remove();
  URL.revokeObjectURL(url);
  const rowCount = response.headers.get("X-Export-Row-Count");
  return {
    rowCount: rowCount && Number.isFinite(Number(rowCount)) ? Number(rowCount) : null,
    limited: response.headers.get("X-Export-Limited") === "true",
  };
}
