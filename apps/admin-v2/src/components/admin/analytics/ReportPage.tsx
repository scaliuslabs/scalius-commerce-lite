import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { hasAppPaymentMethod, useAppPaymentMethodNames } from "~/hooks/use-app-payment-method-names";
import { Download, Info, Printer } from "lucide-react";
import { toast } from "~/lib/toast";
import { cn } from "@scalius/shared/utils";
import { analyticsReport, ANALYTICS_REPORT_MAX_PAGE_SIZE, type AnalyticsColumn, type AnalyticsReportId } from "@scalius/shared/analytics-reports";
import type { AnalyticsGranularity } from "@scalius/shared/analytics-period";
import { Alert, AlertDescription } from "~/components/ui/alert";
import { Button } from "~/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "~/components/ui/card";
import { Skeleton } from "~/components/ui/skeleton";
import { PageHeader } from "~/components/admin/resource/PageHeader";
import { AdminApiResponseError } from "~/lib/admin-api-error";
import { useCurrency } from "~/hooks/use-currency";
import { useMessages } from "~/i18n";
import { analyticsMessages, type AnalyticsMessageKey } from "~/i18n/analytics";
import { analyticsReportQueryOptions } from "~/lib/api-query-options/analytics";
import { AnalyticsToolbar } from "./AnalyticsToolbar";
import { ReportTable } from "./ReportTable";
import { PERMISSIONS } from "@scalius/core/auth/rbac/permissions";
import { useHasPermission } from "~/contexts/PermissionContext";
import { downloadReportExport, printReport } from "./report-export";
import { formatBucketLabel, formatRangeLabel, formatReportCell } from "./analytics-format";
import { SalesTrendChart } from "./SalesTrendChart";
import type { AnalyticsSelection } from "./analytics-selection";

const REPORT_PAGE_SIZE = 50;

export interface ReportView {
  sort?: string;
  direction?: "asc" | "desc";
  page?: number;
}

/**
 * One report: its date range, the table sorted and paged by the server,
 * totals, Export (the whole report as CSV, up to 10,000 rows) and Print (the
 * whole report as a paper the server makes, `printReport`). A report by time
 * is read whole: a chart of every day, week or month over a table of those
 * that had something.
 */
export function ReportPage({
  reportId,
  selection,
  today,
  granularity,
  view,
  onChange,
  onView,
}: {
  reportId: AnalyticsReportId;
  selection: AnalyticsSelection;
  today: string;
  granularity: AnalyticsGranularity;
  view: ReportView;
  /** A new range or grouping (the page goes back to page 1). */
  onChange: (patch: Partial<AnalyticsSelection>) => void;
  onView: (view: ReportView) => void;
}) {
  const t = useMessages(analyticsMessages);
  const { fmt } = useCurrency();
  const definition = analyticsReport(reportId);
  const ranged = definition.period === "range";
  // A file or a paper that names buyers needs the right to take customers away.
  const canExportCustomers = useHasPermission(PERMISSIONS.CUSTOMERS_EXPORT);
  const mayTakeAway = canExportCustomers || !definition.requiresCustomerAccess;
  const [making, setMaking] = useState<"file" | "paper" | null>(null);
  const query = {
    ...(ranged ? { from: selection.from, to: selection.to } : {}),
    ...(definition.granularity ? { granularity } : {}),
    ...(view.sort ? { sort: view.sort } : {}),
    ...(view.direction ? { direction: view.direction } : {}),
    page: view.page ?? 1,
    pageSize: definition.granularity ? ANALYTICS_REPORT_MAX_PAGE_SIZE : REPORT_PAGE_SIZE,
  };
  const report = useQuery(analyticsReportQueryOptions(reportId, query));
  // A different report's last page is never shown in place of this one.
  const data = report.data?.report.id === reportId ? report.data : undefined;
  // App payment methods read as their installed provider's name, as on the overview.
  const methodColumns = (data?.report.columns ?? []).filter((column) => column.type === "enum" && column.enum === "paymentMethod");
  const paymentMethodNames = useAppPaymentMethodNames(hasAppPaymentMethod(
    methodColumns.flatMap((column) => (data?.rows ?? []).map((row) => String(row.values[column.key] ?? ""))),
  ));
  const title = t(`report.${reportId}` as AnalyticsMessageKey);

  // The report as it stands on the screen: its days, grouping and order.
  const shown = {
    ...(ranged ? { from: selection.from, to: selection.to } : {}),
    ...(definition.granularity ? { granularity } : {}),
    sort: data?.sort.key ?? view.sort,
    direction: data?.sort.direction ?? view.direction,
  };
  const exportCsv = async () => {
    setMaking("file");
    try {
      const result = await downloadReportExport(reportId, shown);
      if (result.limited && result.rowCount !== null) toast.success(t("exportLimited", { count: result.rowCount }));
      else toast.success(t("exported"));
    } catch {
      toast.error(t("exportFailed"));
    } finally {
      setMaking(null);
    }
  };
  const print = async () => {
    setMaking("paper");
    try {
      await printReport(reportId, shown);
    } catch {
      toast.error(t("printFailed"));
    } finally {
      setMaking(null);
    }
  };

  // Every day, week or month in its order, also those with nothing: a gap is seen.
  const chart = definition.columns.find((column) => column.key === definition.chart);
  const points = !chart || !data?.granularity ? [] : data.rows
    .map((row) => ({ key: String(row.values.period), current: Number(row.values[chart.key] ?? 0) }))
    .sort((left, right) => left.key.localeCompare(right.key))
    .map((point) => ({ ...point, label: formatBucketLabel(point.key, data.granularity!), previous: null, previousLabel: null }));

  const forbidden = report.error instanceof AdminApiResponseError && report.error.status === 403;

  return (
    <div className="space-y-4 pb-8">
      <PageHeader
        title={title}
        backTo="/admin/analytics/reports"
        meta={t(`report.${reportId}.description` as AnalyticsMessageKey)}
        actions={mayTakeAway ? (
          <Button variant="outline" onClick={() => void print()} loading={making === "paper"} disabled={!data}>
            <Printer className="size-4" aria-hidden />
            {t("print")}
          </Button>
        ) : null}
        primaryAction={!mayTakeAway ? null : (
          <Button onClick={() => void exportCsv()} loading={making === "file"} disabled={!data}>
            <Download className="size-4" aria-hidden />
            {t("export")}
          </Button>
        )}
      />
      {ranged ? (
        <AnalyticsToolbar
          selection={selection}
          today={today}
          granularity={granularity}
          showComparison={false}
          showGranularity={Boolean(definition.granularity)}
          onChange={onChange}
        />
      ) : (
        <p className="text-body text-muted-foreground">{t("snapshot")}</p>
      )}
      {data?.notes.map((note) => (
        <Alert key={note} variant="info">
          <Info className="size-4" aria-hidden />
          <AlertDescription>{t(`note.${note}` as AnalyticsMessageKey)}</AlertDescription>
        </Alert>
      ))}
      {data && data.otherCurrencyOrders > 0 ? (
        <Alert variant="info">
          <Info className="size-4" aria-hidden />
          <AlertDescription>{t("otherCurrency", { count: data.otherCurrencyOrders })}</AlertDescription>
        </Alert>
      ) : null}
      {report.isError && !data ? (
        <Card>
          <CardHeader className="flex-row items-center justify-between gap-3 space-y-0">
            <p className="text-body">
              {forbidden
                ? t(definition.requiresCostAccess ? "unavailable.cost_access" : "unavailable.customer_access")
                : t("loadFailed")}
            </p>
            {forbidden ? null : <Button variant="outline" size="sm" onClick={() => void report.refetch()}>{t("retry")}</Button>}
          </CardHeader>
        </Card>
      ) : !data ? (
        <Skeleton className="h-96" />
      ) : (
        <div className={cn("space-y-4", report.isFetching && "opacity-70")} aria-busy={report.isFetching}>
          {chart && points.length > 1 ? (
            <Card>
              <CardHeader><CardTitle>{t(`column.${chart.key}` as AnalyticsMessageKey)}</CardTitle></CardHeader>
              <CardContent>
                <SalesTrendChart
                  points={points}
                  format={(value) => formatReportCell(chart, value, {}, { t, money: fmt, granularity: null })}
                  label={`${t(`column.${chart.key}` as AnalyticsMessageKey)}, ${formatRangeLabel(selection)}`}
                  currentName={formatRangeLabel(selection)}
                  previousName={null}
                />
              </CardContent>
            </Card>
          ) : null}
          <ReportTable
            data={{ ...data, report: { ...data.report, columns: data.report.columns as AnalyticsColumn[] } }}
            money={fmt}
            onSort={(sort, direction) => onView({ sort, direction, page: 1 })}
            onPage={(page) => onView({ ...view, page })}
            paymentMethodNames={paymentMethodNames}
          />
        </div>
      )}
    </div>
  );
}
