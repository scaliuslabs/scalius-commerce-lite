// Report CSV exports: the screen's headings and words (analytics-report-words)
// with the currency on money columns, decimal major units, and the shared
// spreadsheet-safe byte-capped artifact builder used by the order exports.
import { reportEnumWordKey, reportTokenWordKey, type AnalyticsReportWords } from "@scalius/shared/analytics-report-words";
import { fromMinor } from "@scalius/shared/money";
import { locationNameIn } from "@scalius/shared/seeded-location";
import type { AnalyticsColumn, AnalyticsReportDefinition } from "@scalius/shared/analytics-reports";
import { createCsvArtifactBuilder, type OrderCsvArtifact } from "../../orders";
import type { ReportCell, ReportRow } from "./engine";

export const REPORT_CSV_MAX_BYTES = 16 * 1024 * 1024;

/** A payment method the report has no words for (an app's): its provider's name. */
type PaymentMethodName = ((id: string) => string) | undefined;

/** How an export is worded: the reader's language, and an app's payment methods by their provider's name. */
export interface ReportExportWords {
  language: string;
  words: AnalyticsReportWords;
  paymentMethodName?: PaymentMethodName;
}

/** One cell as the CSV holds it, for a computer: plain numbers, and the words the screen has. */
export function cellText(column: AnalyticsColumn, row: Readonly<Record<string, ReportCell>>, decimalPlaces: number, { language, words, paymentMethodName }: ReportExportWords): string | number {
  const value = row[column.key] ?? null;
  if (value === null) return "";
  switch (column.type) {
    case "money":
      return fromMinor(Number(value), decimalPlaces).toFixed(decimalPlaces);
    case "percent":
    case "days":
    case "number":
      return Math.round(Number(value) * 100) / 100;
    case "count":
      return Number(value);
    case "enum": {
      const key = reportEnumWordKey(column, String(value));
      if (key) return words[key];
      return column.enum === "paymentMethod" && paymentMethodName ? paymentMethodName(String(value)) : String(value);
    }
    default: {
      if (column.key === "location") return locationNameIn(String(value), language);
      const key = reportTokenWordKey(column.key, String(value), row);
      return key ? words[key] : String(value);
    }
  }
}

/** The screen's headings, with the unit a bare number in a file needs. */
export function reportCsvHeaders(report: AnalyticsReportDefinition, currencyCode: string, words: AnalyticsReportWords): string[] {
  return report.columns.map((column) => {
    const label = words[`column.${column.key}` as keyof AnalyticsReportWords] ?? column.key;
    return column.type === "money" ? `${label} (${currencyCode})` : column.type === "percent" ? `${label} (%)` : label;
  });
}

/** A byte-capped report file the export streams rows into (CSV or printable HTML). */
export interface ReportArtifactBuilder {
  append(row: ReportRow): boolean;
  appendTotals(totals: Record<string, ReportCell>): boolean;
  /** `notes` are what a reader must know of the numbers; a format without room for them (CSV) leaves them out. */
  finish(notes?: readonly string[]): OrderCsvArtifact;
}

export type ReportCsvBuilder = ReportArtifactBuilder;

/** Rows then one "Total" row (blank where a column doesn't add up). */
export function createReportCsvBuilder(
  report: AnalyticsReportDefinition,
  currency: { code: string; decimalPlaces: number },
  exportWords: ReportExportWords,
  maxBytes = REPORT_CSV_MAX_BYTES,
): ReportCsvBuilder {
  type Line = { values: Record<string, ReportCell>; total: boolean };
  const builder = createCsvArtifactBuilder<Line>(reportCsvHeaders(report, currency.code, exportWords.words), (line) => [
    report.columns.map((column, index) => {
      if (line.total && index === 0) return exportWords.words.totalRow;
      return cellText(column, line.values, currency.decimalPlaces, exportWords);
    }),
  ], maxBytes);
  return {
    append: (row) => builder.append({ values: row.values, total: false }),
    appendTotals: (totals) => builder.append({ values: totals, total: true }),
    finish: () => builder.finish(),
  };
}
