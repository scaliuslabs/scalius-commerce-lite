// Words and numbers for analytics: bucket and range labels in store time,
// percentages, day counts, and report cells by column type (money through
// the store currency formatter, enums and unnamed rows through the catalog).
import { seededName } from "~/lib/seeded-names";
import type { AnalyticsGranularity, AnalyticsRange } from "@scalius/shared/analytics-period";
import type { AnalyticsColumn } from "@scalius/shared/analytics-reports";
import { reportEnumWordKey, reportTokenWordKey } from "@scalius/shared/analytics-report-words";
import { formatDateTime, formatNumber } from "~/i18n";
import type { AnalyticsMessageKey } from "~/i18n/analytics";
import { appPaymentMethodName } from "~/lib/app-payment-method";

type Translate = (key: AnalyticsMessageKey, vars?: Record<string, string | number>) => string;

/** A merchant day ("2026-08-05") as UTC noon written in UTC: that day in any store zone. */
function formatDayLabel(dateKey: string, options: Intl.DateTimeFormatOptions = { day: "numeric", month: "short" }): string {
  return formatDateTime(new Date(`${dateKey}T12:00:00Z`), { ...options, timeZone: "UTC" });
}

/** A bucket's label: "5 Aug", "Week of 2 Aug", "Aug 2026". */
export function formatBucketLabel(key: string, granularity: AnalyticsGranularity, withYear = false): string {
  if (granularity === "month") return formatDayLabel(key, { month: "short", year: "numeric" });
  const options: Intl.DateTimeFormatOptions = withYear
    ? { day: "numeric", month: "short", year: "numeric" }
    : { day: "numeric", month: "short" };
  return formatDayLabel(key, options);
}

/** "1–31 Aug 2026" style, as the locale words it. */
export function formatRangeLabel(range: AnalyticsRange): string {
  const sameDay = range.from === range.to;
  const sameYear = range.from.slice(0, 4) === range.to.slice(0, 4);
  const end = formatDayLabel(range.to, { day: "numeric", month: "short", year: "numeric" });
  if (sameDay) return end;
  const start = formatDayLabel(range.from, sameYear ? { day: "numeric", month: "short" } : { day: "numeric", month: "short", year: "numeric" });
  return `${start} – ${end}`;
}

export function formatPercent(value: number | null | undefined, digits = 1): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return "—";
  return `${formatNumber(value, { maximumFractionDigits: digits })}%`;
}

export function formatSignedPercent(value: number): string {
  return `${formatNumber(Math.abs(value), { maximumFractionDigits: Math.abs(value) < 10 ? 1 : 0 })}%`;
}

function formatCount(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return "—";
  return formatNumber(value, { maximumFractionDigits: 0 });
}

/**
 * A payment method as the overview and every report name it: the store's own
 * methods in words, an app's method (`<plugin id>:<provider id>`) as its
 * installed provider's name (else its provider id in words), never the
 * namespaced stored id. Any other code has no words here and shows as it is.
 */
export function analyticsPaymentMethodLabel(id: string, t: Translate, appNames?: ReadonlyMap<string, string>): string {
  const key = reportEnumWordKey({ key: "payment_method", type: "enum", enum: "paymentMethod" }, id);
  return key ? t(key) : appPaymentMethodName(id, appNames) ?? id;
}

export interface CellFormatContext {
  t: Translate;
  money: (value: number) => string;
  granularity: AnalyticsGranularity | null;
  /** Installed apps' payment provider names, by method id (`useAppPaymentMethodNames`). */
  paymentMethodNames?: ReadonlyMap<string, string>;
}

/** A report cell as text (the table and the totals row). */
export function formatReportCell(
  column: AnalyticsColumn,
  value: number | string | null | undefined,
  row: Record<string, unknown>,
  context: CellFormatContext,
): string {
  if (value === null || value === undefined) return "—";
  switch (column.type) {
    case "money":
      return context.money(Number(value));
    case "count":
      return formatCount(Number(value));
    case "number":
      return formatNumber(Number(value), { maximumFractionDigits: 2 });
    case "percent":
      return formatPercent(Number(value));
    case "days":
      return context.t("days", { count: formatNumber(Number(value), { maximumFractionDigits: 1 }) });
    case "date":
      return column.key === "period" && context.granularity
        ? formatBucketLabel(String(value), context.granularity, true)
        : formatDayLabel(String(value), { day: "numeric", month: "short", year: "numeric" });
    case "enum": {
      if (column.enum === "paymentMethod") return analyticsPaymentMethodLabel(String(value), context.t, context.paymentMethodNames);
      // A status an app added has no words here: show its code.
      const key = reportEnumWordKey(column, String(value));
      return key ? context.t(key) : String(value);
    }
    default: {
      if (column.key === "location") return seededName({ name: String(value) });
      const key = reportTokenWordKey(column.key, String(value), row);
      return key ? context.t(key) : String(value);
    }
  }
}

/** Numeric columns align right and use tabular figures. */
export function isNumericColumn(column: AnalyticsColumn): boolean {
  return column.type !== "text" && column.type !== "enum" && column.type !== "date";
}
