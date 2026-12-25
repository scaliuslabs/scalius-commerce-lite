import { useCallback, useEffect, useMemo, useState } from "react";
import { useQueries, useQuery, useQueryClient } from "@tanstack/react-query";
import { productQueryOptions } from "@/lib/api-query-options/products";
import { storedLineVariantLabel } from "~/components/admin/order-form/order-line";
import { Link, useMatch, useNavigate } from "@tanstack/react-router";
import { toast } from "~/lib/toast";
import { ExternalLink, ShoppingBag, Trash2 } from "lucide-react";
import { deleteApiV1AdminAbandonedCheckouts } from "@scalius/api-client/sdk";
import { formatPhone } from "~/lib/phone-display";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetFooter,
  SheetHeader,
  SheetTitle,
} from "@/components/ui/sheet";
import { DataTable } from "@/components/admin/data-table/DataTable";
import { DataTableToolbar, IndexBulkBar } from "@/components/admin/data-table/DataTableToolbar";
import { DataTableSortMenu } from "@/components/admin/data-table/DataTableSortMenu";
import { EmptyState, FilteredEmptyState } from "~/components/admin/states";
import { DataTableRowActions } from "@/components/admin/data-table/DataTableRowActions";
import { useServerTable } from "@/components/admin/data-table/useServerTable";
import { createSelectColumn } from "@/components/admin/data-table/columns/column-factories";
import type { ColumnDef, Row } from "@/components/admin/data-table/table-config";
import { ConfirmDialog } from "@/components/admin/shared/ConfirmDialog";
import { customerContactLinks } from "~/components/admin/orderview/contact-links";
import { useOrderCurrency } from "@/hooks/use-order-currency";
import { useOrderActionPermissions } from "@/hooks/use-order-action-permissions";
import { apiData } from "@/lib/api";
import {
  abandonedCheckoutQueryOptions,
  abandonedCheckoutsQueryOptions,
  type AbandonedCheckout,
} from "@/lib/api-query-options/abandoned-checkouts";
import { isAdminApiNotFoundError } from "@/lib/admin-api-error";
import {
  parseAbandonedCheckoutDisplay,
  type AbandonedCheckoutCustomerInfo,
  type ParsedAbandonedCheckoutDisplay,
} from "@/lib/abandoned-checkout-display";
import {
  abandonedCheckoutRouteStateToQuery,
  type AbandonedCheckoutRouteState,
} from "@/lib/abandoned-checkout-route-state";
import { createDataSelector, getCanonicalPageForPagination, isPagingRefusal } from "@/lib/list-helpers";
import { useListSearch } from "~/lib/list-search";
import { queryKeys } from "@/lib/query-keys";
import { translate, useLocale, useMessages } from "~/i18n";
import { resourceMessages } from "~/i18n/resource";
import { orderDetailMessages } from "~/i18n/order-detail";
import { orderListMessages, pluralKey } from "~/i18n/order-list";
import { orderListAbandonedMessages, type OrderListAbandonedMessageKey } from "~/i18n/order-list-abandoned";
import { buildOrderPrefill, checkoutReference, writeOrderPrefill } from "./abandoned-checkout-prefill";
import { abandonedStage } from "./abandoned-stage";
import { ListDate } from "~/components/admin/data-table/ListDate";

const selectCheckouts = createDataSelector<AbandonedCheckout>("checkouts");
/** Abandoned checkout search terms (phones, names) stay in this tab's session, never in the URL. */
const CHECKOUT_SEARCH_LIST = "abandoned-checkouts";

export type AbandonedCheckoutListState = Omit<AbandonedCheckoutRouteState, "search">;

const parsed = new WeakMap<AbandonedCheckout, ParsedAbandonedCheckoutDisplay>();
function displayOf(checkout: AbandonedCheckout): ParsedAbandonedCheckoutDisplay {
  let display = parsed.get(checkout);
  if (!display) {
    display = parseAbandonedCheckoutDisplay(checkout);
    parsed.set(checkout, display);
  }
  return display;
}

function Reference({ checkout }: { checkout: AbandonedCheckout }) {
  return <code>{checkoutReference(checkout.checkoutId || checkout.id)}</code>;
}

function StageBadge({ checkout }: { checkout: AbandonedCheckout }) {
  const t = useMessages(orderListAbandonedMessages);
  const stage = abandonedStage(displayOf(checkout));
  return (
    <Badge
      variant={stage.variant}
      title={stage.label === "paymentNotFinished" ? t("paymentNotFinishedHelp") : undefined}
    >
      {t(`stage.${stage.label}`)}
    </Badge>
  );
}

function CustomerCell({ checkout }: { checkout: AbandonedCheckout }) {
  const t = useMessages(orderListAbandonedMessages);
  const { customerInfo } = displayOf(checkout);
  return (
    <div className="min-w-0">
      <p className="line-clamp-2 break-words font-medium">{customerInfo.name || t("noName")}</p>
      <p className={customerInfo.phone ? "whitespace-nowrap font-mono text-body text-muted-foreground" : "text-body text-muted-foreground"}>
        {customerInfo.phone ? formatPhone(customerInfo.phone) : t("noPhone")}
      </p>
    </div>
  );
}

/** Money in the currency the buyer's page showed (the store's when an older snapshot did not say). */
function useCheckoutMoney(display: ParsedAbandonedCheckoutDisplay | null) {
  const { fmtIn, storeCurrencyCode } = useOrderCurrency();
  return { fmt: (amount: number) => fmtIn(amount, display?.currencyCode ?? storeCurrencyCode) };
}

function TotalCell({ checkout }: { checkout: AbandonedCheckout }) {
  const display = displayOf(checkout);
  const { fmt } = useCheckoutMoney(display);
  return <span className="font-medium tabular-nums">{display.kind === "unknown" ? "—" : fmt(display.total)}</span>;
}

function Title({ k }: { k: "checkout" | "customer" | "progress" | "total" }) {
  const t = useMessages(orderListAbandonedMessages);
  const tl = useMessages(orderListMessages);
  return <>{k === "customer" || k === "total" ? tl(k) : t(k)}</>;
}

function CheckoutRowActions({
  checkout,
  canDelete,
  onDelete,
}: {
  checkout: AbandonedCheckout;
  canDelete: boolean;
  onDelete: (id: string) => void;
}) {
  const t = useMessages(orderListAbandonedMessages);
  const tl = useMessages(orderListMessages);
  const tr = useMessages(resourceMessages);
  const navigate = useNavigate();
  const orderId = displayOf(checkout).orderId;
  const actions = [
    ...(orderId
      ? [{
          label: tl("viewOrder"),
          icon: ExternalLink,
          onClick: () => void navigate({ to: "/admin/orders/$orderId", params: { orderId } }),
        }]
      : []),
    ...(canDelete
      ? [{ label: t("delete"), icon: Trash2, destructive: true, onClick: () => onDelete(checkout.id) }]
      : []),
  ];
  if (actions.length === 0) return null;
  return (
    <DataTableRowActions
      menuLabel={`${tr("moreActions")} ${checkoutReference(checkout.checkoutId || checkout.id)}`}
      extraActions={actions}
    />
  );
}

/**
 * Each line's variant in words when the checkout kept no option labels for
 * it: read from its product (the order form's own read), null otherwise.
 */
function useLineVariantLabels(items: ParsedAbandonedCheckoutDisplay["items"]): Array<string | null> {
  const unlabelled = items.map((item) => !item.options?.length && item.variantId ? item.id : null);
  const productIds = [...new Set(unlabelled.filter((id): id is string => id !== null))];
  const reads = useQueries({ queries: productIds.map((id) => ({ ...productQueryOptions(id), staleTime: 60_000 })) });
  const byProduct = new Map(productIds.map((id, index) => [id, reads[index]?.data]));
  return items.map((item, index) => unlabelled[index] ? storedLineVariantLabel(byProduct.get(item.id), item.variantId) : item.variantLabel);
}

/** The checkout a customer left: who, where to, the cart, and one-tap ways to follow up. */
function CheckoutSheet({
  checkout,
  open,
  gone = false,
  canCreateOrder,
  onClose,
}: {
  checkout: AbandonedCheckout | null;
  open: boolean;
  /** The link named a checkout that no longer exists (completed as an order, or deleted). */
  gone?: boolean;
  canCreateOrder: boolean;
  onClose: () => void;
}) {
  const t = useMessages(orderListAbandonedMessages);
  const tl = useMessages(orderListMessages);
  const td = useMessages(orderDetailMessages);
  const navigate = useNavigate();
  const display = checkout ? displayOf(checkout) : null;
  const { fmt } = useCheckoutMoney(display);
  const variantLabels = useLineVariantLabels(display?.items ?? []);
  const info: AbandonedCheckoutCustomerInfo = display?.customerInfo ?? {};
  const name = info.name || t("noName");
  const contact = info.phone ? customerContactLinks(info.phone) : null;
  const address = [info.address, info.location].filter(Boolean).join(", ");

  const createOrder = () => {
    if (!checkout || !display) return;
    writeOrderPrefill(buildOrderPrefill(checkout.checkoutData, display, checkout.checkoutId));
    void navigate({ to: "/admin/orders/new" });
  };

  const showOrder = Boolean(display?.orderId);
  const showCreate = Boolean(canCreateOrder && display?.kind === "cart" && display.items.length > 0);

  return (
    <Sheet open={open} onOpenChange={(next) => !next && onClose()}>
      {/* Kept in the address (…/abandoned/<id>): Back and links move through the router's own entry. */}
      <SheetContent data-url-overlay="" className="flex flex-col">
        <SheetHeader>
          <SheetTitle className="break-words">{gone ? t("checkoutGoneTitle") : name}</SheetTitle>
          <SheetDescription>
            {gone ? t("checkoutGoneBody") : checkout ? (
              <>
                <Reference checkout={checkout} /> · <ListDate value={checkout.updatedAt} />
              </>
            ) : null}
          </SheetDescription>
        </SheetHeader>
        <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto overscroll-contain p-4">
          {checkout && display ? (
            <>
              <div className="flex flex-wrap items-center gap-2">
                <StageBadge checkout={checkout} />
              </div>
              {display.kind === "stale_hosted_payment_order" ? (
                <p className="text-body text-muted-foreground">{t("paymentNotFinishedHelp")}</p>
              ) : null}
              <section className="space-y-1 text-body">
                <p className={info.phone ? "font-mono" : "text-muted-foreground"}>
                  {info.phone ? formatPhone(info.phone) : t("noPhone")}
                </p>
                {info.email ? <p className="break-all text-muted-foreground">{info.email}</p> : null}
                {contact ? (
                  <div className="flex flex-wrap gap-2 pt-2">
                    <Button variant="outline" size="sm" asChild>
                      <a href={contact.call} aria-label={td("contact.callName", { name })}>{td("contact.call")}</a>
                    </Button>
                    {contact.whatsapp ? (
                      <Button variant="outline" size="sm" asChild>
                        <a href={contact.whatsapp} target="_blank" rel="noopener noreferrer" aria-label={td("contact.whatsappName", { name })}>
                          {td("contact.whatsapp")}
                        </a>
                      </Button>
                    ) : null}
                    <Button variant="outline" size="sm" asChild>
                      <a href={contact.sms} aria-label={td("contact.smsName", { name })}>{td("contact.sms")}</a>
                    </Button>
                  </div>
                ) : null}
              </section>
              <section className="space-y-1 border-t pt-4 text-body">
                <h3 className="text-heading-sm">{t("field.address")}</h3>
                <p className="break-words text-muted-foreground">{address || t("noAddress")}</p>
                {info.notes ? <p className="break-words text-muted-foreground">{info.notes}</p> : null}
              </section>
              {display.items.length > 0 ? (
                <ul className="divide-y border-y text-body">
                  {display.items.map((item, index) => (
                    <li key={`${item.id}:${item.variantId ?? index}`} className="flex justify-between gap-3 py-3">
                      <div className="min-w-0">
                        <p className="font-medium">{item.name}</p>
                        <p className="text-muted-foreground">
                          {[
                            ...(item.options?.length
                              ? item.options.map((option) => `${option.name}: ${option.label}`)
                              // A line saved without its option labels: its SKU's, as the order form reads them.
                              : [variantLabels[index]].filter((label): label is string => Boolean(label))),
                            ...(item.properties ?? []).map((input) => `${input.label}: ${input.value}`),
                            tl("qtyTimesPrice", { qty: item.quantity, price: fmt(item.price) }),
                          ].join(" · ")}
                        </p>
                      </div>
                      <p className="shrink-0 font-medium tabular-nums">{fmt(item.price * item.quantity)}</p>
                    </li>
                  ))}
                  {display.discountCodes.length > 0 ? (
                    <li className="flex justify-between gap-3 py-3">
                      <span>{t("discountCodes")}</span>
                      <span className="min-w-0 break-words text-end">{display.discountCodes.join(", ")}</span>
                    </li>
                  ) : null}
                  <li className="flex justify-between py-3 font-medium">
                    <span>{t("cartTotal")}</span>
                    <span className="tabular-nums">{fmt(display.total)}</span>
                  </li>
                </ul>
              ) : display.kind === "cart" ? (
                <p className="text-body text-muted-foreground">{t("emptyCart")}</p>
              ) : (
                <p className="flex justify-between text-body font-medium">
                  <span>{tl("total")}</span>
                  <span className="tabular-nums">{fmt(display.total)}</span>
                </p>
              )}
            </>
          ) : null}
        </div>
        {showOrder || showCreate ? (
          <SheetFooter>
            {display?.orderId ? (
              <Button variant="outline" asChild>
                <Link to="/admin/orders/$orderId" params={{ orderId: display.orderId }}>
                  {tl("viewOrder")}
                </Link>
              </Button>
            ) : null}
            {showCreate ? (
              <Button onClick={createOrder}>{tl("createOrder")}</Button>
            ) : null}
          </SheetFooter>
        ) : null}
      </SheetContent>
    </Sheet>
  );
}

/** Abandoned checkouts under Orders: who started checking out, how far they got, and the cart. */
export function AbandonedCheckoutList({
  routeState,
  onRouteStateChange,
}: {
  routeState: AbandonedCheckoutListState;
  onRouteStateChange: (
    updates: Partial<AbandonedCheckoutListState>,
    options?: { replace?: boolean },
  ) => void;
}) {
  const t = useMessages(orderListAbandonedMessages);
  const tr = useMessages(resourceMessages);
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const orderActions = useOrderActionPermissions();
  const [term, setTerm] = useListSearch(CHECKOUT_SEARCH_LIST);
  const openId = useMatch({ from: "/admin/orders/_list/abandoned/$checkoutId", shouldThrow: false })?.params.checkoutId ?? null;
  const [deleteIds, setDeleteIds] = useState<string[] | null>(null);
  const [deleting, setDeleting] = useState(false);
  const locale = useLocale();

  const columns = useMemo<ColumnDef<AbandonedCheckout, unknown>[]>(() => {
    const label = (key: Parameters<typeof t>[0] | "customer" | "total") =>
      key === "customer" || key === "total" ? translate(orderListMessages, key) : translate(orderListAbandonedMessages, key);
    const list: ColumnDef<AbandonedCheckout, unknown>[] = [
      {
        id: "checkout",
        meta: { label: label("checkout"), primary: true, minWidth: 150 },
        header: () => <Title k="checkout" />,
        cell: ({ row }) => (
          <div className="flex flex-col">
            <Link
              to="/admin/orders/abandoned/$checkoutId"
              params={{ checkoutId: row.original.id }}
              className="rounded-sm font-medium hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              <span className="whitespace-nowrap"><Reference checkout={row.original} /></span>
            </Link>
            <ListDate value={row.original.updatedAt} className="whitespace-nowrap text-body text-muted-foreground" />
          </div>
        ),
      },
      {
        id: "customer",
        meta: { label: label("customer"), priority: 90, minWidth: 180 },
        header: () => <Title k="customer" />,
        cell: ({ row }) => <CustomerCell checkout={row.original} />,
      },
      {
        id: "progress",
        meta: { label: label("progress"), priority: 60, minWidth: 140 },
        header: () => <Title k="progress" />,
        cell: ({ row }) => <StageBadge checkout={row.original} />,
      },
      {
        id: "total",
        meta: { label: label("total"), priority: 80, minWidth: 110, numeric: true },
        header: () => <Title k="total" />,
        cell: ({ row }) => <TotalCell checkout={row.original} />,
      },
      {
        id: "actions",
        header: () => null,
        cell: ({ row }) => (
          <CheckoutRowActions
            checkout={row.original}
            canDelete={orderActions.canDeleteOrders}
            onDelete={(id) => setDeleteIds([id])}
          />
        ),
      },
    ];
    if (orderActions.canBulkDeleteOrders) {
      list.unshift(createSelectColumn<AbandonedCheckout>({
        getLabel: (row) => checkoutReference((row as AbandonedCheckout).checkoutId || (row as AbandonedCheckout).id),
      }));
    }
    return list;
    // The locale re-labels the columns for the column menu.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [orderActions.canBulkDeleteOrders, orderActions.canDeleteOrders, locale]);

  const {
    table, rawData, error, isError, isFetching, isLoading, refetch, pagination,
    selectedIds, clearSelection,
  } = useServerTable({
    columns,
    queryOptions: abandonedCheckoutsQueryOptions(abandonedCheckoutRouteStateToQuery({ ...routeState, search: term })),
    dataSelector: selectCheckouts,
    currentPage: routeState.page,
    currentLimit: routeState.limit,
    onPaginationChange: (page, limit) => onRouteStateChange({ page, limit }),
    onSortingChange: () => undefined,
    enableSorting: false,
  });

  useEffect(() => {
    if (!rawData) return;
    const canonicalPage = getCanonicalPageForPagination(routeState.page, pagination);
    if (canonicalPage !== routeState.page) onRouteStateChange({ page: canonicalPage }, { replace: true });
  }, [onRouteStateChange, pagination, rawData, routeState.page]);

  // A page deeper than the API reaches (an old bookmark) starts the list again.
  const refused = isPagingRefusal(error);
  useEffect(() => {
    if (refused) onRouteStateChange({ page: 1 }, { replace: true });
  }, [onRouteStateChange, refused]);

  // Keep the last opened checkout while the sheet slides closed.
  const [shown, setShown] = useState<AbandonedCheckout | null>(null);
  const onPage = openId
    ? table.getRowModel().rows.find((row) => row.original.id === openId)?.original ?? null
    : null;
  // A link to a checkout this page doesn't hold (another page, or a shared link) reads that checkout.
  const linked = useQuery({
    ...abandonedCheckoutQueryOptions(openId ?? ""),
    enabled: openId !== null && rawData !== undefined && onPage === null,
  });
  const openCheckout = onPage ?? (openId && linked.data?.id === openId ? linked.data : null);
  const gone = openId !== null && onPage === null && linked.isError && isAdminApiNotFoundError(linked.error);
  useEffect(() => {
    if (openCheckout) setShown(openCheckout);
  }, [openCheckout]);
  // The list's page and sort are retained by the route (retainSearchParams).
  const closeSheet = () => void navigate({ to: "/admin/orders/abandoned", replace: true });

  const hostedInDelete = (deleteIds ?? []).filter((id) => {
    const row = table.getRowModel().rows.find((candidate) => candidate.original.id === id);
    return row ? displayOf(row.original).kind === "stale_hosted_payment_order" : false;
  }).length;

  const performDelete = async () => {
    if (!deleteIds || deleting) return;
    if (!orderActions.canDeleteOrders) {
      toast.error(t("noPermission"));
      setDeleteIds(null);
      return;
    }
    setDeleting(true);
    try {
      await apiData(deleteApiV1AdminAbandonedCheckouts({ body: { ids: deleteIds } }));
      toast.success(t(pluralKey<OrderListAbandonedMessageKey>("checkoutsDeleted", deleteIds.length)));
      clearSelection();
      void queryClient.invalidateQueries({ queryKey: queryKeys.abandonedCheckouts.all });
    } catch {
      toast.error(t("deleteFailed"));
    } finally {
      setDeleting(false);
      setDeleteIds(null);
    }
  };

  const mobileCardRenderer = useCallback(
    (row: Row<AbandonedCheckout>) => (
      <div className="flex items-start gap-1 py-1 pe-3">
        {orderActions.canBulkDeleteOrders ? (
          <label className="flex size-11 shrink-0 items-center justify-center">
            <Checkbox
              checked={row.getIsSelected()}
              onCheckedChange={() => row.toggleSelected()}
              aria-label={tr("select", { name: checkoutReference(row.original.checkoutId || row.original.id) })}
            />
          </label>
        ) : null}
        <div className="min-w-0 flex-1 space-y-1 py-2 ps-2">
          <div className="flex items-baseline gap-2 text-body">
            <span className="min-w-0 flex-1"><CustomerCell checkout={row.original} /></span>
            <TotalCell checkout={row.original} />
          </div>
          <div className="flex flex-wrap items-center gap-2 text-body text-muted-foreground">
            <Reference checkout={row.original} />
            <ListDate value={row.original.updatedAt} />
            <StageBadge checkout={row.original} />
          </div>
        </div>
      </div>
    ),
    [orderActions.canBulkDeleteOrders, tr],
  );

  const bulkDelete = orderActions.canBulkDeleteOrders ? (
    <Button variant="destructive" onClick={() => setDeleteIds([...selectedIds])} disabled={deleting}>
      <Trash2 className="h-4 w-4" />
      {t("delete")}
    </Button>
  ) : null;
  const deleteCount = deleteIds?.length ?? 0;
  // No checkout was ever left: an empty state (E1), not a table of nothing.
  const nothingYet = !isLoading && !isError && !term && routeState.page === 1 && table.getRowModel().rows.length === 0;

  return (
    <>
      {nothingYet ? (
        <EmptyState card={false} icon={ShoppingBag} title={t("abandonedEmptyTitle")} description={t("abandonedEmptyBody")} />
      ) : (
      <DataTable
        variant="bare"
        getRowHref={(checkout) => `/admin/orders/abandoned/${encodeURIComponent(checkout.id)}`}
        table={table}
        isFetching={isFetching}
        isLoading={isLoading}
        error={isError ? error : null}
        onRetry={() => void refetch()}
        what={t("checkoutsLabel")}
        itemLabel={t("checkoutsLabel")}
        mobileCardRenderer={mobileCardRenderer}
        totalIsCapped={pagination.totalIsCapped === true}
        layoutKey="abandoned-checkouts"
        sortMenu={(
          <DataTableSortMenu
            fields={[
              { id: "updatedAt", label: t("checkoutSortField.updatedAt"), descLabel: t("checkoutSort.updatedAt:desc"), ascLabel: t("checkoutSort.updatedAt:asc"), desc: true },
              { id: "customerPhone", label: t("checkoutSort.customerPhone:asc"), directions: 1, desc: false },
              { id: "checkoutId", label: t("checkoutSort.checkoutId:asc"), directions: 1, desc: false },
            ]}
            value={{ id: routeState.sort, desc: routeState.order === "desc" }}
            defaultLabel={false}
            onChange={(next) => onRouteStateChange({
              sort: (next?.id ?? "updatedAt") as AbandonedCheckoutListState["sort"],
              order: next?.desc === false ? "asc" : "desc",
              page: 1,
            })}
          />
        )}
        toolbar={<DataTableToolbar
            searchValue={term}
            onSearchChange={(value) => {
              setTerm(value);
              onRouteStateChange({ page: 1 }, { replace: true });
            }}
            searchPlaceholder={t("searchCheckouts")}
            bulkBar={selectedIds.length > 0 ? (
              <IndexBulkBar status={tr("selected", { count: selectedIds.length })} actions={bulkDelete} onClear={clearSelection} />
            ) : undefined}
          />}
        emptyState={term ? (
          <FilteredEmptyState title={t("noMatchCheckouts")} onClearFilters={() => setTerm("")} />
        ) : (
          <FilteredEmptyState title={t("abandonedEmptyTitle")} description={t("abandonedEmptyBody")} />
        )}
      />
      )}

      <ConfirmDialog
        open={deleteIds !== null}
        onOpenChange={(open) => {
          if (!open && !deleting) setDeleteIds(null);
        }}
        title={t(pluralKey<OrderListAbandonedMessageKey>("deleteCheckoutsTitle", deleteCount), { count: deleteCount })}
        description={hostedInDelete > 0 ? `${tr("deleteBody")} ${t("hostedDeleteNote")}` : tr("deleteBody")}
        confirmLabel={t("delete")}
        cancelLabel={tr("cancel")}
        isLoading={deleting}
        loadingLabel={tr("working")}
        onConfirm={() => void performDelete()}
      />

      <CheckoutSheet
        checkout={gone ? null : openCheckout ?? shown}
        open={openCheckout !== null || gone}
        gone={gone}
        canCreateOrder={orderActions.canCreateOrders}
        onClose={closeSheet}
      />
    </>
  );
}
