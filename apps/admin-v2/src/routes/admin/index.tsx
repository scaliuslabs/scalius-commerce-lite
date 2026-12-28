import { Suspense, type ReactNode } from "react";
import { createFileRoute, lazyRouteComponent, Link } from "@tanstack/react-router";
import { useQuery } from "@tanstack/react-query";
import { CalendarClock, ChevronRight, Code2, CreditCard, ImageOff, Inbox, Link2, Menu, Package, TriangleAlert, Truck } from "lucide-react";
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
import { homeSmsQueryOptions } from "~/lib/api-query-options/dashboard-home";
import { databaseSizeVars, roomUntilMonth } from "~/lib/database-room";
import { SENDING_DIALOG } from "~/components/admin/settings/sending-dialogs";
import { ADMIN_PERMISSIONS } from "~/lib/admin-permissions";
import { RouteErrorComponent } from "~/lib/route-error";
import { adminCalendarDateKey } from "~/lib/admin-time";
import {
  HOME_FEED_STALE_TIME_MS,
  dashboardActivityQueryOptions,
  dashboardSummaryQueryOptions,
  homeLowStockQueryOptions,
  homeOrdersQueryOptions,
  setupGuideQueryOptions,
} from "~/lib/api-query-options/dashboard-home";
import { currencySettingsQueryOptions } from "~/lib/api-query-options/currency";
import { countFeedGaps, feedDiagnosticsQueryOptions, navigationPlacementsQueryOptions } from "~/lib/api-query-options/online-store";
import { formatDateTime, formatNumber, useMessages } from "~/i18n";
import { shownText } from "~/lib/erased-text";
import { homeMessages } from "~/i18n/home";
import { pageHead } from "~/i18n/page-titles";

/** The API counts products only online payment can pay for up to here ("1,000+"). */
const ONLINE_PAID_PRODUCT_COUNT_CAP = 1000;

export const Route = createFileRoute("/admin/")({
  // Every Home read starts here, in one round trip, rather than after the
  // page's code has loaded and rendered. All but the feed check: it looks
  // through 500 products, the database answers one question at a time, and
  // everything else on Home would wait behind it. It starts once Home is drawn.
  loader: async ({ context: { queryClient, permissions, isSuperAdmin } }) => {
    const canOpen = (to: string) => canAccessAdminPath(to, { permissions, isSuperAdmin });
    // Order counts and recent orders are order data: read only for a role that may see orders.
    if (canOpen("/admin/orders")) void queryClient.prefetchQuery(homeOrdersQueryOptions());
    if (readsOrderCounts(canOpen)) {
      void queryClient.prefetchQuery(dashboardSummaryQueryOptions());
      void queryClient.prefetchQuery(dashboardActivityQueryOptions());
    }
    void queryClient.prefetchQuery(currencySettingsQueryOptions());
    // The sales strip's code downloads with the navigation, then starts its read.
    const strip = canOpen("/admin/analytics")
      ? import("~/components/admin/analytics/HomeAnalytics")
        .then(({ homeOverviewQuery }) => { void queryClient.prefetchQuery(homeOverviewQuery("last_30_days")); return HomeAnalytics.preload?.(); })
        .catch(() => undefined)
      : undefined;
    if (canOpen("/admin/inventory")) void queryClient.prefetchQuery(homeLowStockQueryOptions());
    if (canOpen("/admin/online-store/navigation")) void queryClient.prefetchQuery(navigationPlacementsQueryOptions());
    // The setup guide stands above everything else, so Home is first drawn with it (or without it, once
    // dismissed): a card that arrives later pushes the whole page down. A failed read only leaves it out.
    const guide = await queryClient.ensureQueryData({ ...setupGuideQueryOptions(), retry: false, revalidateIfStale: true }).catch(() => null);
    await Promise.all([strip, guide && (guide.dismissed ? HomeMoreActions : SetupGuide).preload?.()]);
  },
  head: () => pageHead("home"),
  errorComponent: RouteErrorComponent,
  component: HomePage,
});

/** The month's and the day's order counts: only for a role that may see orders and has no sales strip (Analytics), which shows them. */
function readsOrderCounts(canOpen: (to: string) => boolean): boolean {
  return canOpen("/admin/orders") && !canOpen("/admin/analytics");
}

// The sales strip (its chart, tiles and copy), only in the download of a role that sees sales.
const HomeAnalytics = lazyRouteComponent(() => import("~/components/admin/analytics/HomeAnalytics"), "HomeAnalytics");
// The setup guide, and the "Show setup guide" item that is the way back once it is dismissed: each is only in the
// download of a Home that shows it, and the loader has it ready before Home is drawn.
const SetupGuide = lazyRouteComponent(() => import("~/components/admin/onboarding/SetupGuide"));
const HomeMoreActions = lazyRouteComponent(() => import("~/components/admin/onboarding/HomeMoreActions"));

function HomePage() {
  const t = useMessages(homeMessages);
  const to = useMessages(orderMessages);
  const { fmtIn } = useOrderCurrency();
  const { permissions, isSuperAdmin } = usePermissions();
  const canOpen = (to: string) => canAccessAdminPath(to, { permissions, isSuperAdmin });
  const canSeeOrders = canOpen("/admin/orders");
  const orderCounts = readsOrderCounts(canOpen);
  const summary = useQuery({ ...dashboardSummaryQueryOptions(), enabled: orderCounts });
  const activity = useQuery({ ...dashboardActivityQueryOptions(), enabled: orderCounts });
  const homeOrders = useQuery({ ...homeOrdersQueryOptions(), enabled: canSeeOrders });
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
  const setupGuide = useQuery(setupGuideQueryOptions());

  // One failed read never blanks Home (polish bar R3): its own cards say so
  // with Retry, the setup guide, sales strip and to-dos still render.
  const loadError = ({ isError, error, refetch }: { isError: boolean; error: Error | null; refetch: () => unknown }) =>
    isError ? <InlineError title={t("loadFailed")} error={error} onRetry={() => void refetch()} /> : null;
  const orders = homeOrders.data;
  const recentOrders = orders?.recentOrders;
  const month = summary.data?.stats.currentMonth;

  // Sales numbers come from Analytics (the same definitions); a role without
  // "View analytics" sees order counts only, and the API sends it no money.
  const sales = canOpen("/admin/analytics");
  const today = (activity.data?.dailyActivityData ?? []).find((day) => day.date === adminCalendarDateKey());
  // Order work: [orders tab, its count, the words for one and for more].
  const orderWork = orders ? ([
    ["unfulfilled", orders.toFulfil, "orderToFulfil", "ordersToFulfil", Inbox],
    ["delivery_failed", orders.parcelsToCheck, "parcelToCheckOne", "parcelsToCheck", Truck],
    ["overdue", orders.overdueInvoices, "overdueInvoiceOne", "overdueInvoices", CalendarClock],
    ["money_to_return", orders.moneyToReturn, "moneyToReturnOne", "moneyToReturn", TriangleAlert],
    ["refunds_to_resolve", orders.refundsToResolve, "refundsToResolveOne", "refundsToResolve", TriangleAlert],
  ] as const).filter(([, { count }]) => count > 0) : [];
  const disputeCount = orders?.disputes.awaitingResponse ?? 0;
  const disputeDue = orders?.disputes.nextEvidenceDueAt ? formatDateTime(new Date(orders.disputes.nextEvidenceDueAt), { dateStyle: "medium" }) : null;
  // Products to restock, with their SKUs (Home counts what its words say: products).
  const lowProducts = lowStock.data?.totals.products ?? 0;
  const lowSkus = lowStock.data?.totals.skus ?? 0;
  const { count: feedGaps, atLeast: feedGapsAtLeast } = countFeedGaps(feed.data);
  // Feed file links the platform added since the merchant last opened the list (Google and Meta need each one).
  const newFeedLinks = feed.data?.policy.productCatalogEnabled ? feed.data.newFeedLinks : 0;
  const needsHeaderMenu = placements.data !== undefined && !placements.data.some(({ placement, menuDeletedAt, publicationItemCount }) =>
    placement.surface === "header" && placement.isEnabled && !menuDeletedAt && (publicationItemCount ?? 0) > 0);
  const smsBlocked = Boolean(sms.data?.activeProvider) && sms.data?.activeProviderConfigured === false;
  // Staff are to get new orders by email, and email cannot send yet.
  const orderEmailsNeedSetup = setupGuide.data?.orderEmailsNeedSetup === true && canOpen("/admin/settings/notifications");
  // Custom code saved before the store asked what it is for waits for the visitor's permission now:
  // whoever can answer hears it here, not only on the tracking page.
  const canAnswerScripts = isSuperAdmin || (permissions.has(ADMIN_PERMISSIONS.ANALYTICS_VIEW) && permissions.has(ADMIN_PERMISSIONS.ANALYTICS_EDIT));
  const waitingScripts = canAnswerScripts ? setupGuide.data?.waitingScripts ?? 0 : 0;
  // Active digital products and gift cards a cash-on-delivery-only checkout can't take.
  const onlinePaymentBlocked = setupGuide.data?.onlinePayment?.blockedProducts ?? 0;
  // An active app keeping checkout from taking orders (a blocking function failing, or a cart rule
  // refusing every recent checkout): the store sells nothing until it is fixed.
  const refusingApps = setupGuide.data?.refusingApps ?? [];
  // Each app by its name in the dashboard's language (the apps list is read only when one refuses).
  // Markets whose exchange rate app has gone quiet: buyers there cannot order once its last rate is a day old.
  const oldRates = setupGuide.data?.oldRates ?? [];
  const appText = useAppTexts(refusingApps.length + oldRates.length > 0);
  // A D1 database refuses writes, orders included, at its size cap: warned from 70%, or half a year before it is full.
  const storage = setupGuide.data?.databaseStorage;
  const storageFilling = storage && storage.state !== "ok" ? storage : null;
  // "All caught up" is said only once every read this role makes has answered.
  const checks = [homeOrders, lowStock, feed, placements, sms, setupGuide].filter((query) => query.isEnabled);
  const unchecked = checks.filter((query) => query.isError);
  const checking = checks.some((query) => query.data === undefined && !query.isError);
  const caughtUp = !checking && unchecked.length === 0 && orderWork.length === 0 && disputeCount === 0 && lowProducts === 0 && feedGaps === 0 && newFeedLinks === 0 && !needsHeaderMenu && !smsBlocked && !orderEmailsNeedSetup && waitingScripts === 0 && onlinePaymentBlocked === 0 && refusingApps.length === 0 && oldRates.length === 0 && !storageFilling;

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
        <Suspense fallback={null}>
          <HomeAnalytics />
        </Suspense>
      ) : canSeeOrders ? (
        <>
          <div className="grid grid-cols-2 gap-3">
            <Metric label={t("ordersToday")} value={formatNumber(today?.orders ?? 0)} />
            {month ? <Metric label={t("ordersThisMonth")} value={formatNumber(month.orders ?? 0)} change={month.orderGrowth} /> : null}
          </div>
          {loadError(summary)}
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
              {homeOrders.isError && !recentOrders ? (
                <div className="px-4 pb-4">{loadError(homeOrders)}</div>
              ) : !recentOrders ? (
                <RecentOrdersSkeleton />
              ) : recentOrders.length === 0 ? (
                <p className="px-4 pb-4 text-body text-muted-foreground">{t("noOrders")}</p>
              ) : (
                <ul className="divide-y border-t">
                  {recentOrders.map((order) => {
                    const placed = unixToDate(order.createdAt);
                    const title = `${formatOrderNumber(order.orderNumber, order.id)} · ${shownText(order.customerName, to("erasedCustomer"))}`;
                    return (
                      <li key={order.id}>
                        <Link
                          to="/admin/orders/$orderId"
                          params={{ orderId: order.id }}
                          className="flex min-h-11 items-center gap-3 px-4 py-2 text-body hover:bg-muted md:pointer-fine:min-h-10"
                        >
                          <span className="min-w-0 flex-1">
                            <span title={title} className="block truncate font-medium">{title}</span>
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
            {orderWork.map(([view, { count, atLeast }, one, many, Icon]) => (
              <TodoLink key={view} to="/admin/orders" search={{ view }} icon={<Icon className="h-4 w-4" />}>
                {/* The count stops at the API's cap: "1,000+ orders to fulfil". */}
                {count === 1 && !atLeast ? t(one) : t(many, { count: atLeast ? `${formatNumber(count)}+` : count })}
              </TodoLink>
            ))}
            {disputeCount > 0 ? (
              <TodoLink to="/admin/orders" search={{ view: "disputes" }} icon={<TriangleAlert className="h-4 w-4" />}>
                {disputeDue ? t("disputesAwaitingDue", { count: disputeCount, date: disputeDue }) : t("disputesAwaiting", { count: disputeCount })}
              </TodoLink>
            ) : null}
            {lowProducts > 0 ? (
              <TodoLink to="/admin/inventory" search={{ section: "alerts" }} icon={<Package className="h-4 w-4" />}>
                {lowStock.data?.totals.atLeast
                  ? t("lowStockAtLeast", { count: lowSkus })
                  : lowSkus > lowProducts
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
            {oldRates.map((rate) => {
              const words = { market: rate.market, app: appText(rate.appId)?.name ?? rate.app, ...(rate.asOf ? { time: formatDateTime(new Date(rate.asOf), { dateStyle: "medium", timeStyle: "short" }) } : {}) };
              return (
                <TodoLink key={rate.marketId} to={`/admin/settings/markets/${encodeURIComponent(rate.marketId)}`} icon={<TriangleAlert className="h-4 w-4" />}>
                  {t(rate.stopped ? "oldRateStopped" : "oldRateSoon", { ...words, time: words.time ?? "—" })}
                </TodoLink>
              );
            })}
            {smsBlocked ? (
              <TodoLink to="/admin/settings/notifications" icon={<TriangleAlert className="h-4 w-4" />}>
                {t("smsCannotSend", { reason: sms.data?.activeProviderError ?? "" })}
              </TodoLink>
            ) : null}
            {orderEmailsNeedSetup ? (
              <TodoLink to="/admin/settings/notifications" hash={SENDING_DIALOG.email} icon={<TriangleAlert className="h-4 w-4" />}>
                {t("orderEmailsNeedSetup")}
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
            {checking ? <div aria-busy="true" className="flex min-h-11 items-center px-2 md:pointer-fine:min-h-9"><Skeleton className="h-4 w-48 max-w-full" /></div> : null}
            {unchecked.length > 0 ? (
              <InlineError
                title={t("toDoNotChecked")}
                error={unchecked[0]!.error}
                onRetry={() => { for (const query of unchecked) void query.refetch(); }}
              />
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

function TodoLink({ to, search, hash, icon, children }: { to: string; search?: Record<string, string>; hash?: string; icon: ReactNode; children: ReactNode }) {
  return (
    <Link to={to} search={search as never} hash={hash} className="flex min-h-11 items-center gap-3 rounded-md px-2 text-body font-medium hover:bg-muted">
      {icon}
      <span className="flex-1">{children}</span>
      <ChevronRight className="h-4 w-4 text-muted-foreground" />
    </Link>
  );
}
