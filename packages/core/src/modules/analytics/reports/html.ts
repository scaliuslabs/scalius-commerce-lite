// A report on paper: one self-contained document (no script, nothing loaded but
// the store's logo) that Print opens and an agent may hand on. Every row and
// every column of it: wide reports lie sideways in smaller type, the headings
// stand on each page, and what was left out is said at the top.
import type { AnalyticsColumn, AnalyticsReportDefinition } from "@scalius/shared/analytics-reports";
import type { AnalyticsGranularity, AnalyticsRange } from "@scalius/shared/analytics-period";
import { fillReportWords } from "@scalius/shared/analytics-report-words";
import { fromMinor } from "@scalius/shared/money";
import { formatAmount, moneyLocale } from "@scalius/shared/money-format";
import { dateLocale, formatDateTime, formatNumber, numberLocale } from "@scalius/shared/locale-format";
import { letterheadHtml, PAPER_CSS, pageFootCss, paperLines, text, type Letterhead, type PaperLanguage } from "@scalius/shared/paper";
import { cellText, REPORT_CSV_MAX_BYTES, type ReportArtifactBuilder, type ReportExportWords } from "./csv";
import type { ReportCell } from "./engine";

/** Room kept for the head and the closing tags, so a capped document still closes and says that it was capped. */
const FRAME_RESERVE_BYTES = 16 * 1024;

/** What a report's paper says above its table. */
export interface ReportPaperHeading {
  letterhead: Letterhead;
  accent: string | null;
  range: AnalyticsRange | null;
  granularity: AnalyticsGranularity | null;
  sort: { key: string };
  timeZone: string;
  /** The store's country: its digits, dates and grouping. */
  country: string | null;
  /** The day a snapshot report was taken (store calendar). */
  today: string;
  printedAt: Date;
}

/** In mm: what a sheet of A4 leaves between its margins, what stands between two columns, and the least a name needs. */
const SHEETS = { upright: { page: "A4", width: 186, margin: "12mm 12mm 16mm" }, sideways: { page: "A4 landscape", width: 277, margin: "10mm 10mm 15mm" } } as const;
const COLUMN_GAP = 2.8;
const NAME_WIDTH = 26;
/** A digit's width and a point, as parts of the type's size and of a mm. */
const DIGIT_EM = 0.64;
const POINTS_PER_MM = 72 / 25.4;
const TYPE = { largest: 9.5, smallestUpright: 8.5, smallest: 5 } as const;

/**
 * The sheet and the type a table fits on whole, by the longest figure of each
 * column: upright while that reads well, else sideways. A figure never breaks
 * or runs off the paper; names take the width that is left and wrap.
 */
function pageOf(longestFigures: readonly number[], names: number): string {
  const sizeOn = ({ width }: (typeof SHEETS)[keyof typeof SHEETS]) =>
    (width - COLUMN_GAP * (longestFigures.length + names) - NAME_WIDTH * names) / (longestFigures.reduce((sum, length) => sum + length, 0) * DIGIT_EM || 1) * POINTS_PER_MM;
  const upright = sizeOn(SHEETS.upright) >= TYPE.smallestUpright;
  const sheet = upright ? SHEETS.upright : SHEETS.sideways;
  const size = Math.max(TYPE.smallest, Math.min(TYPE.largest, Math.floor(sizeOn(sheet) * 10) / 10));
  return `@page{size:${sheet.page};margin:${sheet.margin}}.report table{font-size:${size}pt}`;
}

const REPORT_CSS = `
.report .paper-head{align-items:flex-end}
.report-facts{margin:3mm 0;color:#444}
.report-notes{margin:0 0 3mm;font-weight:600}
.report th,.report td{padding:1.1mm 1.4mm}
.report th{font-size:.95em}
.report .date{white-space:nowrap}
.report tr.total td{border-top:.3mm solid #111;border-bottom:0;font-weight:700}
@media screen{.paper.report{max-width:297mm;margin:0 auto;padding:10mm}}
`;

/** The printable document: the store, the report, its days and how it is sorted, the table, then one "Total" row. */
export function createReportHtmlBuilder(
  report: AnalyticsReportDefinition,
  currency: { code: string; decimalPlaces: number },
  heading: ReportPaperHeading,
  exportWords: ReportExportWords,
  maxBytes = REPORT_CSV_MAX_BYTES,
): ReportArtifactBuilder {
  if (!Number.isSafeInteger(maxBytes) || maxBytes <= FRAME_RESERVE_BYTES) {
    throw new RangeError("Report HTML byte limit cannot contain its heading.");
  }
  const { words } = exportWords;
  const language: PaperLanguage = exportWords.language === "bn" ? "bn" : "en";
  const numbers = numberLocale(language, heading.country);
  const moneyIn = moneyLocale(currency.code, language, heading.country);
  const day = (key: string, options: Intl.DateTimeFormatOptions = { dateStyle: "medium" }) =>
    formatDateTime(new Date(`${key}T12:00:00Z`), dateLocale(language, heading.country), { ...options, timeZone: "UTC" });
  const word = (key: string) => words[key as keyof typeof words] ?? key;

  /** A cell as the screen writes it: grouped digits, dates and the report's words; the currency stands above the table. */
  const cell = (column: AnalyticsColumn, values: Readonly<Record<string, ReportCell>>): string => {
    const value = values[column.key] ?? null;
    if (value === null || value === "") return column.type === "text" ? String(cellText(column, values, currency.decimalPlaces, exportWords)) : "—";
    switch (column.type) {
      case "money": return formatAmount(fromMinor(Number(value), currency.decimalPlaces), moneyIn, currency.decimalPlaces);
      case "count": return formatNumber(Number(value), numbers, { maximumFractionDigits: 0 });
      case "number": return formatNumber(Number(value), numbers, { maximumFractionDigits: 2 });
      case "percent": return `${formatNumber(Number(value), numbers, { maximumFractionDigits: 1 })}%`;
      case "days": return formatNumber(Number(value), numbers, { maximumFractionDigits: 1 });
      case "date": return day(String(value), heading.granularity === "month" && column.key === "period" ? { month: "short", year: "numeric" } : undefined);
      default: return String(cellText(column, values, currency.decimalPlaces, exportWords));
    }
  };
  const isFigure = (column: AnalyticsColumn) => column.type !== "text" && column.type !== "enum";
  const cellClass = (column: AnalyticsColumn) => !isFigure(column) ? "" : column.type === "date" ? ' class="date"' : ' class="num"';

  const title = word(`report.${report.id}`);
  const shop = { ...heading.letterhead, addressLine1: "", addressLine2: "", city: "", stateRegion: "", postalCode: "", country: "", phone: "", email: "" };
  const facts = [
    heading.range
      ? heading.range.from === heading.range.to ? day(heading.range.from) : fillReportWords(words["heading.range"], { from: day(heading.range.from), to: day(heading.range.to) })
      : fillReportWords(words["heading.snapshot"], { day: day(heading.today) }),
    heading.granularity ? words[`heading.by.${heading.granularity}`] : null,
    heading.sort.key === "period" ? null : fillReportWords(words["heading.sorted"], { column: word(`column.${heading.sort.key}`) }),
    report.columns.some((column) => column.type === "money") ? fillReportWords(words["heading.currency"], { currency: currency.code }) : null,
    fillReportWords(words["heading.timeZone"], { timeZone: heading.timeZone }),
  ].filter(Boolean).join(" · ");
  const printed = fillReportWords(words["heading.printed"], {
    at: formatDateTime(heading.printedAt, dateLocale(language, heading.country), { timeZone: heading.timeZone, dateStyle: "medium", timeStyle: "short" }),
  });
  const head = (notes: readonly string[]) => [
    `<!doctype html><html lang="${language}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">`,
    `<title>${text(title)}</title><style>body{margin:0;background:#fff}${PAPER_CSS}${REPORT_CSS}${pageOf(report.columns.flatMap((column, index) => isFigure(column) ? [longest[index]!] : []), report.columns.filter((column) => !isFigure(column)).length)}`,
    pageFootCss({ label: [heading.letterhead.companyName || heading.letterhead.legalName, title].filter(Boolean).join(" · "), language }),
    `</style></head><body><article class="paper report" lang="${language}">`,
    letterheadHtml(shop, { title, facts: paperLines([printed]), taxIdLabel: "TIN/BIN", language, digits: numbers, accent: heading.accent }),
    `<p class="report-facts">${text(facts)}</p>`,
    paperLines(notes, "report-notes"),
    `<table><thead><tr>${report.columns.map((column) => `<th${cellClass(column)}>${text(word(`column.${column.key}`))}</th>`).join("")}</tr></thead><tbody>`,
  ].join("");

  const encoder = new TextEncoder();
  const rows: string[] = [];
  /** The longest text of each column that may not break: a figure, a date, a word of its heading. */
  const longest = report.columns.map((column) => Math.max(...word(`column.${column.key}`).split(" ").map((part) => part.length)));
  let rowBytes = 0;
  let truncatedByBytes = false;
  let empty = true;
  const line = (cells: readonly string[], className = ""): boolean => {
    if (truncatedByBytes) return false;
    cells.forEach((value, index) => { longest[index] = Math.max(longest[index]!, value.length); });
    const row = `\n<tr${className}>${cells.map((value, index) => `<td${cellClass(report.columns[index]!)}>${text(value)}</td>`).join("")}</tr>`;
    const bytes = encoder.encode(row).byteLength;
    if (rowBytes + bytes + FRAME_RESERVE_BYTES > maxBytes) {
      truncatedByBytes = true;
      return false;
    }
    rows.push(row);
    rowBytes += bytes;
    return true;
  };

  return {
    append(row) {
      empty = false;
      return line(report.columns.map((column) => cell(column, row.values)));
    },
    // A column that does not add up has no total, and says nothing rather than a dash.
    appendTotals: (totals) => line(report.columns.map((column, index) => index === 0 ? words.totalRow : totals[column.key] == null ? "" : cell(column, totals)), ' class="total"'),
    finish(notes = []) {
      // A period with nothing in it says so, not a total of nothing.
      const body = empty ? [`<tr><td colspan="${report.columns.length}">${text(words["heading.empty"])}</td></tr>`] : rows;
      const chunks = [head(notes), ...body, "</tbody></table></article></body></html>\n"];
      return {
        chunks,
        byteLength: chunks.reduce((sum, chunk) => sum + encoder.encode(chunk).byteLength, 0),
        rowCount: rows.length,
        truncatedByBytes,
      };
    },
  };
}
