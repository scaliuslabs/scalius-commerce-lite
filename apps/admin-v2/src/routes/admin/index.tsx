import { lazy, Suspense, type ReactNode } from "react";
import { createFileRoute, Link } from "@tanstack/react-router";
import { useQuery } from "@tanstack/react-query";
import { CalendarClock, ChevronRight, Code2, CreditCard, ImageOff, Inbox, Link2, Menu, Package, TriangleAlert } from "lucide-react";
import { formatOrderNumber } from "~/lib/order-number";
import { unixToDate } from "@scalius/shared/timestamps";
import { Button } from "~/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "~/components/ui/card";
import { Badge } from "~/components/ui/badge";
import { Skeleton } from "~/components/ui/skeleton";
import { InlineError } from "~/components/admin/states/InlineError";
import { statusBadgeVariant } from "~/components/admin/orderview/status-badges";
import { orderMessages, orderStatusLabel } from "~/i18n/orders";
import { PageHeader } from "~/components/admin/resource/PageHeader";
import { AppHomeWidgets } from "~/components/admin/apps/ui/AppResourceCards";
import { useAppTexts } from "~/components/admin/apps/app-owner";
import { usePermissions } from "~/contexts/PermissionContext";
import { useOrderCurrency } from "~/hooks/use-order-currency";
import { canAccessAdminPath } from "~/lib/admin-access";
import { homeScriptsQueryOptions, homeSmsQueryOptions, scriptsWaitingForAnswer } from "~/lib/api-query-options/dashboard-home";
import { databaseSizeVars, roomUntilMonth } from "~/lib/database-room";
import { ADMIN_PERMISSIONS } from "~/lib/admin-permissions";
import { RouteErrorComponent } from "~/lib/route-error";
import { adminCalendarDateKey } from "~/lib/admin-time";
import {
  HOME_FEED_STALE_TIME_MS,
  dashboardActivityQueryOptions,
  dashboardSummaryQueryOptions,
  homeLowStockQueryOptions,
  homeOpenOrdersQueryOptions,
  homeOverdueInvoicesQueryOptions,
  homeMoneyToReturnQueryOptions,
  homeRefundsToResolveQueryOptions,
  homeDisputesQueryOptions,
  setupGuideQueryOptions,
} from "~/lib/api-query-options/dashboard-home";
import { currencySettingsQueryOptions } from "~/lib/api-query-options/currency";
import { countFeedGaps, feedDiagnosticsQueryOptions, navigationPlacementsQueryOptions } from "~/lib/api-query-options/online-store";
import { formatDateTime, formatNumber, useMessages } from "~/i18n";
import { homeMessages } from "~/i18n/home";
import { pageHead } from "~/i18n/page-titles";

/** The API counts products only online payment can pay for up to here ("1,000+"). */
const ONLINE_PAID_PRODUCT_COUNT_CAP = 1000;

export const Route = createFileRoute("/admin/")({
  // Every Home read starts here, in one round trip, rather than after the
  // page's code has loaded and rendered.
  loader: ({ context: { queryClient, permissions, isSuperAdmin } }) => {
    const canOpen = (to: string) => canAccessAdminPath(to, { permissions, isSuperAdmin });
    // Order counts and recent orders are order data: read only for a role that may see orders.
    const reads = homeReads(canOpen);
    if (reads.summary) void queryClient.prefetchQuery(dashboardSummaryQueryOptions());
    if (reads.activity) void queryClient.prefetchQuery(dashboardActivityQueryOptions());
    void queryClient.prefetchQuery(currencySettingsQueryOptions());
    void queryClient.prefetchQuery(setupGuideQueryOptions());
    // The sales strip's code downloads with the navigation, then starts its
    // read (a failed download shows in the strip itself).
    if (canOpen("/admin/analytics")) {
      import("~/components/admin/analytics/HomeAnalytics")
        .then(({ homeOverviewQuery }) => queryClient.prefetchQuery(homeOverviewQuery("last_30_days")))
        .catch(() => undefined);
    }
    if (canOpen("/admin/orders")) void queryClient.prefetchQuery(homeOpenOrdersQueryOptions());
    if (canOpen("/admin/inventory")) void queryClient.prefetchQuery(homeLowStockQueryOptions());
    if (canOpen("/admin/online-store/preferences")) void queryClient.prefetchQuery({ ...feedDiagnosticsQueryOptions(), staleTime: HOME_FEED_STALE_TIME_MS });
    if (canOpen("/admin/online-store/navigation")) void queryClient.prefetchQuery(navigationPlacementsQueryOptions());
  },
  head: () => pageHead("home"),
  errorComponent: RouteErrorComponent,
  component: HomePage,
});

/**
 * What Home reads for this role: the order summary (counts and recent orders)
 * only for a role that may see orders, and the daily counts only when the
 * sales strip (Analytics) does not already show them.
 */
function homeReads(canOpen: (to: string) => boolean): { summary: boolean; activity: boolean } {
  const orders = canOpen("/admin/orders");
  return { summary: orders, activity: orders && !canOpen("/admin/analytics") };
}

// The sales strip (its chart, tiles and copy) loads just after Home's own code;
// its read already started in the loader.
const HomeAnalytics = lazy(() => import("~/components/admin/analytics/HomeAnalytics").then((module) => ({ default: module.HomeAnalytics })));

// The setup guide's code loads after Home's first render; its read starts in
// the loader, and Home mounts it only while this staff member keeps it.
const SetupGuide = lazy(() => import("~/components/admin/onboarding/SetupGuide"));
// Its "Show setup guide" item is the way back once the guide is dismissed.
const HomeMoreActions = lazy(() => import("~/components/admin/onboarding/HomeMoreActions"));

/** The strip's own loading shape: the range buttons, then four tiles. */
function HomeAnalyticsSkeleton() {
  return (
    <div className="space-y-3" aria-busy="true">
      <Skeleton className="h-8 w-72 max-w-full" />
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        {["a", "b", "c", "d"].map((key) => <Skeleton key={key} className="h-28" />)}
      </div>
    </div>
  );
}



function HomePage() {
  const t = useMessages(homeMessages);
  const to = useMessages(orderMessages);
  const { fmtIn } = useOrderCurrency();
  const { permissions, isSuperAdmin } = usePermissions();
  const canOpen = (to: string) => canAccessAdminPath(to, { permissions, isSuperAdmin });
  const reads = homeReads(canOpen);
  const summary = useQuery({ ...dashboardSummaryQueryOptions(), enabled: reads.summary });
  const activity = useQuery({ ...dashboardActivityQueryOptions(), enabled: reads.activity });
  const openOrders = useQuery({ ...homeOpenOrdersQueryOptions(), enabled: canOpen("/admin/orders") });
  const overdueInvoices = useQuery({ ...homeOverdueInvoicesQueryOptions(), enabled: canOpen("/admin/orders") });
  const moneyToReturn = useQuery({ ...homeMoneyToReturnQueryOptions(), enabled: canOpen("/admin/orders") });
  const refundsToResolve = useQuery({ ...homeRefundsToResolveQueryOptions(), enabled: canOpen("/admin/orders") });
  const disputes = useQuery({ ...homeDisputesQueryOptions(), enabled: canOpen("/admin/orders") });
  const lowStock = useQuery({ ...homeLowStockQueryOptions(), enabled: canOpen("/admin/inventory") });
  // Store readiness (Shopify's Home tasks): products the product feed leaves
  // out for a fixable reason, and a storefront header without a menu.
  const feed = useQuery({
    ...feedDiagnosticsQueryOptions(),
    enabled: canOpen("/admin/online-store/preferences"),
    staleTime: HOME_FEED_STALE_TIME_MS,
  });
  const placements = useQuery({ ...navigationPlacementsQueryOptions(), enabled: canOpen("/admin/online-store/navigation") });
  // A chosen SMS gateway that cannot send (its app is not active, as after the
  // Bangladesh gateways moved into the Bangladesh pack): order texts and sign-in codes stop.
  const sms = useQuery({ ...homeSmsQueryOptions(), enabled: isSuperAdmin || permissions.has(ADMIN_PERMISSIONS.SETTINGS_GENERAL_VIEW) });
  // Custom code saved before the store asked what it is for waits for the visitor's permission now:
  // whoever can answer hears it here, not only on the tracking page.
  const scripts = useQuery({
    ...homeScriptsQueryOptions(),
    enabled: isSuperAdmin || (permissions.has(ADMIN_PERMISSIONS.ANALYTICS_VIEW) && permissions.has(ADMIN_PERMISSIONS.ANALYTICS_EDIT)),
  });
  const setupGuide = useQuery(setupGuideQueryOptions());

  // One failed read never blanks Home (polish bar R3): its own cards say so
  // with Retry, the setup guide, sales strip and to-dos still render.
  const summaryError = summary.isError ? (
    <InlineError title={t("loadFailed")} error={summary.error} onRetry={() => void summary.refetch()} />
  ) : null;
  const recentOrders = summary.data?.recentOrders;
  const month = summary.data?.stats.currentMonth;

  // Sales numbers come from Analytics (the same definitions); a role without
  // "View analytics" sees order counts only, and the API sends it no money.
  const sales = canOpen("/admin/analytics");
  const canSeeOrders = canOpen("/admin/orders");
  const today = (activity.data?.dailyActivityData ?? []).find((day) => day.date === adminCalendarDateKey());
  const openCount = openOrders.data?.pagination.total ?? 0;
  const overdueCount = overdueInvoices.data?.pagination.total ?? 0;
  const returnCount = moneyToReturn.data?.pagination.total ?? 0;
  const stuckRefundCount = refundsToResolve.data?.pagination.total ?? 0;
  const disputeCount = disputes.data?.awaitingResponse ?? 0;
  const disputeDue = disputes.data?.nextEvidenceDueAt ? formatDateTime(new Date(disputes.data.nextEvidenceDueAt), { dateStyle: "medium" }) : null;
  // Products to restock, with their SKUs (Home counts what its words say: products).
  const lowProducts = lowStock.data?.totals.products ?? 0;
  const lowSkus = lowStock.data?.totals.skus ?? 0;
  const { count: feedGaps, atLeast: feedGapsAtLeast } = countFeedGaps(feed.data);
  // Feed file links the platform added since the merchant last opened the list (Google and Meta need each one).
  const newFeedLinks = feed.data?.policy.productCatalogEnabled ? feed.data.newFeedLinks : 0;
  const needsHeaderMenu = placements.data !== undefined && !placements.data.some(({ placement, menuDeletedAt, publicationItemCount }) =>
    placement.surface === "header" && placement.isEnabled && !menuDeletedAt && (publicationItemCount ?? 0) > 0);
  const smsBlocked = Boolean(sms.data?.activeProvider) && sms.data?.activeProviderConfigured === false;
  const waitingScripts = scriptsWaitingForAnswer(scripts.data?.scripts ?? []);
  // Active digital products and gift cards a cash-on-delivery-only checkout can't take.
  const onlinePaymentBlocked = setupGuide.data?.onlinePayment?.blockedProducts ?? 0;
  // An active app keeping checkout from taking orders (a blocking function failing, or a cart rule
  // refusing every recent checkout): the store sells nothing until it is fixed.
  const refusingApps = setupGuide.data?.refusingApps ?? [];
  // Each app by its name in the dashboard's language (the apps list is read only when one refuses).
  const appText = useAppTexts(refusingApps.length > 0);
  // A D1 database refuses writes, orders included, at its size cap: warned from 70%, or half a year before it is full.
  const storage = setupGuide.data?.databaseStorage;
  const storageFilling = storage && storage.state !== "ok" ? storage : null;
  const caughtUp = openCount === 0 && overdueCount === 0 && returnCount === 0 && stuckRefundCount === 0 && disputeCount === 0 && lowProducts === 0 && feedGaps === 0 && newFeedLinks === 0 && !needsHeaderMenu && !smsBlocked && waitingScripts === 0 && onlinePaymentBlocked === 0 && refusingApps.length === 0 && !storageFilling;

  return (
    <div className="space-y-4 pb-8">
      <PageHeader
        title={t("home")}
        actions={setupGuide.data?.dismissed ? <Suspense fallback={null}><HomeMoreActions /></Suspense> : null}
      />
      {setupGuide.data && !setupGuide.data.dismissed ? (
        <Suspense fallback={null}>
          <SetupGuide guide={setupGuide.data} canOpen={canOpen} />
        </Suspense>
      ) : null}
      {sales ? (
        <Suspense fallback={<HomeAnalyticsSkeleton />}>
          <HomeAnalytics />
        </Suspense>
      ) : canSeeOrders ? (
        <>
          <div className="grid grid-cols-2 gap-3">
            <Metric label={t("ordersToday")} value={formatNumber(today?.orders ?? 0)} />
            {month ? <Metric label={t("ordersThisMonth")} value={formatNumber(month.orders ?? 0)} change={month.orderGrowth} /> : null}
          </div>
          {summaryError}
          <p className="text-body text-muted-foreground">{t("noSalesAccess")}</p>
        </>
      ) : null}

      {/* Cards keep their own height: a short to-do list doesn't stretch to the orders list. */}
      <div className="grid items-start gap-4 lg:grid-cols-3">
        {canSeeOrders ? (
          <Card className="min-w-0 lg:col-span-2">
            <CardHeader className="flex-row items-center justify-between">
              <CardTitle>{t("recentOrders")}</CardTitle>
              <Button variant="ghost" size="sm" asChild>
                <Link to="/admin/orders">{t("viewAll")}</Link>
              </Button>
            </CardHeader>
            <CardContent className="p-0">
              {summaryError && !recentOrders ? (
                <div className="px-4 pb-4">{summaryError}</div>
              ) : !recentOrders ? (
                <RecentOrdersSkeleton />
              ) : recentOrders.length === 0 ? (
                <p className="px-4 pb-4 text-body text-muted-foreground">{t("noOrders")}</p>
              ) : (
                <ul className="divide-y border-t">
                  {recentOrders.map((order) => {
                    const placed = unixToDate(order.createdAt);
                    return (
                      <li key={order.id}>
                        <Link
                          to="/admin/orders/$orderId"
                          params={{ orderId: order.id }}
                          className="flex min-h-11 items-center gap-3 px-4 py-2 text-body hover:bg-muted md:pointer-fine:min-h-10"
                        >
                          <span className="min-w-0 flex-1">
                            <span title={`${formatOrderNumber(order.orderNumber, order.id)} · ${order.customerName}`} className="block truncate font-medium">
                              {formatOrderNumber(order.orderNumber, order.id)} · {order.customerName}
                            </span>
                            {/* One line on a phone ("Sep 20, 10:55 PM"); the full date on hover. */}
                            <span className="block truncate text-muted-foreground" title={placed ? formatDateTime(placed, { dateStyle: "full", timeStyle: "short" }) : undefined}>
                              {placed ? formatDateTime(placed, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }) : null}
                            </span>
                          </span>
                          <Badge variant={statusBadgeVariant(order.status, "order")}>{orderStatusLabel(to, order.status)}</Badge>
                          <span className="tabular-nums">{fmtIn(order.totalAmount, order.currencyCode)}</span>
                        </Link>
                      </li>
                    );
                  })}
                </ul>
              )}
            </CardContent>
          </Card>
        ) : null}

        <Card>
          <CardHeader>
            <CardTitle>{t("toDo")}</CardTitle>
          </CardHeader>
          <CardContent className="space-y-1">
            {openCount > 0 ? (
              <TodoLink to="/admin/orders" search={{ view: "unfulfilled" }} icon={<Inbox className="h-4 w-4" />}>
                {openCount === 1 && !openOrders.data?.pagination.totalIsCapped
                  ? t("orderToFulfil")
                  // The count stops at the API's cap: "1,000+ orders to fulfil".
                  : t("ordersToFulfil", { count: openOrders.data?.pagination.totalIsCapped ? `${formatNumber(openCount)}+` : openCount })}
              </TodoLink>
            ) : null}
            {overdueCount > 0 ? (
              <TodoLink to="/admin/orders" search={{ view: "overdue" }} icon={<CalendarClock className="h-4 w-4" />}>
                {overdueCount === 1 && !overdueInvoices.data?.pagination.totalIsCapped
                  ? t("overdueInvoiceOne")
                  : t("overdueInvoices", { count: overdueInvoices.data?.pagination.totalIsCapped ? `${formatNumber(overdueCount)}+` : overdueCount })}
              </TodoLink>
            ) : null}
            {returnCount > 0 ? (
              <TodoLink to="/admin/orders" search={{ view: "money_to_return" }} icon={<TriangleAlert className="h-4 w-4" />}>
                {returnCount === 1 && !moneyToReturn.data?.pagination.totalIsCapped
                  ? t("moneyToReturnOne")
                  : t("moneyToReturn", { count: moneyToReturn.data?.pagination.totalIsCapped ? `${formatNumber(returnCount)}+` : returnCount })}
              </TodoLink>
            ) : null}
            {stuckRefundCount > 0 ? (
              <TodoLink to="/admin/orders" search={{ view: "refunds_to_resolve" }} icon={<TriangleAlert className="h-4 w-4" />}>
                {stuckRefundCount === 1 && !refundsToResolve.data?.pagination.totalIsCapped
                  ? t("refundsToResolveOne")
                  : t("refundsToResolve", { count: refundsToResolve.data?.pagination.totalIsCapped ? `${formatNumber(stuckRefundCount)}+` : stuckRefundCount })}
              </TodoLink>
            ) : null}
            {disputeCount > 0 ? (
              <TodoLink to="/admin/orders" search={{ view: "disputes" }} icon={<TriangleAlert className="h-4 w-4" />}>
                {disputeDue ? t("disputesAwaitingDue", { count: disputeCount, date: disputeDue }) : t("disputesAwaiting", { count: disputeCount })}
              </TodoLink>
            ) : null}
            {lowProducts > 0 ? (
              <TodoLink to="/admin/inventory" search={{ section: "alerts" }} icon={<Package className="h-4 w-4" />}>
                {lowSkus > lowProducts
                  ? t("lowStockSkus", { count: lowProducts, skus: lowSkus })
                  : lowProducts === 1 ? t("lowStockOne") : t("lowStock", { count: lowProducts })}
              </TodoLink>
            ) : null}
            {feedGaps > 0 ? (
              <TodoLink to="/admin/online-store/preferences" icon={<ImageOff className="h-4 w-4" />}>
                {feedGapsAtLeast ? t("notInFeedAtLeast", { count: feedGaps }) : feedGaps === 1 ? t("notInFeedOne") : t("notInFeed", { count: feedGaps })}
              </TodoLink>
            ) : null}
            {newFeedLinks > 0 ? (
              <TodoLink to="/admin/online-store/preferences" icon={<Link2 className="h-4 w-4" />}>
                {t("newFeedLinks", { count: newFeedLinks })}
              </TodoLink>
            ) : null}
            {needsHeaderMenu ? (
              <TodoLink to="/admin/online-store/navigation" icon={<Menu className="h-4 w-4" />}>
                {t("addHeaderMenu")}
              </TodoLink>
            ) : null}
            {onlinePaymentBlocked > 0 ? (
              <TodoLink to="/admin/settings/payments" icon={<CreditCard className="h-4 w-4" />}>
                {onlinePaymentBlocked >= ONLINE_PAID_PRODUCT_COUNT_CAP
                  ? t("onlinePaymentNeededMany", { count: `${formatNumber(ONLINE_PAID_PRODUCT_COUNT_CAP)}+` })
                  : t("onlinePaymentNeeded", { count: onlinePaymentBlocked })}
              </TodoLink>
            ) : null}
            {refusingApps.map((app) => (
              <TodoLink key={app.appId} to={`/admin/apps/${encodeURIComponent(app.appId)}`} icon={<TriangleAlert className="h-4 w-4" />}>
                {app.failing && app.point
                  ? t("appFailingCheckout", { app: appText(app.appId)?.name ?? app.name, point: app.point, time: formatDateTime(new Date(app.since), { dateStyle: "medium", timeStyle: "short" }) })
                  : app.reason
                    ? t("appRefusingCheckout", { app: appText(app.appId)?.name ?? app.name, reason: app.reason })
                    : t("appRefusingCheckoutNoReason", { app: appText(app.appId)?.name ?? app.name })}
              </TodoLink>
            ))}
            {smsBlocked ? (
              <TodoLink to="/admin/settings/notifications" icon={<TriangleAlert className="h-4 w-4" />}>
                {t("smsCannotSend", { reason: sms.data?.activeProviderError ?? "" })}
              </TodoLink>
            ) : null}
            {waitingScripts > 0 ? (
              <TodoLink to="/admin/settings/integrations" search={{ part: "tracking" }} icon={<Code2 className="h-4 w-4" />}>
                {t("scriptsWait", { count: waitingScripts })}
              </TodoLink>
            ) : null}
            {storageFilling ? (
              <TodoLink to="/admin/settings/advanced" icon={<TriangleAlert className="h-4 w-4" />}>
                {t(storageFilling.state === "critical" ? "databaseAlmostFull" : storageFilling.roomUntil ? "databaseRoomUntil" : "databaseFilling", {
                  month: storageFilling.roomUntil ? roomUntilMonth(storageFilling.roomUntil) : "",
                  percent: formatNumber(Math.floor((storageFilling.usedBytes / storageFilling.capBytes) * 100)),
                  ...databaseSizeVars(storageFilling),
                })}
              </TodoLink>
            ) : null}
            {caughtUp ? <p className="text-body text-muted-foreground">{t("allDone")}</p> : null}
          </CardContent>
        </Card>
      </div>

      {/* Active apps' widgets, each isolated and loaded once in view. */}
      <AppHomeWidgets />
    </div>
  );
}

/** Recent orders' rows before the summary arrives: the list's own row height. */
function RecentOrdersSkeleton() {
  return (
    <ul aria-busy="true" className="divide-y border-t">
      {[0, 1, 2, 3, 4].map((row) => (
        <li key={row} className="flex min-h-11 items-center gap-3 px-4 py-2 md:pointer-fine:min-h-10">
          <Skeleton className="h-4 flex-1" />
          <Skeleton className="h-4 w-16" />
        </li>
      ))}
    </ul>
  );
}

function Metric({ label, value, change }: { label: string; value: string; change?: number | null }) {
  const t = useMessages(homeMessages);
  return (
    <Card>
      <CardHeader className="space-y-1">
        <p className="text-body text-muted-foreground">{label}</p>
        {/* Big numbers (৳10,00,000+) shrink on narrow cards instead of spilling out. */}
        <p className="text-heading-lg font-semibold tabular-nums wrap-anywhere sm:text-heading-xl">{value}</p>
        {/* Compare only against a real baseline: no badge when last month had nothing. */}
        {typeof change === "number" ? (
          <p className="text-body text-muted-foreground">
            {t("vsLastMonth", { change: `${formatNumber(Math.round(change), { signDisplay: "exceptZero" })}%` })}
          </p>
        ) : null}
      </CardHeader>
    </Card>
  );
}

function TodoLink({ to, search, icon, children }: { to: string; search?: Record<string, string>; icon: ReactNode; children: ReactNode }) {
  return (
    <Link to={to} search={search as never} className="flex min-h-11 items-center gap-3 rounded-md px-2 text-body font-medium hover:bg-muted">
      {icon}
      <span className="flex-1">{children}</span>
      <ChevronRight className="h-4 w-4 text-muted-foreground" />
    </Link>
  );
}
