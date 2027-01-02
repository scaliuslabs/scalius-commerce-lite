// The analytics service the API calls: resolves a request's range and
// granularity, gates reports by access and capability, and runs pages and
// CSV exports. Validation errors are typed so the API maps them to 400/403/409.
import {
  analyticsInstantRange,
  analyticsPresetRange,
  analyticsToday,
  resolveAnalyticsGranularity,
  validateAnalyticsRange,
  type AnalyticsComparison,
  type AnalyticsGranularity,
  type AnalyticsRange,
} from "@scalius/shared/analytics-period";
import {
  ANALYTICS_REPORTS,
  ANALYTICS_REPORT_MAX_ROWS,
  analyticsReport,
  type AnalyticsReportDefinition,
  type AnalyticsReportId,
} from "@scalius/shared/analytics-reports";
import { analyticsReportWords, fillReportWords } from "@scalius/shared/analytics-report-words";
import { analyticsOrderFacts } from "@scalius/database/schema";
import { sql } from "drizzle-orm";
import { ForbiddenError, ValidationError } from "@scalius/core/errors";
import { num, runAnalyticsQuery, type AnalyticsContext } from "./context";
import { iterateReportRows, resolveReportSort, runReportPage, type ReportPage, type ReportSort } from "./engine";
import { REPORT_IMPLEMENTATIONS } from "./definitions";
import { getAnalyticsOverview, type AnalyticsOverview } from "./overview";
import { createReportCsvBuilder, type ReportArtifactBuilder } from "./csv";
import { createReportHtmlBuilder } from "./html";
import type { OrderCsvArtifact } from "../../orders";

/** What the caller may see beyond sales numbers. */
export interface AnalyticsAccess {
  /** "View customers": reports that name customers. */
  customers: boolean;
  /** "View product costs": reports built on unit costs (profit). */
  costs: boolean;
}

export type ReportUnavailableReason = "customer_access" | "cost_access";

export interface ReportCatalogEntry extends AnalyticsReportDefinition {
  available: boolean;
  unavailableReason: ReportUnavailableReason | null;
}

interface AnalyticsRangeQuery {
  from?: string | null;
  to?: string | null;
  granularity?: string | null;
}

/** A requested range, or the last 30 days of the store calendar. */
export function resolveAnalyticsRange(query: AnalyticsRangeQuery, timeZone: string, now: Date = new Date()): AnalyticsRange {
  if (!query.from && !query.to) return analyticsPresetRange("last_30_days", analyticsToday(timeZone, now));
  try {
    return validateAnalyticsRange({ from: query.from ?? query.to, to: query.to ?? query.from });
  } catch (error: unknown) {
    throw new ValidationError(error instanceof Error ? error.message : "Invalid date range.");
  }
}

async function unavailableReason(
  ctx: AnalyticsContext,
  report: AnalyticsReportDefinition,
  access: AnalyticsAccess,
): Promise<ReportUnavailableReason | null> {
  if (report.requiresCustomerAccess && !access.customers) return "customer_access";
  if (report.requiresCostAccess && !access.costs) return "cost_access";
  return null;
}

export async function listAnalyticsReports(ctx: AnalyticsContext, access: AnalyticsAccess): Promise<ReportCatalogEntry[]> {
  const entries: ReportCatalogEntry[] = [];
  for (const report of ANALYTICS_REPORTS) {
    const reason = await unavailableReason(ctx, report, access);
    entries.push({ ...report, available: reason === null, unavailableReason: reason });
  }
  return entries;
}

async function assertReportAvailable(ctx: AnalyticsContext, report: AnalyticsReportDefinition, access: AnalyticsAccess) {
  const reason = await unavailableReason(ctx, report, access);
  if (reason === "customer_access") {
    throw new ForbiddenError("This report names customers: it needs the View customers permission.");
  }
  if (reason === "cost_access") {
    throw new ForbiddenError("This report shows unit costs: it needs the View product costs permission.");
  }
}

export interface ReportRequest extends AnalyticsRangeQuery {
  sort?: string | null;
  direction?: string | null;
  page?: number;
  pageSize?: number;
}

function resolveReportParams(report: AnalyticsReportDefinition, query: ReportRequest, ctx: AnalyticsContext): {
  range: AnalyticsRange | null;
  granularity: AnalyticsGranularity | null;
  sort: Partial<ReportSort>;
} {
  const range = report.period === "range" ? resolveAnalyticsRange(query, ctx.timeZone, ctx.now) : null;
  return {
    range,
    granularity: report.granularity && range ? resolveAnalyticsGranularity(range, query.granularity) : null,
    sort: {
      key: query.sort ?? undefined,
      direction: query.direction === "asc" || query.direction === "desc" ? query.direction : undefined,
    },
  };
}

/**
 * How many orders of the range were placed in another shop currency: no
 * report adds them (a taka and a euro have no sum), so each says that they are
 * missing, as the overview does. Read from the index that starts with the
 * currency, below and above the store's own, so a store that never changed its
 * currency reads no row for it.
 */
async function readOtherCurrencyOrders(ctx: AnalyticsContext, range: AnalyticsRange | null): Promise<number> {
  if (!range) return 0;
  const { start, endExclusive } = analyticsInstantRange(range, ctx.timeZone);
  // `+ 0`: the period filters the few rows of other currencies, it never picks the index.
  const beside = (operator: "<" | ">") => sql`(select count(*) from ${analyticsOrderFacts} f
    where f.order_count = 1 and f.shop_currency ${sql.raw(operator)} ${ctx.currency.code}
      and f.created_at + 0 >= ${start} and f.created_at + 0 < ${endExclusive})`;
  const [row] = await runAnalyticsQuery("report:other_currency", () =>
    ctx.db.select({ orders: sql<number>`${beside("<")} + ${beside(">")}` }).from(sql`(select 1 as one) as single`));
  return num(row?.orders);
}

export async function getAnalyticsReportPage(
  ctx: AnalyticsContext,
  reportId: AnalyticsReportId,
  query: ReportRequest,
  access: AnalyticsAccess,
): Promise<ReportPage & { otherCurrencyOrders: number }> {
  const report = analyticsReport(reportId);
  await assertReportAvailable(ctx, report, access);
  const params = resolveReportParams(report, query, ctx);
  const [page, otherCurrencyOrders] = await Promise.all([
    runReportPage(ctx, reportId, REPORT_IMPLEMENTATIONS[reportId], {
      ...params,
      page: query.page ?? 1,
      pageSize: query.pageSize ?? 50,
    }),
    readOtherCurrencyOrders(ctx, params.range),
  ]);
  return { ...page, otherCurrencyOrders };
}

/** A report printed without its store's details names nobody. */
const NOBODY = { companyName: "", legalName: "", addressLine1: "", addressLine2: "", city: "", stateRegion: "", postalCode: "", country: "", phone: "", email: "", taxId: "", invoiceLogoUrl: "" };

/** What a report export writes: the spreadsheet CSV, or a printable HTML document. */
export type ReportExportFormat = "csv" | "html";

export interface ReportCsvExport {
  artifact: OrderCsvArtifact;
  format: ReportExportFormat;
  report: AnalyticsReportDefinition;
  range: AnalyticsRange | null;
  /** Rows the report has (the export holds at most {@link ANALYTICS_REPORT_MAX_ROWS}). */
  totalRows: number;
  truncatedBy: "none" | "rows" | "bytes";
  filename: string;
}

/** The whole report (up to 10,000 rows, 16 MB) as CSV with a totals row. */
export async function exportAnalyticsReportCsv(
  ctx: AnalyticsContext,
  reportId: AnalyticsReportId,
  query: ReportRequest,
  access: AnalyticsAccess,
): Promise<ReportCsvExport> {
  return exportAnalyticsReport(ctx, reportId, query, access, "csv");
}

/**
 * The whole report (up to 10,000 rows, 16 MB) with a totals row: as CSV, or as
 * a printable document (./html) with every row and column of it.
 */
export async function exportAnalyticsReport(
  ctx: AnalyticsContext,
  reportId: AnalyticsReportId,
  query: ReportRequest,
  access: AnalyticsAccess,
  format: ReportExportFormat,
): Promise<ReportCsvExport> {
  const report = analyticsReport(reportId);
  await assertReportAvailable(ctx, report, access);
  const params = resolveReportParams(report, query, ctx);
  const today = analyticsToday(ctx.timeZone, ctx.now);
  const exportWords = { ...analyticsReportWords(ctx.language), paymentMethodName: ctx.paymentMethodName };
  const { words } = exportWords;
  const otherCurrencyOrders = readOtherCurrencyOrders(ctx, params.range);
  const builder: ReportArtifactBuilder = format === "html"
    ? createReportHtmlBuilder(report, ctx.currency, {
        letterhead: ctx.letterhead?.business ?? { ...NOBODY },
        accent: ctx.letterhead?.accent ?? null,
        range: params.range,
        granularity: params.granularity,
        sort: resolveReportSort(report, params.sort),
        timeZone: ctx.timeZone,
        country: ctx.country,
        today,
        printedAt: ctx.now,
      }, exportWords)
    : createReportCsvBuilder(report, ctx.currency, exportWords);
  let notes: string[] = [];
  let totalRows = 0;
  let exported = 0;
  let totals: ReportPage["totals"] | null = null;
  let truncatedBy: ReportCsvExport["truncatedBy"] = "none";
  pages: for await (const page of iterateReportRows(ctx, reportId, REPORT_IMPLEMENTATIONS[reportId], params)) {
    totalRows = page.totalRows;
    totals = page.totals;
    notes = page.notes;
    for (const row of page.rows) {
      if (exported >= ANALYTICS_REPORT_MAX_ROWS) {
        truncatedBy = "rows";
        break pages;
      }
      if (!builder.append(row)) {
        truncatedBy = "bytes";
        break pages;
      }
      exported += 1;
    }
  }
  if (truncatedBy === "none" && totalRows > exported) truncatedBy = "rows";
  if (totals && truncatedBy !== "bytes" && report.columns.some((column) => column.summable)) {
    if (!builder.appendTotals(totals)) truncatedBy = "bytes";
  }
  const suffix = params.range ? `${params.range.from}_${params.range.to}` : today;
  const left = await otherCurrencyOrders;
  // What a reader of the paper must know: rows left out first, then what the screen says above its table.
  const said = [
    truncatedBy === "none" ? null : fillReportWords(words["heading.truncated"], { shown: exported, total: totalRows }),
    ...notes.map((note) => words[`note.${note}` as keyof typeof words] ?? null),
    left > 0 ? fillReportWords(words["heading.otherCurrency"], { count: left }) : null,
  ].filter((note): note is string => note !== null);
  return {
    artifact: builder.finish(said),
    format,
    report,
    range: params.range,
    totalRows,
    truncatedBy,
    filename: `${report.id.replaceAll("_", "-")}-${suffix}.${format}`,
  };
}

export interface OverviewRequest extends AnalyticsRangeQuery {
  comparison?: string | null;
}

export async function getAnalyticsOverviewForRequest(
  ctx: AnalyticsContext,
  query: OverviewRequest,
): Promise<AnalyticsOverview> {
  const range = resolveAnalyticsRange(query, ctx.timeZone, ctx.now);
  const comparison: AnalyticsComparison = query.comparison === "previous_year" || query.comparison === "none"
    ? query.comparison
    : "previous_period";
  return getAnalyticsOverview(ctx, {
    range,
    comparison,
    granularity: resolveAnalyticsGranularity(range, query.granularity),
  });
}
