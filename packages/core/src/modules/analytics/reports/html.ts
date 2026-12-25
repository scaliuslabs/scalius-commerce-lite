// Printable report HTML: one self-contained A4 document (no scripts, no
// external assets) with the same headings and cells as the CSV export, for
// staff and agents to print or save as PDF. Every value is escaped.
import type { AnalyticsReportDefinition } from "@scalius/shared/analytics-reports";
import type { AnalyticsRange } from "@scalius/shared/analytics-period";
import { fillReportWords } from "@scalius/shared/analytics-report-words";
import { cellText, reportCsvHeaders, REPORT_CSV_MAX_BYTES, type ReportArtifactBuilder, type ReportExportWords } from "./csv";
import type { ReportCell } from "./engine";

/** Room kept for the closing tags and a short note, so a capped document still closes. */
const FOOTER_RESERVE_BYTES = 1024;
const NOTE_MAX_CHARACTERS = 240;
const NUMERIC_TYPES = new Set(["money", "count", "number", "percent", "days"]);

function html(value: unknown): string {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

const STYLE = [
  "@page{size:A4;margin:12mm}",
  "*{box-sizing:border-box}",
  "body{margin:0;padding:16px;color:#111;background:#fff;font:9.5pt/1.35 system-ui,-apple-system,\"Segoe UI\",Roboto,\"Noto Sans Bengali\",Arial,sans-serif}",
  "h1{margin:0 0 4px;font-size:15pt}",
  ".meta{margin:0 0 12px;color:#444}",
  "table{width:100%;border-collapse:collapse}",
  "thead{display:table-header-group}",
  "th,td{padding:4px 6px;border-bottom:1px solid #ddd;text-align:left;vertical-align:top;overflow-wrap:anywhere}",
  "th{background:#f2f2f2;font-weight:600}",
  ".n{text-align:right;font-variant-numeric:tabular-nums;white-space:nowrap}",
  "tr{break-inside:avoid;page-break-inside:avoid}",
  "tr.total td{font-weight:600;border-top:2px solid #111;border-bottom:0}",
  ".note{margin:12px 0 0;color:#444}",
  "@media print{body{padding:0}th{-webkit-print-color-adjust:exact;print-color-adjust:exact}}",
].join("");

export interface ReportHtmlHeading {
  range: AnalyticsRange | null;
  /** The store calendar's time zone the range is read in. */
  timeZone: string;
  /** The day a snapshot report was taken (store calendar). */
  today: string;
}

/** The printable document: title, range and time zone, the table, then one "Total" row. */
export function createReportHtmlBuilder(
  report: AnalyticsReportDefinition,
  currency: { code: string; decimalPlaces: number },
  heading: ReportHtmlHeading,
  exportWords: ReportExportWords,
  maxBytes = REPORT_CSV_MAX_BYTES,
): ReportArtifactBuilder {
  if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0) {
    throw new RangeError("Report HTML byte limit must be a positive safe integer.");
  }
  const { words, language } = exportWords;
  const title = words[`report.${report.id}` as keyof typeof words] ?? report.id;
  const period = heading.range
    ? fillReportWords(words["heading.range"], { ...heading.range })
    : fillReportWords(words["heading.snapshot"], { day: heading.today });
  const numeric = report.columns.map((column) => NUMERIC_TYPES.has(column.type));
  const cellClass = (index: number) => (numeric[index] ? ' class="n"' : "");
  const headers = reportCsvHeaders(report, currency.code, words);
  const head = [
    "<!DOCTYPE html>",
    `<html lang="${language}"><head><meta charset="utf-8">`,
    '<meta name="viewport" content="width=device-width,initial-scale=1">',
    `<title>${html(title)}</title>`,
    `<style>${STYLE}</style></head><body>`,
    `<h1>${html(title)}</h1>`,
    `<p class="meta">${html(period)} · ${html(fillReportWords(words["heading.meta"], { timeZone: heading.timeZone, currency: currency.code }))}</p>`,
    "<table><thead><tr>",
    headers.map((label, index) => `<th${cellClass(index)}>${html(label)}</th>`).join(""),
    "</tr></thead><tbody>",
  ].join("");

  const encoder = new TextEncoder();
  const headBytes = encoder.encode(head).byteLength;
  if (headBytes + FOOTER_RESERVE_BYTES > maxBytes) {
    throw new RangeError("Report HTML byte limit cannot contain its heading.");
  }
  const chunks: string[] = [head];
  let byteLength = headBytes;
  let rowCount = 0;
  let truncatedByBytes = false;

  const line = (values: Record<string, ReportCell>, total: boolean): boolean => {
    if (truncatedByBytes) return false;
    const cells = report.columns.map((column, index) => {
      const text = total && index === 0
        ? words.totalRow
        : cellText(column, values, currency.decimalPlaces, exportWords);
      return `<td${cellClass(index)}>${html(text)}</td>`;
    }).join("");
    const chunk = `\n<tr${total ? ' class="total"' : ""}>${cells}</tr>`;
    const chunkBytes = encoder.encode(chunk).byteLength;
    if (byteLength + chunkBytes + FOOTER_RESERVE_BYTES > maxBytes) {
      truncatedByBytes = true;
      return false;
    }
    chunks.push(chunk);
    byteLength += chunkBytes;
    rowCount += 1;
    return true;
  };

  return {
    append: (row) => line(row.values, false),
    appendTotals: (totals) => line(totals, true),
    finish(note) {
      const words = note ? [...note].slice(0, NOTE_MAX_CHARACTERS).join("") : "";
      const footer = `\n</tbody></table>${words ? `<p class="note">${html(words)}</p>` : ""}</body></html>\n`;
      const footerBytes = encoder.encode(footer).byteLength;
      return {
        chunks: [...chunks, footer],
        byteLength: byteLength + footerBytes,
        rowCount,
        truncatedByBytes,
      };
    },
  };
}
