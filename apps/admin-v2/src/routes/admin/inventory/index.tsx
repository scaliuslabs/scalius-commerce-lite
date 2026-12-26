import { createFileRoute, Link, stripSearchParams, useNavigate } from "@tanstack/react-router";
import { Suspense, useCallback, useEffect, useState } from "react";
import { Button } from "~/components/ui/button";
import { Skeleton } from "~/components/ui/skeleton";
import { IndexTabs } from "~/components/admin/resource/IndexTabs";
import { PageHeader } from "~/components/admin/resource/PageHeader";
import { ValuationSummary } from "~/components/admin/inventory/ValuationSummary";
import { VariantsTab } from "~/components/admin/inventory/VariantsTab";
import {
  alertsQuery,
  INVENTORY_SEARCH_DEFAULTS,
  movementsQuery,
  validateInventorySearch,
  variantsQuery,
  type InventoryFiltersChange,
} from "~/components/admin/inventory/inventory-search";
import type { InventoryWorkspaceSection } from "~/components/admin/inventory-workspace";
import { PERMISSIONS } from "@scalius/core/auth/rbac/permissions";
import { useCatalogActionPermissions } from "~/hooks/use-catalog-action-permissions";
import { hasAdminPermission } from "~/lib/admin-access";
import { inventoryQueryOptions } from "~/lib/api-query-options/inventory";
import { inventoryValuationQueryOptions } from "~/lib/api-query-options/inventory-costs";
import { adoptListSearch, useListSearch } from "~/lib/list-search";
import { RouteErrorComponent } from "~/lib/route-error";
import { lazy } from "~/lib/lazy";
import { useMessages } from "~/i18n";
import { inventoryMessages } from "~/i18n/inventory";
import { pageHead } from "~/i18n/page-titles";

// The Low stock and History tabs load when opened: the page opens on Variants.
const AlertsTab = lazy(() => import("~/components/admin/inventory/AlertsTab").then((module) => ({ default: module.AlertsTab })));
const HistoryTab = lazy(() => import("~/components/admin/inventory/HistoryTab").then((module) => ({ default: module.HistoryTab })));

/** A tab's rows while its code arrives: the toolbar, then a few rows. */
function TabSkeleton() {
  return (
    <div className="space-y-2 p-3" aria-busy="true">
      <Skeleton className="h-9 w-full" />
      {["a", "b", "c", "d", "e"].map((key) => <Skeleton key={key} className="h-10 w-full" />)}
    </div>
  );
}

export const Route = createFileRoute("/admin/inventory/")({
  validateSearch: validateInventorySearch,
  search: { middlewares: [stripSearchParams(INVENTORY_SEARCH_DEFAULTS)] },
  loaderDeps: ({ search }) => search,
  loader: ({ context, deps }) => {
    if (typeof window === "undefined") return;
    const { queryClient } = context;
    // A `?q=` link wins once and becomes the session term (the page then drops it).
    const filters = { ...deps, q: adoptListSearch(`inventory.${deps.section}`, deps.q) };
    const query = filters.section === "variants"
      ? variantsQuery(filters)
      : filters.section === "alerts" ? alertsQuery(filters) : movementsQuery(filters);
    void queryClient.prefetchQuery(inventoryQueryOptions(query));
    if (hasAdminPermission(context, PERMISSIONS.PRODUCTS_VIEW_COSTS)) {
      void queryClient.prefetchQuery(inventoryValuationQueryOptions());
    }
  },
  head: () => pageHead("inventory"),
  errorComponent: RouteErrorComponent,
  component: InventoryPage,
});

function InventoryPage() {
  const t = useMessages(inventoryMessages);
  const { inventory: { canViewCosts } } = useCatalogActionPermissions();
  const search = Route.useSearch();
  // Each tab keeps its own search: a term typed in All variants never filters Low stock.
  const [term, setTerm] = useListSearch(`inventory.${search.section}`);
  const filters = { ...search, q: term };
  const navigate = useNavigate();

  // Search terms never stay in the address: adopt a `?q=` link, then remove it.
  const urlTerm = search.q;
  useEffect(() => {
    if (urlTerm === undefined) return;
    setTerm(urlTerm);
    void navigate({
      to: "/admin/inventory",
      replace: true,
      resetScroll: false,
      search: ((previous: Record<string, unknown>) => ({ ...previous, q: undefined })) as never,
    });
  }, [navigate, setTerm, urlTerm]);
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const printIds = search.section === "variants" ? selectedIds : [];

  // Switching tabs starts that tab with its default filters and its own search.
  const openTab = useCallback(
    (section: InventoryWorkspaceSection) => {
      void navigate({ to: "/admin/inventory", resetScroll: false, search: { ...INVENTORY_SEARCH_DEFAULTS, section } });
    },
    [navigate],
  );
  const updateFilters = useCallback<InventoryFiltersChange>(
    ({ q, ...patch }) => {
      if (q !== undefined) setTerm(q);
      if (Object.keys(patch).length === 0) return;
      void navigate({
        to: "/admin/inventory",
        resetScroll: false,
        search: ((previous: Record<string, unknown>) => ({ ...previous, ...patch })) as never,
      });
    },
    [navigate, setTerm],
  );

  return (
    <div className="space-y-4">
      <PageHeader
        title={t("title")}
        actions={(
          <Button asChild variant="outline">
            <Link
              to="/admin/inventory/labels"
              search={printIds.length > 0 ? { variants: printIds.join(",") } : {}}
            >
              {printIds.length > 0 ? t("printLabelsCount", { count: printIds.length }) : t("printLabels")}
            </Link>
          </Button>
        )}
      />
      {/* Inventory value: only with "View product costs". */}
      {canViewCosts ? <ValuationSummary /> : null}
      <div className="overflow-clip rounded-xl bg-card shadow-card">
        <IndexTabs
          label={t("views")}
          value={search.section}
          onChange={(section) => openTab(section)}
          tabs={[
            { value: "variants", label: t("tabVariants") },
            { value: "alerts", label: t("tabLowStock") },
            { value: "movements", label: t("tabHistory") },
          ]}
        />
        {search.section === "variants" ? (
          <VariantsTab filters={filters} onFiltersChange={updateFilters} onSelectionChange={setSelectedIds} />
        ) : (
          <Suspense fallback={<TabSkeleton />}>
            {search.section === "alerts" ? (
              <AlertsTab
                filters={filters}
                onFiltersChange={updateFilters}
                onReview={(sku) => {
                  setTerm(sku);
                  openTab("variants");
                }}
              />
            ) : (
              <HistoryTab filters={filters} onFiltersChange={updateFilters} />
            )}
          </Suspense>
        )}
      </div>
    </div>
  );
}
