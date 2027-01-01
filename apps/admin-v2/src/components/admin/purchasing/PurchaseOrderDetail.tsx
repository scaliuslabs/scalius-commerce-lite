import { PresenceSlot, presenceKey } from "~/lib/realtime/store";
import { seededName } from "~/lib/seeded-names";
import { ReadOnlyNotice } from "~/components/admin/states/ReadOnlyNotice";
import { useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { toast } from "~/lib/toast";
import { ChevronDown, Download, Printer, XCircle } from "lucide-react";
import { PageHeader } from "~/components/admin/resource/PageHeader";
import { ConfirmDialog } from "~/components/admin/shared/ConfirmDialog";
import { useActorText } from "~/components/admin/shared/ActorName";
import { typedActor } from "~/lib/actor";
import { useStoreIdentity } from "~/components/admin/layout/store-identity";
import { Button } from "~/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "~/components/ui/card";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "~/components/ui/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "~/components/ui/dropdown-menu";
import { Input } from "~/components/ui/input";
import { Progress } from "~/components/ui/progress";
import { Textarea } from "~/components/ui/textarea";
import { useRecordDialog } from "~/hooks/use-record-dialog";
import { useCatalogActionPermissions } from "~/hooks/use-catalog-action-permissions";
import { formatNumber, useLocale, useMessages } from "~/i18n";
import { purchasingMessages } from "~/i18n/purchasing";
import { resourceMessages } from "~/i18n/resource";
import {
  purchaseOrderQueryOptions,
  usePurchaseOrderStatus,
  useSavePurchaseOrder,
  type PurchaseOrder,
} from "~/lib/api-query-options/purchasing";
import { getDecimalPlaces } from "@scalius/shared/currency";
import { extraCostsBody, extraCostsOf, extraCostValid } from "./purchase-order-draft";
import { downloadPurchaseOrderCsv } from "./purchase-order-export";
import { printPurchaseOrder } from "./PurchaseOrderPrint";
import { formatDay, formatMoment, lineName } from "./purchasing-format";
import { isOpenPurchaseOrder, purchaseOrderArrival, PurchaseOrderStatusBadge, receivedText } from "./purchasing-status";
import { CostInput } from "~/components/admin/shared/MoneyInput";
import { Fact, LineProduct, SummaryRow, usePurchaseMoney, useUnitsText } from "./purchasing-ui";
import { PurchasingProblemBanner, readPurchasingProblem } from "./purchasing-problem";
import { LINE_NAME_WIDTH } from "~/components/admin/shared/LineTable";
import { DOCUMENT_KINDS, DocumentColumns, DocumentLines, NotesCard, useDocumentProblem } from "./stock-document";
import { SupplierPicker, type SupplierChoice } from "./SupplierPicker";
import { DateInput } from "~/components/ui/date-input";
import { Field, FieldRow } from "~/components/ui/field";
import { Page } from "~/components/admin/resource/Page";

type DialogName = "details" | "cancel" | null;

/**
 * A purchase order after it was ordered (or a draft for staff who can't
 * edit): what was ordered and what arrived, the receipts, the supplier and
 * the totals. Receive and Cancel act on it; the supplier, dates, reference,
 * notes and extra costs stay editable while units are still to come.
 */
export function PurchaseOrderDetail({ order, onReload }: { order: PurchaseOrder; onReload: () => Promise<void> }) {
  const t = useMessages(purchasingMessages);
  const { inventory: { canManageOperations: canEdit, canDraftPurchaseOrders, canViewCosts } } = useCatalogActionPermissions();
  const money = usePurchaseMoney(order.currency);
  const locale = useLocale();
  const store = useStoreIdentity();
  const unitsText = useUnitsText();
  const status = usePurchaseOrderStatus();
  const [dialog, setDialog] = useState<DialogName>(null);
  const [detailsSession, setDetailsSession] = useState(0);
  const { clear, fail, banner } = useDocumentProblem("purchase-order", onReload);
  const problem = banner(t("purchaseOrderFailed"));
  const [exporting, setExporting] = useState(false);
  const open = isOpenPurchaseOrder(order.status);
  const cancellable = canEdit && (open || order.status === "draft");
  // Part of it arrived: only the rest is called off, and the order was received.
  const rest = order.status === "partially_received";
  // The details carry the extra costs: editing them needs to see costs.
  const editable = canDraftPurchaseOrders && (open || order.status === "draft");
  const arrival = purchaseOrderArrival(order);
  const arrived = receivedText(t, "receivedProgress", arrival);
  const progress = order.quantity > 0 ? Math.round((arrival.received / order.quantity) * 100) : 0;

  const exportCsv = async () => {
    if (exporting) return;
    setExporting(true);
    try {
      await downloadPurchaseOrderCsv(order);
    } catch {
      toast.error(t("exportFailed"));
    } finally {
      setExporting(false);
    }
  };

  const print = () => {
    const printed = printPurchaseOrder({ order, storeName: store.name || store.host, t, money, lang: locale });
    if (!printed) toast.error(t("popupBlocked"));
  };

  const cancel = () => {
    status.mutate({ id: order.id, revision: order.revision, action: "cancel" }, {
      onSuccess: () => {
        toast.success(t(rest ? "restCancelled" : "purchaseOrderCancelled"));
        clear();
        setDialog(null);
      },
      onError: (error) => {
        setDialog(null);
        fail(error);
      },
    });
  };

  const editButton = editable ? (
    <Button
      type="button"
      variant="link"
      size="sm"
      onClick={() => {
        setDetailsSession((current) => current + 1);
        setDialog("details");
      }}
    >
      {t("edit")}
    </Button>
  ) : null;

  return (
    <Page data-presence-root={presenceKey("purchase-order", order.id)} width="detail">
      <PageHeader
        presence={<PresenceSlot presenceKey={presenceKey("purchase-order", order.id)} revision={order.revision} dirty={false} readOnly={!canEdit} />}
        backTo="/admin/inventory/purchase-orders"
        title={order.displayNumber}
        status={<PurchaseOrderStatusBadge status={order.status} />}
        actions={(
          <>
            {/* The printout and the CSV are the supplier's copy, with every cost. */}
            {canViewCosts || cancellable ? (
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button type="button" variant="outline" loading={exporting}>
                    {t("moreActions")}
                    <ChevronDown />
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end">
                  {canViewCosts ? (
                    <>
                      <DropdownMenuItem onSelect={print}>
                        <Printer />
                        {t("print")}
                      </DropdownMenuItem>
                      <DropdownMenuItem onSelect={() => void exportCsv()}>
                        <Download />
                        {t("exportCsv")}
                      </DropdownMenuItem>
                    </>
                  ) : null}
                  {cancellable ? (
                    <>
                      {canViewCosts ? <DropdownMenuSeparator /> : null}
                      <DropdownMenuItem variant="destructive" onSelect={() => setDialog("cancel")}>
                        <XCircle />
                        {t(rest ? "cancelRest" : "cancelPurchaseOrder")}
                      </DropdownMenuItem>
                    </>
                  ) : null}
                </DropdownMenuContent>
              </DropdownMenu>
            ) : null}
            {canEdit && open ? (
              <Button asChild>
                <Link to="/admin/inventory/purchase-orders/$purchaseOrderId/receive" params={{ purchaseOrderId: order.id }}>
                  {t("receive")}
                </Link>
              </Button>
            ) : null}
          </>
        )}
      />
      {!canEdit ? (
        <ReadOnlyNotice />
      ) : null}
      {problem ? <div className="mb-4">{problem}</div> : null}

      <DocumentColumns
        main={(
          <>
          <Card>
            <CardHeader className="gap-2">
              <div className="flex flex-wrap items-baseline justify-between gap-2">
                <CardTitle>{t("products")}</CardTitle>
                <span className="text-body text-muted-foreground tabular-nums">{arrived}</span>
              </div>
              <Progress value={progress} aria-label={arrived} />
            </CardHeader>
            <PurchaseOrderLines order={order} showCosts={canViewCosts} />
          </Card>
          <ReceiptsCard order={order} showCosts={canViewCosts} />
          </>
        )}
        side={(
          <>
          <Card>
            <CardHeader className="flex-row items-center justify-between gap-2">
              <CardTitle>{t("supplier")}</CardTitle>
              {editButton}
            </CardHeader>
            <CardContent className="space-y-0.5">
              {order.supplier ? (
                <>
                  <p className="text-body font-medium">{order.supplier.name}</p>
                  {order.supplier.contactName ? <p className="text-body">{order.supplier.contactName}</p> : null}
                  {order.supplier.phone ? <p className="font-mono text-body">{order.supplier.phone}</p> : null}
                  {order.supplier.email ? <p className="break-all text-body text-muted-foreground">{order.supplier.email}</p> : null}
                </>
              ) : (
                <p className="text-body text-muted-foreground">{t("noSupplier")}</p>
              )}
            </CardContent>
          </Card>

          <Card>
            <CardHeader className="flex-row items-center justify-between gap-2">
              <CardTitle>{t("details")}</CardTitle>
              {editButton}
            </CardHeader>
            <CardContent>
              <dl className="space-y-3">
                <Fact label={t("destination")}>{seededName(order.destination)}</Fact>
                <Fact label={t("expectedArrival")}>{formatDay(order.expectedOn) ?? t("notSet")}</Fact>
                <Fact label={t("reference")}>{order.reference ?? t("none")}</Fact>
                <Fact label={t("createdOn")}>{formatMoment(order.createdAt) ?? "—"}</Fact>
                {order.orderedAt ? <Fact label={t("orderedOn")}>{formatMoment(order.orderedAt)}</Fact> : null}
                {order.receivedAt ? <Fact label={t("receivedOn")}>{formatMoment(order.receivedAt)}</Fact> : null}
                {order.cancelledAt ? <Fact label={t("cancelledOn")}>{formatMoment(order.cancelledAt)}</Fact> : null}
              </dl>
            </CardContent>
          </Card>

          {canViewCosts ? (
            <Card>
              <CardHeader>
                <CardTitle>{t("costSummary")}</CardTitle>
              </CardHeader>
              <CardContent>
                <dl className="space-y-3">
                  <SummaryRow label={t("subtotal")} detail={unitsText(order.quantity)}>{money(order.subtotalMinor)}</SummaryRow>
                  <SummaryRow label={t("shipping")}>{money(order.shippingMinor)}</SummaryRow>
                  <SummaryRow label={t("otherCosts")}>{money(order.otherCostsMinor)}</SummaryRow>
                  <SummaryRow label={t("tax")}>{money(order.taxMinor)}</SummaryRow>
                  <SummaryRow label={t("total")} strong divided>{money(order.totalMinor)}</SummaryRow>
                </dl>
              </CardContent>
            </Card>
          ) : null}

          <NotesCard notes={order.notes} />
          </>
        )}
      />

      <PurchaseOrderDetailsDialog
        key={detailsSession}
        order={order}
        open={dialog === "details" && editable}
        onOpenChange={(next) => setDialog(next ? "details" : null)}
      />
      <ConfirmDialog
        open={dialog === "cancel" && cancellable}
        onOpenChange={status.guardClose((next) => { if (!next) setDialog(null); })}
        title={t(rest ? "cancelRestTitle" : "cancelPurchaseOrderTitle", { number: order.displayNumber })}
        description={t(rest ? "cancelRestBody" : "cancelPurchaseOrderBody", { count: order.openQuantity })}
        confirmLabel={t(rest ? "cancelRest" : "cancelPurchaseOrder")}
        cancelLabel={t("keepPurchaseOrder")}
        isLoading={status.isPending}
        onConfirm={cancel}
      />
    </Page>
  );
}

/** Ordered, received and (with "View product costs") cost per line. */
function PurchaseOrderLines({ order, showCosts }: { order: PurchaseOrder; showCosts: boolean }) {
  const t = useMessages(purchasingMessages);
  const money = usePurchaseMoney(order.currency);
  const costHint = (line: PurchaseOrder["lines"][number]) =>
    line.currentCostMinor !== null && line.currentCostMinor !== line.unitCostMinor
      ? <span className="block text-muted-foreground">{t("costNow", { amount: money(line.currentCostMinor) })}</span>
      : null;

  return (
    <DocumentLines
      lines={order.lines}
      columns={[
        { key: "product", head: t("colProduct"), width: LINE_NAME_WIDTH, cell: (line) => <LineProduct line={line} retired={line.retired} /> },
        { key: "received", head: t("colReceived"), width: { en: 104, bn: 160 }, numeric: true, cell: (line) => t("receivedOf", { received: line.receivedQuantity, total: line.quantity }) },
        showCosts ? { key: "cost", head: t("colCost"), width: 136, numeric: true, cell: (line) => <>{money(line.unitCostMinor)}{costHint(line)}</> } : null,
        showCosts ? { key: "total", head: t("colLineTotal"), width: 120, numeric: true, cell: (line) => money(line.quantity * line.unitCostMinor) } : null,
      ]}
      stacked={(line) => (
        <div className="space-y-1">
          <LineProduct line={line} retired={line.retired} />
          <p className="flex flex-wrap justify-between gap-x-4 text-body tabular-nums">
            <span className="text-muted-foreground">{t("receivedOf", { received: line.receivedQuantity, total: line.quantity })}</span>
            {showCosts ? <span>{formatNumber(line.quantity)} × {money(line.unitCostMinor)} = {money(line.quantity * line.unitCostMinor)}</span> : null}
          </p>
          {showCosts ? <p className="text-body tabular-nums">{costHint(line)}</p> : null}
        </div>
      )}
    />
  );
}

/** Each receipt, newest first: when, who, which lines, and any cost it moved. */
function ReceiptsCard({ order, showCosts }: { order: PurchaseOrder; showCosts: boolean }) {
  const t = useMessages(purchasingMessages);
  const money = usePurchaseMoney(order.currency);
  const lines = new Map(order.lines.map((line) => [line.id, line]));
  const receipts = [...order.receipts].reverse();
  const actorText = useActorText(receipts.map(typedActor));
  return (
    <Card>
      <CardHeader>
        <CardTitle>{t("receipts")}</CardTitle>
      </CardHeader>
      {receipts.length === 0 ? (
        <CardContent><p className="text-body text-muted-foreground">{t("noReceipts")}</p></CardContent>
      ) : (
        <ul className="divide-y border-t">
          {receipts.map((receipt) => (
            <li key={receipt.operationKey} className="space-y-1 px-4 py-3">
              <p className="text-body text-muted-foreground">
                {t("receiptBy", { date: formatMoment(receipt.createdAt) ?? "—", name: actorText(typedActor(receipt)) })}
              </p>
              <ul className="space-y-1">
                {receipt.lines.map((entry) => {
                  const line = lines.get(entry.lineId);
                  return (
                    <li key={entry.lineId} className="flex items-baseline justify-between gap-x-4 text-body">
                      <span className="min-w-0">
                        {line ? lineName(line, t("unknownProduct")) : null}{" "}
                        <span className="font-mono wrap-anywhere text-muted-foreground">{entry.sku}</span>
                      </span>
                      <span className="shrink-0 tabular-nums">
                        {t("receiptLine", { count: entry.quantity })}
                        {showCosts && entry.costUpdated && entry.costBeforeMinor !== entry.costAfterMinor && entry.costAfterMinor !== null ? (
                          <span className="text-muted-foreground">
                            {" · "}
                            {t("costChange", { before: entry.costBeforeMinor === null ? "—" : money(entry.costBeforeMinor), after: money(entry.costAfterMinor) })}
                          </span>
                        ) : null}
                      </span>
                    </li>
                  );
                })}
              </ul>
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}

/**
 * The fields that stay editable once ordered: supplier, expected date,
 * reference, notes and the extra costs. Re-keyed per opening.
 */
function PurchaseOrderDetailsDialog({ order, open, onOpenChange }: {
  order: PurchaseOrder;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const t = useMessages(purchasingMessages);
  const r = useMessages(resourceMessages);
  const decimals = getDecimalPlaces(order.currency);
  const save = useSavePurchaseOrder();
  const queryClient = useQueryClient();
  const form = useRecordDialog(order, {
    open,
    onOpenChange,
    toDraft: (from) => ({
      supplier: from!.supplier ? { id: from!.supplier.id, name: from!.supplier.name } as SupplierChoice : null,
      expectedOn: from!.expectedOn ?? "",
      reference: from!.reference ?? "",
      notes: from!.notes ?? "",
      costs: extraCostsOf(from),
    }),
    revisionOf: (from) => from.revision,
    latest: () => queryClient.fetchQuery({ ...purchaseOrderQueryOptions(order.id), staleTime: 0 }),
    send: (_draft, from, changed) => save.mutateAsync({
      id: from!.id,
      revision: from!.revision,
      body: changed((draft) => ({
        supplierId: draft.supplier?.id ?? null,
        expectedOn: draft.expectedOn || null,
        reference: draft.reference.trim() || null,
        notes: draft.notes.trim() || null,
        ...extraCostsBody(draft.costs, decimals),
      })),
    }),
    coupled: { supplier: ["supplier"] },
    fields: (path) => `po-details-${path === "expectedOn" ? "expected" : path.replace("costs.", "")}`,
    show: (path, value) => (path === "supplier" ? (value as SupplierChoice | null)?.name : undefined),
    onSaved: () => toast.success(t("detailsSaved")),
  });
  const { supplier, expectedOn, reference, notes, costs } = form.draft;
  const edit = (patch: Partial<typeof form.draft>) => form.setDraft((current) => ({ ...current, ...patch }));
  const costsValid = Object.values(costs).every((cost) => extraCostValid(cost, decimals));

  const submit = () => {
    if (costsValid) form.submit();
  };

  return (
    <Dialog open={open} onOpenChange={(next) => (next ? onOpenChange(true) : form.busy || form.onClose())}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{t("editDetails")}</DialogTitle>
          <DialogDescription>{order.displayNumber}</DialogDescription>
        </DialogHeader>
        <form
          id="purchase-order-details-form"
          method="post"
          noValidate
          className="space-y-4"
          onSubmit={(event) => {
            event.preventDefault();
            submit();
          }}
        >
          <PurchasingProblemBanner problem={form.error ? readPurchasingProblem(form.error) : null} staleText={t(DOCUMENT_KINDS["purchase-order"].changed)} failedText={t("purchaseOrderSaveFailed")} />
          <Field id="po-details-supplier" label={t("supplier")}>
            <SupplierPicker id="po-details-supplier" value={supplier} onChange={(next) => edit({ supplier: next })} canAdd />
          </Field>
          <FieldRow>
            <Field id="po-details-expected" label={t("expectedArrival")}>
              <DateInput id="po-details-expected" value={expectedOn} onValueChange={(next) => edit({ expectedOn: next })} />
            </Field>
            <Field id="po-details-reference" label={t("reference")}>
              <Input
                id="po-details-reference"
                maxLength={100}
                autoComplete="off"
                value={reference}
                onChange={(event) => edit({ reference: event.target.value })}
              />
            </Field>
          </FieldRow>
          <div className="grid gap-4 sm:grid-cols-3">
            {(["shipping", "otherCosts", "tax"] as const).map((key) => (
              <Field key={key} id={`po-details-${key}`} label={t(key)}>
                <CostInput
                  id={`po-details-${key}`}
                  value={costs[key]}
                  placeholder="0"
                  aria-invalid={extraCostValid(costs[key], decimals) ? undefined : true}
                  onValueChange={(value) => edit({ costs: { ...costs, [key]: value } })}
                />
              </Field>
            ))}
          </div>
          {!costsValid ? <p className="text-body text-destructive">{t("fixCosts")}</p> : null}
          <Field id="po-details-notes" label={t("notes")}>
            <Textarea id="po-details-notes" rows={3} maxLength={2000} value={notes} onChange={(event) => edit({ notes: event.target.value })} />
          </Field>
        </form>
        <DialogFooter>
          <Button type="button" variant="outline" disabled={form.busy} onClick={form.onClose}>{r("cancel")}</Button>
          <Button type="submit" form="purchase-order-details-form" disabled={!costsValid} loading={form.busy}>{r("save")}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
