// Printable report HTML: one self-contained A4 document (no scripts, no
// external assets) with the same headings and cells as the CSV export, for
// staff and agents to print or save as PDF. Every value is escaped.
import type { AnalyticsReportDefinition } from "@scalius/shared/analytics-reports";
import type { AnalyticsRange } from "@scalius/shared/analytics-period";
import type { OrderCsvArtifact } from "../../orders";
import { cellText, reportCsvHeaders, REPORT_CSV_MAX_BYTES, type PaymentMethodName, type ReportArtifactBuilder } from "./csv";
import type { ReportCell } from "./engine";

/** English report titles (the dashboard words them from its own catalogs). */
export const REPORT_TITLES_EN: Record<string, string> = {
  sales_over_time: "Sales over time",
  sales_by_product: "Sales by product",
  sales_by_variant: "Sales by variant",
  sales_by_category: "Sales by category",
  sales_by_brand: "Sales by brand",
  sales_by_collection: "Sales by collection",
  sales_by_discount: "Sales by discount",
  sales_by_channel: "Sales by channel",
  sales_by_payment_method: "Sales by payment method",
  sales_by_city: "Sales by city",
  sales_by_delivery_zone: "Sales by delivery zone",
  sales_by_location: "Sales by location",
  customers_top: "Top customers",
  customers_over_time: "New and returning customers",
  inventory_by_location: "Stock by location",
  inventory_on_hand: "Stock on hand",
  inventory_low_stock: "Low stock",
  inventory_sell_through: "Sell-through and days of cover",
  finance_payments: "Payments",
  finance_refunds: "Refunds",
  finance_cod: "Cash on delivery",
  finance_gift_cards: "Gift cards",
  taxes: "Taxes",
  delivery_performance: "Delivery performance",
  abandoned_checkouts: "Abandoned checkout recovery",
  profit_by_product: "Profit by product",
};

/** Room kept for the closing tags and a short note, so a capped document still closes. */
const FOOTER_RESERVE_BYTES = 1024;
const NOTE_MAX_CHARACTERS = 120;
const NUMERIC_TYPES = new Set(["money", "count", "number", "percent", "days"]);

function html(value: unknown): string {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

export function reportTitleEn(report: Pick<AnalyticsReportDefinition, "id">): string {
  return REPORT_TITLES_EN[report.id] ?? report.id.replaceAll("_", " ");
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
  maxBytes = REPORT_CSV_MAX_BYTES,
  paymentMethodName?: PaymentMethodName,
): ReportArtifactBuilder {
  if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0) {
    throw new RangeError("Report HTML byte limit must be a positive safe integer.");
  }
  const title = reportTitleEn(report);
  const period = heading.range
    ? `${heading.range.from} to ${heading.range.to}`
    : `Stock as of ${heading.today}`;
  const numeric = report.columns.map((column) => NUMERIC_TYPES.has(column.type));
  const cellClass = (index: number) => (numeric[index] ? ' class="n"' : "");
  const headers = reportCsvHeaders(report, currency.code);
  const head = [
    "<!DOCTYPE html>",
    '<html lang="en"><head><meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width,initial-scale=1">',
    `<title>${html(title)}</title>`,
    `<style>${STYLE}</style></head><body>`,
    `<h1>${html(title)}</h1>`,
    `<p class="meta">${html(period)} · Store time zone: ${html(heading.timeZone)} · Amounts in ${html(currency.code)}</p>`,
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
        ? "Total"
        : cellText(column, values[column.key] ?? null, currency.decimalPlaces, paymentMethodName);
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
