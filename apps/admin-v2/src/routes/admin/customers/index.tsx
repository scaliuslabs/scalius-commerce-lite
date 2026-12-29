import { Suspense, useMemo, useState } from "react";
import { createFileRoute, Link } from "@tanstack/react-router";
import { useQuery } from "@tanstack/react-query";
import { UserRound } from "lucide-react";
import {
  deleteApiV1AdminCustomersById,
  deleteApiV1AdminCustomersByIdPermanent,
  postApiV1AdminCustomersBulkDelete,
  postApiV1AdminCustomersBulkRestore,
} from "@scalius/api-client/sdk";
import { PERMISSIONS } from "@scalius/core/auth/rbac/permissions";
import { customerTitle } from "~/lib/customer-title";
import { adoptListSearch, listSearchKey, useListSearch } from "~/lib/list-search";
import { RouteErrorComponent } from "~/lib/route-error";
import { apiData } from "~/lib/api";
import { queryKeys } from "~/lib/query-keys";
import { warmRouteQuery } from "~/lib/route-query-warming";
import { customersQueryOptions } from "~/lib/api-query-options/customers";
import { useCurrency } from "~/hooks/use-currency";
import { useOpenedOnce } from "~/hooks/use-opened-once";
import { useAppListColumns } from "~/components/admin/apps/ui/list-columns";
import { usePermissions } from "~/contexts/PermissionContext";
import { Button } from "~/components/ui/button";
import { ResourceListPage } from "~/components/admin/resource/ResourceListPage";
import { Skeleton } from "~/components/ui/skeleton";
import { LazyImportDialog } from "~/components/admin/store-transfer/LazyImportDialog";
import { resourceMessages } from "~/i18n/resource";
import {
  CUSTOMER_FILTER_PARAMS,
  customerListFilters,
  validateCustomerSearch,
  type CustomerListSearch,
} from "~/components/admin/customers/customer-list-search";
import { useMessages } from "~/i18n";
import { toast } from "~/lib/toast";
import { lazy } from "~/lib/lazy";
import { customersMessages } from "~/i18n/customers";
import { getCustomerColumns, type CustomerListItem } from "~/components/admin/customers/customer-columns";
import { pageHead } from "~/i18n/page-titles";
import { LazyPart } from "~/components/admin/states/loading-sign";

type Customer = CustomerListItem;

/** The list's own search key per tab ("customers", "customers.subscribers", "customers.trash"). */
const searchKey = (search: CustomerListSearch) => listSearchKey("customers", search, "view");

/**
 * `app` is what the active apps ask of the list (their columns and the filter
 * their columns allow); the route's loader runs before they are known and
 * reads the URL's filter as it is.
 */
function listQuery(search: CustomerListSearch, term: string, app?: { columnsParam?: string; filterParam?: string }) {
  // A numbered page (older links) or a cursor, never both.
  const cursor = search.after ? { after: search.after } : search.before ? { before: search.before } : null;
  return customersQueryOptions({
    ...(cursor ?? { page: search.page }),
    limit: search.limit,
    search: term || undefined,
    sort: search.sort,
    order: search.order,
    trashed: search.trashed ? "true" : undefined,
    ...customerListFilters(search),
    appFilter: app ? app.filterParam : search.appFilter,
    appColumns: app?.columnsParam,
  });
}

// The filters, the bulk tag dialog and the export dialog load after the list
// (or when first used): the list renders without the searchable select, the
// tag field, radio choices and CSV writer.
const CustomerListFilters = lazy(() => import("~/components/admin/customers/CustomerListFilters").then((module) => ({ default: module.CustomerListFilters })));
const CustomerBulkActions = lazy(() => import("~/components/admin/customers/CustomerBulkActions").then((module) => ({ default: module.CustomerBulkActions })));
const ExportCustomersDialog = lazy(() => import("~/components/admin/customers/ExportCustomersDialog").then((module) => ({ default: module.ExportCustomersDialog })));

export const Route = createFileRoute("/admin/customers/")({
  validateSearch: validateCustomerSearch,
  loaderDeps: ({ search }) => search,
  loader: ({ context: { queryClient }, deps }) => warmRouteQuery(queryClient, listQuery(deps, adoptListSearch(searchKey(deps), deps.q))),
  head: () => pageHead("customers"),
  component: CustomersPage,
  errorComponent: RouteErrorComponent,
});

// Customers tied to orders keep their record: only order-free ones can be deleted for good.
const deletable = (row: Customer) => row.totalOrders === 0;

/** The list's filter as "all matching" bulk actions send it (the API reads the rows). */
function customerMatchingFilter(search: CustomerListSearch, term: string, appFilter: string | undefined) {
  return {
    ...(term ? { search: term } : {}),
    ...customerListFilters(search),
    ...(appFilter ? { appFilter } : {}),
  };
}

function CustomersPage() {
  const search = Route.useSearch();
  const [term] = useListSearch(searchKey(search));
  const t = useMessages(customersMessages);
  const { fmt } = useCurrency();
  const { hasPermission } = usePermissions();
  const canDelete = hasPermission(PERMISSIONS.CUSTOMERS_DELETE);
  const canEdit = hasPermission(PERMISSIONS.CUSTOMERS_EDIT);
  const canExport = hasPermission(PERMISSIONS.CUSTOMERS_EXPORT);
  const r = useMessages(resourceMessages);
  const [importing, setImporting] = useState(false);
  const openTo = (row: Customer) => `/admin/customers/${row.id}/edit`;
  // The export dialog: from the header (the filters) or the bulk bar (the selection).
  const [exporting, setExporting] = useState<{ open: boolean; ids: string[] }>({ open: false, ids: [] });
  const exportLoaded = useOpenedOnce(exporting.open);
  // Same query as the table (shared cache): the export dialog names how many match.
  const app = useAppListColumns<Customer>("customer", search.appFilter);
  const { data: listed } = useQuery(listQuery(search, term, app));
  const matchingFilter = customerMatchingFilter(search, term, app.filterParam);

  const columns = useMemo(
    () => getCustomerColumns({ t, fmt, rowTo: (row) => (search.trashed ? undefined : openTo(row)), extra: app.extra }),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `openTo` only builds a path from the row.
    [t, fmt, search.trashed, app.extra],
  );

  return (
    <>
      <ResourceListPage<Customer>
        title={t("customers")}
        actions={
          <>
            {hasPermission(PERMISSIONS.CUSTOMERS_CREATE) || canEdit ? (
              <Button variant="outline" onClick={() => setImporting(true)}>{r("import")}</Button>
            ) : null}
            <Button variant="outline" onClick={() => canExport ? setExporting({ open: true, ids: [] }) : toast.error(t("exportNeedsRight"), { duration: 10_000 })}>{t("export")}</Button>
          </>
        }
        primaryAction={hasPermission(PERMISSIONS.CUSTOMERS_CREATE) ? <Button asChild><Link to="/admin/customers/new">{t("addCustomer")}</Link></Button> : null}
        search={search}
        list="customers"
        appActions="customer"
        query={listQuery(search, term, app)}
        cursorPaging
        matchingBulk
        dataKey="customers"
        columns={columns}
        invalidate={[queryKeys.customers.all, queryKeys.dashboard.all]}
        what={t("whatCustomers")}
        // Nothing to export yet: the first-run card offers only adding or importing customers.
        empty={{
          icon: UserRound,
          title: t("emptyTitle"),
          description: t("emptyBody"),
          action: (
            <>
              {hasPermission(PERMISSIONS.CUSTOMERS_CREATE) || canEdit ? (
                <Button variant="outline" onClick={() => setImporting(true)}>{r("import")}</Button>
              ) : null}
              {hasPermission(PERMISSIONS.CUSTOMERS_CREATE) ? <Button asChild><Link to="/admin/customers/new">{t("addCustomer")}</Link></Button> : null}
            </>
          ),
        }}
        views={{ param: "view", tabs: [{ value: "subscribers", label: t("subscribers") }] }}
        searchPlaceholder={t("searchPlaceholder")}
        countLabel={(count) => (count === 1 ? t("customersCountOne") : t("customersCount", { count }))}
        filterParams={CUSTOMER_FILTER_PARAMS}
        filters={(
          <LazyPart className="w-full sm:w-40" fallback={<Skeleton className="h-9 w-full sm:w-40" />}>
            <CustomerListFilters search={search} />
          </LazyPart>
        )}
        bulkActions={(target, done, run) => (
          <Suspense fallback={null}>
            <CustomerBulkActions
              target={target}
              filter={matchingFilter}
              run={run}
              done={done}
              canEdit={canEdit}
              // All matching: the export takes the list's filters, not ids.
              onExport={canExport ? () => setExporting({ open: true, ids: target.kind === "rows" ? target.rows.map((row) => row.id) : [] }) : undefined}
            />
          </Suspense>
        )}
        rowTo={openTo}
        rowLabel={(row) => customerTitle(row, t).title}
        canSelectRow={search.trashed ? deletable : undefined}
        lifecycle={{
          canTrash: canDelete,
          canRestore: canDelete,
          canDelete,
          canDeleteRow: deletable,
          undoTrash: true,
          run: (action, rows) => {
            const customerIds = rows.map((row) => row.id);
            if (action === "restore") return apiData(postApiV1AdminCustomersBulkRestore({ body: { customerIds } }));
            if (rows.length > 1) return apiData(postApiV1AdminCustomersBulkDelete({ body: { customerIds, permanent: action === "delete" } }));
            return action === "delete"
              ? apiData(deleteApiV1AdminCustomersByIdPermanent({ path: { id: customerIds[0]! } }))
              : apiData(deleteApiV1AdminCustomersById({ path: { id: customerIds[0]! } }));
          },
          runMatching: async (action, cursor) => {
            const matching = { filter: matchingFilter, ...(cursor ? { cursor } : {}) };
            const result = action === "restore"
              ? await apiData(postApiV1AdminCustomersBulkRestore({ body: { matching } }))
              : await apiData(postApiV1AdminCustomersBulkDelete({ body: { matching, permanent: action === "delete" } }));
            return result.matching ?? { processed: 0, skipped: 0, next: null };
          },
        }}
      />
      <LazyImportDialog kind="customers" open={importing} onOpenChange={setImporting} />
      {exportLoaded ? (
        <Suspense fallback={null}>
          <ExportCustomersDialog
            open={exporting.open}
            onOpenChange={(open) => setExporting((current) => ({ ...current, open }))}
            filters={customerListFilters(search)}
            selectedIds={exporting.ids}
            // A capped count is a lower bound: the dialog then names the filters, not a number.
            total={term || app.filterParam || listed?.pagination.totalIsCapped ? null : listed?.pagination.total ?? null}
            searchActive={Boolean(term) || app.filterParam !== undefined}
          />
        </Suspense>
      ) : null}
    </>
  );
}
