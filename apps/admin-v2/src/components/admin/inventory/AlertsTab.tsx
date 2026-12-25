import { useEffect, useState } from "react";
import { createDateColumn } from "~/components/admin/data-table/columns/column-factories";
import { toast } from "~/lib/toast";
import { useQueryClient } from "@tanstack/react-query";
import { patchApiV1AdminInventoryAlerts, putApiV1AdminInventoryDefaultAlertLevel } from "@scalius/api-client/sdk";
import type { ColumnDef, Row } from "~/components/admin/data-table/table-config";
import { DataTable } from "~/components/admin/data-table/DataTable";
import { BellOff } from "lucide-react";
import { DataTableToolbar } from "~/components/admin/data-table/DataTableToolbar";
import { FilterControl } from "~/components/admin/data-table/FilterControl";
import { EmptyState, FilteredEmptyState } from "~/components/admin/states";
import { useServerTable } from "~/components/admin/data-table/useServerTable";
import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import { Field } from "~/components/ui/field";
import { NumberInput } from "~/components/ui/number-input";
import { Popover, PopoverContent, PopoverTrigger } from "~/components/ui/popover";
import { SearchableSelect } from "~/components/ui/searchable-select";
import { useCatalogActionPermissions } from "~/hooks/use-catalog-action-permissions";
import { apiData } from "~/lib/api";
import { inventoryQueryOptions, type InventoryAlert, type InventoryOverview } from "~/lib/api-query-options/inventory";
import { homeLowStockQueryOptions } from "~/lib/api-query-options/dashboard-home";
import { DEFAULT_PAGE_SIZE, createDataSelector, readSavedPageSize } from "~/lib/list-helpers";
import { queryKeys } from "~/lib/query-keys";
import { formatNumber, useMessages } from "~/i18n";
import { inventoryMessages } from "~/i18n/inventory";
import { resourceMessages } from "~/i18n/resource";
import { VariantName } from "./VariantsTab";
import { IdText } from "~/components/admin/data-table/cells";
import {
  ALERT_FILTERS,
  alertsQuery,
  type AlertFilter,
  type InventoryFilters,
  type InventoryFiltersChange,
} from "./inventory-search";
import { useCommand } from "~/lib/use-command";

const ALERT_LABEL = {
  active: "alertActive",
  acknowledged: "alertAcknowledged",
  resolved: "alertResolved",
  all: "alertAll",
} as const;
const ALERT_BADGE = { active: "warning", acknowledged: "secondary", resolved: "secondary" } as const;

const selectAlerts = createDataSelector<InventoryAlert>("alerts");

export function toDate(value: string | number): Date {
  return new Date(typeof value === "number" && value < 10_000_000_000 ? value * 1000 : value);
}

const ALERT_LEVEL_MAX = 1_000_000;

/** Shopify's store-wide low-stock level: one small popover, used by variants without their own level. */
function StoreAlertLevel({ level, canEdit, open, onOpenChange }: {
  level: number | null;
  canEdit: boolean;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const t = useMessages(inventoryMessages);
  const r = useMessages(resourceMessages);
  const queryClient = useQueryClient();
  const [draft, setDraft] = useState<number | null>(level);
  const valid = draft === null || (Number.isSafeInteger(draft) && draft >= 0 && draft <= ALERT_LEVEL_MAX);
  const save = useCommand({
    mutationFn: (defaultLowStockThreshold: number | null) =>
      apiData(putApiV1AdminInventoryDefaultAlertLevel({ body: { defaultLowStockThreshold } })),
    onSuccess: async () => {
      toast.success(t("storeAlertLevelSaved"));
      onOpenChange(false);
      await queryClient.invalidateQueries({ queryKey: queryKeys.inventory.all });
      await queryClient.invalidateQueries({ queryKey: homeLowStockQueryOptions().queryKey });
    },
    onError: () => toast.error(t("storeAlertLevelFailed")),
  });
  const label = t("storeAlertLevelValue", { level: level === null ? t("alertOff") : level });
  if (!canEdit) return <span className="text-body text-muted-foreground">{label}</span>;

  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        if (next) setDraft(level);
        onOpenChange(next);
      }}
    >
      <PopoverTrigger asChild>
        <Button type="button" variant="outline">{label}</Button>
      </PopoverTrigger>
      <PopoverContent align="end" className="w-auto max-w-sm">
        <form
          method="post"
          noValidate
          className="flex flex-col gap-4"
          onSubmit={(event) => {
            event.preventDefault();
            if (valid && !save.isPending) save.mutate(draft);
          }}
        >
          <Field
            id="inventory-store-alert-level"
            label={t("storeAlertLevel")}
            help={t("storeAlertLevelHelp")}
            error={valid ? undefined : t("alertLevelInvalid")}
          >
            <div className="flex flex-wrap items-center gap-2">
            <span className="text-body">{t("alertWhen")}</span>
            <NumberInput
              id="inventory-store-alert-level"
              integer
              className="w-24"
              value={draft}
              onValueChange={setDraft}
            />
            <span className="text-body">{t("alertOrFewer")}</span>
            </div>
          </Field>
          <div className="flex justify-end gap-2">
            <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>{r("cancel")}</Button>
            <Button type="submit" disabled={!valid || draft === level} loading={save.isPending}>{r("save")}</Button>
          </div>
        </form>
      </PopoverContent>
    </Popover>
  );
}

interface AlertsTabProps {
  filters: Pick<InventoryFilters, "q" | "alert">;
  onFiltersChange: InventoryFiltersChange;
  onReview: (sku: string) => void;
}

export function AlertsTab({ filters, onFiltersChange, onReview }: AlertsTabProps) {
  const t = useMessages(inventoryMessages);
  const r = useMessages(resourceMessages);
  const queryClient = useQueryClient();
  const { inventory: permissions } = useCatalogActionPermissions();
  const { q: search, alert: status } = filters;
  const [page, setPage] = useState(1);
  const [limit, setLimit] = useState(() => readSavedPageSize("inventory-alerts") ?? DEFAULT_PAGE_SIZE);
  const [storeLevelOpen, setStoreLevelOpen] = useState(false);
  useEffect(() => setPage(1), [search, status]);

  const acknowledge = useCommand({
    mutationFn: (variantId: string) => apiData(patchApiV1AdminInventoryAlerts({ body: { variantId } })),
    onSuccess: async () => {
      toast.success(t("markedSeen"));
      await queryClient.invalidateQueries({ queryKey: queryKeys.inventory.all });
    },
    onError: () => toast.error(r("actionFailed")),
  });

  const statusBadge = (alert: InventoryAlert) => {
    const value = alert.alertStatus as keyof typeof ALERT_BADGE;
    return ALERT_BADGE[value] ? <Badge variant={ALERT_BADGE[value]}>{t(ALERT_LABEL[value])}</Badge> : null;
  };

  const actions = (alert: InventoryAlert) => (
    <div className="flex justify-end gap-2">
      <Button type="button" variant="ghost" size="sm" onClick={() => onReview(alert.variantSku || alert.productName || "")}>
        {t("review")}
      </Button>
      {alert.alertStatus === "active" && permissions.canAcknowledgeAlerts ? (
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={acknowledge.isPending}
          onClick={() => acknowledge.mutate(alert.variantId)}
        >
          {t("markSeen")}
        </Button>
      ) : null}
    </div>
  );

  const name = (alert: InventoryAlert) => (
    <VariantName productId={alert.productId} productName={alert.productName} optionLabel={alert.variantLabel} />
  );

  const columns: ColumnDef<InventoryAlert, unknown>[] = [
    {
      id: "product",
      header: t("product"),
      // A long name truncates (whole on hover) instead of pushing stock off the screen.
      meta: { primary: true, minWidth: 220, maxWidth: 420 },
      cell: ({ row }) => name(row.original),
    },
    {
      id: "sku",
      header: t("sku"),
      meta: { priority: 70, minWidth: 150 },
      cell: ({ row }) => <IdText value={row.original.variantSku} copy className="text-muted-foreground" />,
    },
    {
      id: "available",
      header: t("available"),
      meta: { numeric: true, priority: 95, minWidth: 90 },
      cell: ({ row }) => formatNumber(row.original.currentQty),
    },
    {
      id: "threshold",
      header: t("alertAt"),
      meta: { numeric: true, priority: 60, minWidth: 90 },
      // The level that applies (the variant's own, else the store level); sold-out variants without one show 0.
      cell: ({ row }) => (
        <span className="text-muted-foreground">{row.original.threshold > 0 ? formatNumber(row.original.threshold) : "—"}</span>
      ),
    },
    { id: "status", header: r("status"), meta: { priority: 90, minWidth: 110 }, cell: ({ row }) => statusBadge(row.original) },
    createDateColumn("updatedAt", r("updated"), { id: "updated", sortable: false, priority: 30 }),
    { id: "actions", cell: ({ row }) => actions(row.original) },
  ];

  const { table, rawData, pagination, isFetching, isLoading, error, refetch } = useServerTable<InventoryAlert>({
    columns,
    queryOptions: inventoryQueryOptions(alertsQuery(filters, page, limit)),
    dataSelector: selectAlerts,
    currentPage: page,
    currentLimit: limit,
    onPaginationChange: (nextPage, nextLimit) => {
      setPage(nextPage);
      setLimit(nextLimit);
    },
    onSortingChange: () => undefined,
    enableRowSelection: false,
    enableSorting: false,
  });

  const overview = rawData as InventoryOverview | undefined;

  const mobileCard = (row: Row<InventoryAlert>) => {
    const alert = row.original;
    return (
      <div className="space-y-2 px-3 py-2">
        <div className="flex items-center gap-3">
          <div className="min-w-0 flex-1">
            {name(alert)}
            <IdText value={alert.variantSku} copy className="text-muted-foreground" />
            <p className="text-body text-muted-foreground">{t("availableCount", { count: alert.currentQty })}</p>
          </div>
          {statusBadge(alert)}
        </div>
        {actions(alert)}
      </div>
    );
  };

  return (
    <DataTable
      variant="bare"
      getRowHref={(alert) => `/admin/products/${alert.productId}/edit`}
      table={table}
      isFetching={isFetching}
      isLoading={isLoading}
      error={error}
      onRetry={() => void refetch()}
      itemLabel={t("alertsItem")}
      what={t("alertsItem")}
      mobileCardRenderer={mobileCard}
      layoutKey="inventory-alerts"
      totalIsCapped={pagination.totalIsCapped}
      toolbar={<DataTableToolbar
          searchValue={search}
          onSearchChange={(value) => onFiltersChange({ q: value })}
          searchPlaceholder={t("searchProducts")}
          filterCount={status !== "active" ? 1 : 0}
          onClearFilters={() => onFiltersChange({ alert: "active" })}
          filters={(
            <FilterControl label={t("alertStatus")}>
              <SearchableSelect
                ariaLabel={t("alertStatus")}
                value={status}
                onValueChange={(value) => onFiltersChange({ alert: value as AlertFilter })}
                options={ALERT_FILTERS.map((value) => ({ value, label: t(ALERT_LABEL[value]) }))}
              />
            </FilterControl>
          )}
          extra={overview ? (
            <StoreAlertLevel
              level={overview.defaultLowStockThreshold ?? null}
              canEdit={permissions.canSetAlertLevels}
              open={storeLevelOpen}
              onOpenChange={setStoreLevelOpen}
            />
          ) : null}
        />}
      emptyState={search || status !== "active"
        ? <FilteredEmptyState onClearFilters={() => onFiltersChange({ q: "", alert: "active" })} />
        : (
          <EmptyState
            card={false}
            help={false}
            icon={BellOff}
            title={t("noAlerts")}
            description={t("noAlertsHint")}
            action={permissions.canSetAlertLevels
              ? <Button type="button" variant="outline" onClick={() => setStoreLevelOpen(true)}>{t("setAlertLevels")}</Button>
              : undefined}
          />
        )}
    />
  );
}
