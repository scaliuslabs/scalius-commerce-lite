import { queryOptions } from "@tanstack/react-query";
import { scriptNeedsConsentType } from "@scalius/shared/tracking-consent";
import {
  getApiV1AdminAnalytics,
  getApiV1AdminDashboardActivity,
  getApiV1AdminDashboardHomeOrders,
  getApiV1AdminDashboardHomeSummary,
  getApiV1AdminDashboardSetupGuide,
  getApiV1AdminInventoryAlerts,
  getApiV1AdminSettingsSms,
} from "@scalius/api-client/sdk";
import { apiData } from "../api";
import { queryKeys } from "../query-keys";

const DASHBOARD_STALE_TIME_MS = 1000 * 60 * 2;

export const dashboardSummaryQueryOptions = () =>
  queryOptions({
    queryKey: queryKeys.dashboard.summary(),
    queryFn: () => apiData(getApiV1AdminDashboardHomeSummary()),
    staleTime: DASHBOARD_STALE_TIME_MS,
  });

export const dashboardActivityQueryOptions = () =>
  queryOptions({
    queryKey: queryKeys.dashboard.activity(),
    queryFn: () => apiData(getApiV1AdminDashboardActivity()),
    staleTime: DASHBOARD_STALE_TIME_MS,
  });

/**
 * Home's setup guide: which first steps are done (each read from the store's
 * data) and whether this staff member dismissed it. Read again on each visit
 * to Home, so a step done elsewhere is checked when they come back; the few
 * seconds only join the loader's read and the page's own into one.
 */
export const setupGuideQueryOptions = () =>
  queryOptions({
    queryKey: queryKeys.dashboard.setupGuide(),
    queryFn: () => apiData(getApiV1AdminDashboardSetupGuide()),
    staleTime: 3_000,
  });

/** Home's newest orders and the order work that waits: each count is its orders tab's total. */
export const homeOrdersQueryOptions = () =>
  queryOptions({
    queryKey: [...queryKeys.dashboard.all, "home", "orders"] as const,
    queryFn: () => apiData(getApiV1AdminDashboardHomeOrders()),
  });

export const homeLowStockQueryOptions = () =>
  queryOptions({
    queryKey: [...queryKeys.dashboard.all, "home", "low-stock"] as const,
    queryFn: () => apiData(getApiV1AdminInventoryAlerts({ query: { status: "active" } })),
  });

/** Home's store-readiness tasks can wait a few minutes between reads. */
export const HOME_FEED_STALE_TIME_MS = 5 * 60_000;

/**
 * The SMS gateway choice, for Home's to-do: a chosen gateway that cannot send
 * (its app is not active). The same key as Settings → Notifications, so a
 * save there refreshes Home.
 */
export const homeSmsQueryOptions = () =>
  queryOptions({
    queryKey: queryKeys.settings.sms(),
    queryFn: () => apiData(getApiV1AdminSettingsSms()),
    staleTime: DASHBOARD_STALE_TIME_MS,
  });

/** The merchant's own code that runs only for visitors who allow marketing, because nobody said what it is for. */
export function scriptsWaitingForAnswer(scripts: ReadonlyArray<{ type: string; isActive: boolean; consentType?: string | null }>): number {
  return scripts.filter((script) => script.isActive && scriptNeedsConsentType(script)).length;
}

const SCRIPTS = { page: 1, limit: 100, sort: "name", order: "asc", trashed: "false" } as const;

/** The store's tracking scripts, for Home's to-do. The same key as Settings → Tracking, so an answer there clears it. */
export const homeScriptsQueryOptions = () =>
  queryOptions({
    queryKey: queryKeys.analytics.list(SCRIPTS),
    queryFn: () => apiData(getApiV1AdminAnalytics({ query: SCRIPTS })),
    staleTime: DASHBOARD_STALE_TIME_MS,
  });
