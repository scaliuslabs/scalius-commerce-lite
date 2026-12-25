// src/modules/analytics/dashboard.service.ts
// Dashboard statistics and activity data queries.
// Extracted from src/lib/admin.ts.

import type { Database } from "@scalius/database/client";
import { orders } from "@scalius/database/schema";
import { sql, desc } from "drizzle-orm";
import { fromMinor } from "@scalius/shared/money";
import { DEFAULT_CURRENCY, getDecimalPlaces } from "@scalius/shared/currency";
import { commerceCalendarDateKey, shiftCommerceCalendarDateKey } from "@scalius/shared/commerce-time";
import { analyticsEpochDay, type AnalyticsRange } from "@scalius/shared/analytics-period";
import { createAnalyticsContext, num, type AnalyticsContext } from "./reports/context";
import { readCustomersByBucket } from "./reports/definitions";
import { salesOverTimeSql } from "./reports/sales-over-time-sql";
import { retryTransientD1 } from "../../utils/transient-d1";

const DASHBOARD_QUERY_RETRY_DELAYS_MS = [150, 350, 750] as const;

function getDashboardQueryErrorMessage(error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    return message.length > 240 ? `${message.slice(0, 237)}...` : message;
}

async function runDashboardQuery<T>(
    query: string,
    operation: () => Promise<T> | T,
): Promise<T> {
    const startedAt = Date.now();
    let lastAttempt = 0;

    try {
        const result = await retryTransientD1((attempt) => {
            lastAttempt = attempt;
            return operation();
        }, {
            delaysMs: DASHBOARD_QUERY_RETRY_DELAYS_MS,
            onRetry: (error, attempt, delayMs) => {
                console.warn("[dashboard-query]", {
                    event: "dashboard_query_retry",
                    query,
                    attempt: attempt + 1,
                    nextAttempt: attempt + 2,
                    delayMs,
                    error: getDashboardQueryErrorMessage(error),
                });
            },
        });

        console.log("[dashboard-query]", {
            event: "dashboard_query_completed",
            query,
            attempts: lastAttempt + 1,
            durationMs: Date.now() - startedAt,
        });

        return result;
    } catch (error) {
        console.error("[dashboard-query]", {
            event: "dashboard_query_failed",
            query,
            attempts: lastAttempt + 1,
            durationMs: Date.now() - startedAt,
            error: getDashboardQueryErrorMessage(error),
        });
        throw error;
    }
}

interface PeriodSales {
    /** Sales orders. */
    orders: number;
    /** Total sales in major units. */
    revenue: number;
}

const NO_SALES: PeriodSales = { orders: 0, revenue: 0 };

/**
 * Orders and revenue are the Analytics overview's sales orders and total
 * sales, read through the same primitive (sealed buckets, else the order
 * facts): in the store currency, net of refunds and returns, nothing for an
 * unfinished or cancelled order, and the gift cards sold left out (a
 * liability, not a sale). `granularity` buckets the merchant days from `from`
 * to `to` (inclusive date keys); the result maps each bucket's first day.
 */
async function readSales(
    ctx: AnalyticsContext,
    range: AnalyticsRange,
    granularity: "day" | "month",
): Promise<(firstDay: string) => PeriodSales> {
    const rows = await ctx.db.all<{ bucket: unknown; orders: unknown; total_sales: unknown }>(await salesOverTimeSql(ctx, range, granularity));
    const places = getDecimalPlaces(ctx.currency.code ?? DEFAULT_CURRENCY.code);
    const found = new Map(rows.map((row) => [num(row.bucket), { orders: num(row.orders), revenue: fromMinor(num(row.total_sales), places) }]));
    return (firstDay) => found.get(analyticsEpochDay(firstDay)) ?? NO_SALES;
}

function calculateGrowth(current: number, previous: number): number | null {
    if (previous === 0) return current === 0 ? 0 : null;

    return ((current - previous) / previous) * 100;
}

function getRecentOrdersQuery(db: Database, limit: number) {
    return db
        .select({
            id: orders.id,
            orderNumber: orders.orderNumber,
            customerName: orders.customerName,
            totalAmountMinor: orders.totalAmountMinor,
            currencyCode: orders.currencyCode,
            currencyDecimalPlaces: orders.currencyDecimalPlaces,
            status: orders.status,
            createdAt: orders.createdAt,
        })
        .from(orders)
        .where(sql`${orders.deletedAt} is null`)
        .orderBy(desc(orders.createdAt))
        .limit(limit);
}

/**
 * This month and the last one, and the newest orders. `recentOrderLimit` 0
 * skips the order feed (and its customer names) entirely.
 */
export async function getDashboardHomeSummary(db: Database, recentOrderLimit: number, timeZone: string, now: Date = new Date()) {
    const today = commerceCalendarDateKey(timeZone, now);
    const currentMonthKey = `${today.slice(0, 7)}-01`;
    const lastMonthKey = `${shiftCommerceCalendarDateKey(currentMonthKey, -1).slice(0, 7)}-01`;
    const [sales, recentOrders] = await runDashboardQuery("home_summary", () => Promise.all([
        createAnalyticsContext(db, timeZone, now).then((ctx) => readSales(ctx, { from: lastMonthKey, to: today }, "month")),
        recentOrderLimit > 0 ? getRecentOrdersQuery(db, recentOrderLimit) : [],
    ]));
    const currentMonth = sales(currentMonthKey);
    const lastMonth = sales(lastMonthKey);
    return {
        stats: {
            currentMonth: {
                ...currentMonth,
                orderGrowth: calculateGrowth(currentMonth.orders, lastMonth.orders),
                revenueGrowth: calculateGrowth(currentMonth.revenue, lastMonth.revenue),
            },
            lastMonth,
        },
        recentOrders: recentOrders.map(({ totalAmountMinor, currencyDecimalPlaces, ...order }) => ({
            ...order,
            totalAmount: fromMinor(totalAmountMinor, currencyDecimalPlaces),
        })),
    };
}

/** Orders, revenue and new customers of each of the last N store days (zero-filled), as Analytics counts them. */
export async function getDailyActivityData(db: Database, days: number, timeZone: string, now: Date = new Date()) {
    if (!Number.isInteger(days) || days < 1 || days > 90) {
        throw new RangeError("Dashboard activity days must be between 1 and 90.");
    }
    const to = commerceCalendarDateKey(timeZone, now);
    const range = { from: shiftCommerceCalendarDateKey(to, -(days - 1)), to };
    const [sales, customers] = await runDashboardQuery(`daily_activity_${days}d`, async () => {
        const ctx = await createAnalyticsContext(db, timeZone, now);
        return Promise.all([readSales(ctx, range, "day"), readCustomersByBucket(ctx, range, "day")]);
    });
    return Array.from({ length: days }, (_, index) => {
        const date = shiftCommerceCalendarDateKey(range.from, index);
        return { date, ...sales(date), newCustomers: customers.get(date)?.new_customers ?? 0 };
    });
}
