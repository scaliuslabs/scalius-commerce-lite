import { Suspense, useMemo, useState } from "react";
import { createFileRoute, Link, useNavigate } from "@tanstack/react-router";
import { useQuery } from "@tanstack/react-query";
import { Package } from "lucide-react";
import {
  deleteApiV1AdminProductsById,
  deleteApiV1AdminProductsByIdPermanent,
  postApiV1AdminProductsBulkDelete,
  postApiV1AdminProductsBulkRestore,
} from "@scalius/api-client/sdk";
import {
  NO_CURSOR,
  createListSearchValidator,
  normalizeAppFilterSearchParam,
  normalizeOptionalEnumSearchParam,
  normalizeOptionalSearchString,
  type SearchValidatorInput,
} from "~/lib/list-helpers";
import { adoptListSearch, listSearchKey, useListSearch } from "~/lib/list-search";
import { RouteErrorComponent } from "~/lib/route-error";
import { apiData } from "~/lib/api";
import { queryKeys } from "~/lib/query-keys";
import { productsQueryOptions } from "~/lib/api-query-options/products";
import { categoryQueryOptions } from "~/lib/api-query-options/categories";
import { getApiV1AdminCategories } from "@scalius/api-client/sdk";
import type { SearchableSelectLoader } from "~/components/ui/searchable-select";
import { channelsInUse, salesChannelName, salesChannelsQueryOptions } from "~/lib/api-query-options/sales-channels";
import { salesChannelNamesMessages } from "~/i18n/sales-channel-names";
import { warmRouteQuery } from "~/lib/route-query-warming";
import { useDuplicateProduct } from "~/lib/api-mutations/products";
import { useCurrency } from "~/hooks/use-currency";
import { useCatalogActionPermissions } from "~/hooks/use-catalog-action-permissions";
import { useStorefrontUrl } from "~/hooks/use-storefront-url";
import { ResourceListPage } from "~/components/admin/resource/ResourceListPage";
import {
  duplicateProductAction,
  getProductColumns,
  productShortcodeAction,
  type ProductListItem,
} from "~/components/admin/product-list/product-columns";
import { SearchableSelect } from "~/components/ui/searchable-select";
import { FilterControl } from "~/components/admin/data-table/FilterControl";
import { Button } from "~/components/ui/button";
import { Skeleton } from "~/components/ui/skeleton";
import { useAppListColumns } from "~/components/admin/apps/ui/list-columns";
import { useMessages } from "~/i18n";
import { productListMessages } from "~/i18n/product-list";
import { resourceMessages } from "~/i18n/resource";
import { pageHead } from "~/i18n/page-titles";
import { LazyImportDialog } from "~/components/admin/store-transfer/LazyImportDialog";
import { LazyPart } from "~/components/admin/states/loading-sign";
import { MerchantError } from "~/lib/merchant-error";
import { lazy } from "~/lib/lazy";

const STATUSES = ["active", "draft"] as const;
const CHANNEL_STATES = ["published", "unpublished"] as const;
const validateBase = createListSearchValidator(["updatedAt", "createdAt", "name", "price", "category"] as const, { sort: "updatedAt", list: "products" });

function validateProductSearch(search: SearchValidatorInput) {
  return {
    ...validateBase(search),
    category: normalizeOptionalSearchString(search.category),
    status: normalizeOptionalEnumSearchParam(search.status, STATUSES),
    // Sales channels (MARKETS-DESIGN D6): on (or not on) one channel.
    channel: normalizeOptionalSearchString(search.channel),
    channelState: normalizeOptionalEnumSearchParam(search.channelState, CHANNEL_STATES),
    // An app column and its exact value: `<app id>/<column id>:<value>`.
    appFilter: normalizeAppFilterSearchParam(search.appFilter),
  };
}

type ProductSearch = ReturnType<typeof validateProductSearch>;

/** The list's filter as "all matching" bulk actions send it (the API reads the rows). */
export function productMatchingFilter(search: ProductSearch, term: string, appFilter: string | undefined) {
  return {
    ...(term ? { search: term } : {}),
    ...(search.category ? { category: search.category } : {}),
    ...(search.status && !search.trashed ? { status: search.status } : {}),
    ...(search.channel ? { salesChannel: search.channel, salesChannelState: search.channelState ?? "published" } : {}),
    ...(appFilter ? { appFilter } : {}),
  };
}

/**
 * `app` is what the active apps ask of the list (their columns and the filter
 * their columns allow); the route's loader runs before they are known and
 * reads the URL's filter as it is.
 */
function listQuery(search: ProductSearch, term: string, app?: { columnsParam?: string; filterParam?: string }) {
  // A numbered page (older links) or a cursor, never both.
  const cursor = search.after ? { after: search.after } : search.before ? { before: search.before } : null;
  return productsQueryOptions({
    ...(cursor ?? { page: search.page }),
    limit: search.limit,
    search: term || undefined,
    category: search.category || undefined,
    sort: search.sort,
    order: search.order,
    trashed: search.trashed ? "true" : undefined,
    status: search.trashed ? undefined : search.status,
    salesChannel: search.channel || undefined,
    salesChannelState: search.channel ? search.channelState : undefined,
    view: "compact",
    appFilter: app ? app.filterParam : search.appFilter,
    appColumns: app?.columnsParam,
  });
}

// Loads only when an active app has a column to filter by.
// The bulk actions and their dialogs load with the first ticked product.
const ProductBulkActions = lazy(() => import("~/components/admin/product-list/ProductBulkActions").then((module) => ({ default: module.ProductBulkActions })));
const AppListFilter = lazy(() => import("~/components/admin/apps/AppListFilter").then((module) => ({ default: module.AppListFilter })));

export const Route = createFileRoute("/admin/products/")({
  validateSearch: validateProductSearch,
  loaderDeps: ({ search }) => search,
  loader: ({ context: { queryClient }, deps }) => warmRouteQuery(queryClient, listQuery(deps, adoptListSearch(listSearchKey("products", deps, "status"), deps.q))),
  head: () => pageHead("products"),
  component: ProductsPage,
  errorComponent: RouteErrorComponent,
});

const claim = (row: ProductListItem) => ({ id: row.id, expectedAggregateRevision: row.aggregateRevision });

const CATEGORY_PAGE = 50;
/** Categories for the filter, searched and paged on the server. */
const loadCategories: SearchableSelectLoader = async ({ search: typed, page, signal }) => {
  const result = await apiData(getApiV1AdminCategories({ query: { search: typed, page, limit: CATEGORY_PAGE }, signal }));
  return {
    options: result.categories.map((category) => ({ value: category.id, label: category.name })),
    hasMore: page < result.pagination.totalPages,
  };
};

function ProductsPage() {
  const search = Route.useSearch();
  const navigate = useNavigate();
  const t = useMessages(productListMessages);
  const r = useMessages(resourceMessages);
  const [term] = useListSearch(listSearchKey("products", search, "status"));
  const { fmt } = useCurrency();
  const { getStorefrontPath } = useStorefrontUrl();
  const { products: can } = useCatalogActionPermissions();
  const duplicate = useDuplicateProduct();
  const [importing, setImporting] = useState(false);
  // X3: the category filter searches on the server and pages; a store may have hundreds.
  const { data: chosenCategory } = useQuery({ ...categoryQueryOptions(search.category ?? ""), enabled: Boolean(search.category) });
  const { data: channelData } = useQuery(salesChannelsQueryOptions());
  const c = useMessages(salesChannelNamesMessages);
  const rowTo = (row: ProductListItem) => `/admin/products/${row.id}/edit`;
  // The Channels column and filter appear once the store tells channels apart
  // (or a link, such as Settings › Sales channels, filters by one).
  const showChannels = Boolean(channelData && (channelsInUse(channelData) || search.channel));
  const channelNames = useMemo(
    () => (channelData && showChannels ? new Map(channelData.map((channel) => [channel.id, salesChannelName(channel)])) : undefined),
    // Names follow the dashboard language (c changes with it).
    [channelData, showChannels, c],
  );

  const app = useAppListColumns<ProductListItem>("product", search.appFilter);
  const columns = useMemo(
    () => getProductColumns({ trashed: search.trashed, fmt, rowTo, channels: channelNames, extra: app.extra }),
    [search.trashed, fmt, channelNames, app.extra],
  );
  const channelFilter = search.channel ? `${search.channelState ?? "published"}:${search.channel}` : "all";
  const matchingFilter = productMatchingFilter(search, term, app.filterParam);

  // A store with no products yet is offered only what starts one (no labels to print).
  const startActions = (
    <>
      {can.canCreate || can.canEdit ? (
        <Button variant="outline" onClick={() => setImporting(true)}>{r("import")}</Button>
      ) : null}
      {can.canCreate ? (
        <Button asChild>
          <Link to="/admin/products/new">{t("addProduct")}</Link>
        </Button>
      ) : null}
    </>
  );

  return (
    <>
      <ResourceListPage<ProductListItem>
        title={t("products")}
        list="products"
        appActions="product"
        actions={
          <>
            <Button variant="outline" asChild>
              <Link to="/admin/inventory/labels">{t("printLabels")}</Link>
            </Button>
            {can.canCreate || can.canEdit ? (
              <Button variant="outline" onClick={() => setImporting(true)}>{r("import")}</Button>
            ) : null}
            {can.canCreate ? (
              <Button asChild>
                <Link to="/admin/products/new">{t("addProduct")}</Link>
              </Button>
            ) : null}
          </>
        }
        search={search}
        query={listQuery(search, term, app)}
        cursorPaging
        matchingBulk
        dataKey="products"
        columns={columns}
        invalidate={[queryKeys.products.all, queryKeys.dashboard.all, queryKeys.inventory.list()]}
        what={t("whatProducts")}
        empty={{ icon: Package, title: t("emptyTitle"), description: t("emptyHint"), action: startActions }}
        views={{ param: "status", tabs: [
          { value: "active", label: t("statusActive") },
          { value: "draft", label: t("statusDraft") },
        ] }}
        searchPlaceholder={t("searchPlaceholder")}
        countLabel={(count) => t("productsCount", { count })}
        filterParams={["category", "channel", "channelState", "appFilter"]}
        filters={
          <>
          <FilterControl label={t("category")}>
          <SearchableSelect
            value={search.category ?? ""}
            selectedLabel={chosenCategory?.name}
            clearable
            load={loadCategories}
            queryKey={["products", "category-filter"]}
            onValueChange={(value) => void navigate({
              to: "/admin/products",
              search: ((prev: Record<string, unknown>) => ({ ...prev, category: value || undefined, page: 1, ...NO_CURSOR })) as never,
            })}
            placeholder={t("allCategories")}
            searchPlaceholder={t("searchCategories")}
            emptyMessage={r("noResults")}
            ariaLabel={t("filterCategory")}
          />
          </FilterControl>
          {showChannels ? (
          <FilterControl label={c("channelLabel")}>
          <SearchableSelect
            value={channelFilter}
            onValueChange={(value) => {
              const [state, ...rest] = value.split(":");
              const channel = value === "all" ? undefined : rest.join(":");
              void navigate({
                to: "/admin/products",
                search: ((prev: Record<string, unknown>) => ({
                  ...prev,
                  channel,
                  channelState: channel && state === "unpublished" ? "unpublished" : undefined,
                  page: 1,
                  ...NO_CURSOR,
                })) as never,
              });
            }}
            options={[
              { value: "all", label: c("allChannels") },
              ...(channelData ?? []).flatMap((channel) => [
                { value: `published:${channel.id}`, label: c("onChannel", { name: salesChannelName(channel) }) },
                { value: `unpublished:${channel.id}`, label: c("notOnChannel", { name: salesChannelName(channel) }) },
              ]),
            ]}
            placeholder={c("allChannels")}
            searchPlaceholder={c("filterChannel")}
            emptyMessage={r("noResults")}
            ariaLabel={c("filterChannel")}
          />
          </FilterControl>
          ) : null}
          {app.filterable.length > 0 ? (
            <LazyPart fallback={<Skeleton className="h-15 w-full" />}>
              <AppListFilter
                labelled
                resource="product"
                value={search.appFilter}
                onChange={(appFilter) => void navigate({
                  to: "/admin/products",
                  search: ((prev: Record<string, unknown>) => ({ ...prev, appFilter, page: 1, ...NO_CURSOR })) as never,
                })}
              />
            </LazyPart>
          ) : null}
          </>
        }
        rowTo={rowTo}
        rowLabel={(row) => row.name}
        viewUrl={(row) => (row.isActive ? getStorefrontPath(`/products/${row.slug}`) : undefined)}
        rowActions={(row) => [
          ...(can.canCreate ? [duplicateProductAction(() => duplicate.mutate({ id: row.id, name: row.name }))] : []),
          productShortcodeAction(row.slug),
        ]}
        bulkActions={can.canBulkDelete ? (target, done, run) => (
          <Suspense fallback={null}>
            <ProductBulkActions target={target} filter={matchingFilter} done={done} run={run} />
          </Suspense>
        ) : undefined}
        lifecycle={{
          canTrash: can.canDelete,
          canRestore: can.canRestore,
          canDelete: can.canPermanentDelete,
          // Stock history keeps a product in Trash (AGENTS.md), so never offer a delete that fails.
          canDeleteRow: (row) => !row.hasStockHistory,
          deleteBlockedNote: (count) => t("keptForHistoryNote", { count }),
          run: async (action, rows) => {
            if (action === "trash" && rows.length === 1) {
              const { id, expectedAggregateRevision } = claim(rows[0]!);
              await apiData(deleteApiV1AdminProductsById({ path: { id }, query: { expectedRevision: expectedAggregateRevision } }));
              return;
            }
            if (action === "restore") {
              const { outcomes } = await apiData(postApiV1AdminProductsBulkRestore({ body: { products: rows.map(claim) } }));
              const kept = outcomes.filter((outcome) => outcome.status !== "restored").length;
              if (kept > 0) throw new MerchantError(t("bulkRestorePartial", { restored: outcomes.length - kept, kept }));
              return;
            }
            if (action === "delete" && rows.length === 1) {
              const { id, expectedAggregateRevision } = claim(rows[0]!);
              await apiData(deleteApiV1AdminProductsByIdPermanent({ path: { id }, query: { expectedRevision: expectedAggregateRevision } }));
              return;
            }
            const result = await apiData(postApiV1AdminProductsBulkDelete({
              body: { products: rows.map(claim), permanent: action === "delete" },
            }));
            const kept = result.outcomes.filter((outcome) => outcome.status === "blocked" || outcome.status === "failed").length;
            if (kept > 0) throw new MerchantError(t("bulkDeletePartial", { deleted: result.deletedIds.length, kept }));
          },
          runMatching: async (action, cursor) => {
            const matching = { filter: matchingFilter, ...(cursor ? { cursor } : {}) };
            const result = action === "restore"
              ? await apiData(postApiV1AdminProductsBulkRestore({ body: { matching } }))
              : await apiData(postApiV1AdminProductsBulkDelete({ body: { matching, permanent: action === "delete" } }));
            return result.matching ?? { processed: 0, skipped: 0, next: null };
          },
        }}
      />
      <LazyImportDialog kind="products" open={importing} onOpenChange={setImporting} />
    </>
  );
}
