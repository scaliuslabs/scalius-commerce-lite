import { seededName } from "~/lib/seeded-names";
import { useMemo } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { X } from "lucide-react";
import { getDecimalPlaces } from "@scalius/shared/currency";
import { Button } from "~/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "~/components/ui/card";
import { Input } from "~/components/ui/input";
import { Label } from "~/components/ui/label";
import { NumberInput } from "~/components/ui/number-input";
import { SearchableSelect } from "~/components/ui/searchable-select";
import { Textarea } from "~/components/ui/textarea";
import { useCurrency } from "~/hooks/use-currency";
import { useMessages } from "~/i18n";
import { purchasingMessages } from "~/i18n/purchasing";
import { resourceMessages } from "~/i18n/resource";
import { inventoryLocationsQueryOptions } from "~/lib/api-query-options/inventory-locations";
import {
  PURCHASING_MAX_LINES,
  purchaseOrderQueryOptions,
  useDeletePurchaseOrder,
  usePurchaseOrderStatus,
  useSavePurchaseOrder,
  type PurchaseOrder,
  type PurchaseOrderBody,
} from "~/lib/api-query-options/purchasing";
import { documentTotals, lineTotal } from "./document-math";
import {
  draftBody,
  draftFromOrder,
  lineFromVariant,
  validateDraft,
  type DraftValidation,
  type PurchaseOrderDraft,
  type PurchaseOrderDraftLine,
} from "./purchase-order-draft";
import { lineName } from "./purchasing-format";
import { PurchaseOrderStatusBadge } from "./purchasing-status";
import { CostInput } from "~/components/admin/shared/MoneyInput";
import { LineProduct, SummaryRow, useUnitsText } from "./purchasing-ui";
import { SkuPicker } from "./SkuPicker";
import { LINE_NAME_WIDTH } from "~/components/admin/shared/LineTable";
import { DocumentLines } from "./stock-document";
import { StockDocumentEditorPage, useStockDocumentEditor } from "./stock-document-editor";
import { SupplierPicker } from "./SupplierPicker";
import { DateInput } from "~/components/ui/date-input";
import { Field } from "~/components/ui/field";

/**
 * Create a purchase order or edit its draft (Shopify's PO editor): supplier,
 * destination, shipment details, the products with quantity and cost per
 * item, the extra costs and the totals. Save draft keeps it editable; Mark as
 * ordered saves any edits first, then makes its lines incoming stock.
 */
export function PurchaseOrderEditor({ order }: {
  /** The draft being edited; null creates one. */
  order: PurchaseOrder | null;
}) {
  const t = useMessages(purchasingMessages);
  const { fmt, code } = useCurrency();
  const decimals = getDecimalPlaces(order?.currency ?? code);
  const unitsText = useUnitsText();
  const locations = useQuery(inventoryLocationsQueryOptions()).data;
  const activeLocations = useMemo(() => locations?.filter((location) => location.status === "active") ?? [], [locations]);
  const defaultLocation = activeLocations.find((location) => location.isDefault) ?? activeLocations[0] ?? null;

  const save = useSavePurchaseOrder();
  const status = usePurchaseOrderStatus();
  const queryClient = useQueryClient();
  const editor = useStockDocumentEditor<PurchaseOrder, PurchaseOrderDraft, PurchaseOrderDraftLine, PurchaseOrderBody>({
    kind: "purchase-order",
    document: order,
    toDraft: draftFromOrder,
    validate: (draft) => {
      const { valid, lines } = validateDraft(draft, decimals);
      return { valid, line: lines.keys().next().value };
    },
    body: (draft) => draftBody(draft, decimals),
    save: save.mutateAsync,
    latest: async (id) => {
      const found = await queryClient.fetchQuery({ ...purchaseOrderQueryOptions(id), staleTime: 0 });
      return found.status === "draft" ? found : null;
    },
    act: (target) => status.mutateAsync({ ...target, action: "order" }),
    text: { acted: t("markedOrdered"), saveFailed: t("purchaseOrderSaveFailed"), actFailed: t("purchaseOrderFailed") },
    remove: useDeletePurchaseOrder(),
  });
  const { draft, update, showErrors } = editor;
  const validation = validateDraft(draft, decimals);
  const totals = documentTotals(draft.lines, [draft.shipping, draft.otherCosts, draft.tax], decimals);
  const destinationId = draft.destinationId || order?.destination.id || defaultLocation?.id || "";
  const destination = activeLocations.find((location) => location.id === destinationId) ?? order?.destination ?? defaultLocation;
  const destinationName = destination ? seededName(destination) : "";

  const extraCostRow = (key: "shipping" | "otherCosts" | "tax") => (
    <div className="flex items-center justify-between gap-4">
      <Label htmlFor={`po-${key}`}>{t(key)}</Label>
      {/* eslint-disable-next-line no-restricted-syntax -- a totals row, not a stacked field */}
      <CostInput
        id={`po-${key}`}
        className="w-32 shrink-0"
        value={draft[key]}
        placeholder="0"
        aria-invalid={showErrors && validation.extras[key] ? true : undefined}
        onValueChange={(value) => update({ [key]: value })}
      />
    </div>
  );

  return (
    <StockDocumentEditorPage
      editor={editor}
      title={t("newPurchaseOrder")}
      displayNumber={order?.displayNumber}
      status={order ? <PurchaseOrderStatusBadge status={order.status} /> : null}
      actLabel={t("markOrdered")}
      onAct={() => { if (editor.checkAct()) void editor.runAct(); }}
      main={(
        <>
          <Card>
            <CardContent className="grid gap-4 pt-4 sm:grid-cols-2">
              <Field id="po-supplier" label={t("supplier")}>
                <SupplierPicker
                  id="po-supplier"
                  value={draft.supplier}
                  onChange={(supplier) => update({ supplier })}
                  canAdd
                />
              </Field>
              <Field id={activeLocations.length > 1 ? "po-destination" : undefined} label={t("destination")} help={t("destinationHelp")}>
                {activeLocations.length > 1 ? (
                  <SearchableSelect
                    id="po-destination"
                    triggerClassName="w-full"
                    value={destinationId}
                    onValueChange={(value) => {
                      if (activeLocations.some((location) => location.id === value)) update({ destinationId: value });
                    }}
                    options={activeLocations.map((location) => ({ value: location.id, label: seededName(location) }))}
                  />
                ) : (
                  <p className="flex min-h-9 items-center text-body">{destinationName || "—"}</p>
                )}
              </Field>
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle>{t("shipmentDetails")}</CardTitle>
            </CardHeader>
            <CardContent className="grid gap-4 sm:grid-cols-2">
              <Field id="po-expected" label={t("expectedArrival")}>
                <DateInput
                  id="po-expected"
                  value={draft.expectedOn}
                  onValueChange={(expectedOn) => update({ expectedOn })}
                />
              </Field>
              <Field id="po-reference" label={t("reference")} help={t("referenceHelp")}>
                <Input
                  id="po-reference"
                  maxLength={100}
                  autoComplete="off"
                  value={draft.reference}
                  aria-describedby="po-reference-help"
                  onChange={(event) => update({ reference: event.target.value })}
                />
              </Field>
            </CardContent>
          </Card>

          <PurchaseOrderLinesCard editor={editor} validation={validation} decimals={decimals} />
        </>
      )}
      side={(
        <>
          <Card>
            <CardHeader>
              <CardTitle>{t("costSummary")}</CardTitle>
            </CardHeader>
            <CardContent className="space-y-3">
              <dl className="space-y-3">
                <SummaryRow label={t("subtotal")} detail={unitsText(totals.units)}>{fmt(totals.subtotal)}</SummaryRow>
              </dl>
              {extraCostRow("shipping")}
              {extraCostRow("otherCosts")}
              {extraCostRow("tax")}
              {showErrors && (validation.extras.shipping || validation.extras.otherCosts || validation.extras.tax) ? (
                <p className="text-body text-destructive">{t("fixCosts")}</p>
              ) : null}
              <dl className="border-t pt-3">
                <SummaryRow label={t("total")} strong>{fmt(totals.total)}</SummaryRow>
              </dl>
              <p className="text-body text-muted-foreground">{t("extraCostsHelp")}</p>
            </CardContent>
          </Card>
          <Card>
            <CardHeader>
              <CardTitle>{t("notes")}</CardTitle>
            </CardHeader>
            <CardContent>
              <Field id="po-notes" help={t("notesHelp")}>
              <Textarea
                id="po-notes"
                aria-label={t("notes")}
                rows={4}
                maxLength={2000}
                value={draft.notes}
                aria-describedby="po-notes-help"
                onChange={(event) => update({ notes: event.target.value })}
              />
              </Field>
            </CardContent>
          </Card>
        </>
      )}
    />
  );
}

/** The products being ordered: add by search, then quantity and cost per item per line. */
function PurchaseOrderLinesCard({ editor, validation, decimals }: {
  editor: ReturnType<typeof useStockDocumentEditor<PurchaseOrder, PurchaseOrderDraft, PurchaseOrderDraftLine, PurchaseOrderBody>>;
  validation: DraftValidation;
  decimals: number;
}) {
  const { draft: { lines }, showErrors, addedIds } = editor;
  const t = useMessages(purchasingMessages);
  const r = useMessages(resourceMessages);
  const { fmt } = useCurrency();
  const full = lines.length >= PURCHASING_MAX_LINES;

  const problemsOf = (line: PurchaseOrderDraftLine) => {
    const problems = validation.lines.get(line.variantId);
    return {
      quantity: Boolean(problems?.quantity) && (showErrors || line.quantity !== null),
      cost: Boolean(problems?.cost) && (showErrors || line.unitCost !== null),
    };
  };

  const fields = (line: PurchaseOrderDraftLine) => {
    const name = lineName(line, t("unknownProduct"));
    const problems = problemsOf(line);
    const errorId = `po-line-${line.variantId}-error`;
    return {
      quantity: (
        <NumberInput
          integer
          className="w-20"
          value={line.quantity}
          aria-label={t("quantityFor", { name })}
          aria-invalid={problems.quantity ? true : undefined}
          aria-describedby={problems.quantity || problems.cost ? errorId : undefined}
          onValueChange={(quantity) => editor.updateLine(line.variantId, { quantity })}
        />
      ),
      cost: (
        <CostInput
          className="w-40 sm:w-32"
          value={line.unitCost}
          placeholder="0"
          aria-label={t("costFor", { name })}
          aria-invalid={problems.cost ? true : undefined}
          aria-describedby={problems.quantity || problems.cost ? errorId : undefined}
          onValueChange={(unitCost) => editor.updateLine(line.variantId, { unitCost })}
        />
      ),
      costHint: line.currentCost !== null && line.currentCost !== line.unitCost
        ? <span className="text-body text-muted-foreground tabular-nums">{t("costNow", { amount: fmt(line.currentCost) })}</span>
        : null,
      total: (() => {
        const total = lineTotal(line.quantity, line.unitCost, decimals);
        return <span className="tabular-nums">{total === null ? "—" : fmt(total)}</span>;
      })(),
      remove: (
        <Button type="button" variant="ghost" size="icon-line" aria-label={t("removeLine", { name })} onClick={() => editor.removeLine(line.variantId)}>
          <X />
        </Button>
      ),
      error: problems.quantity || problems.cost ? (
        <p id={errorId} className="text-body text-destructive">
          {[problems.quantity ? t("quantityInvalid") : null, problems.cost ? t("costInvalid") : null].filter(Boolean).join(" ")}
        </p>
      ) : null,
    };
  };

  return (
    <Card>
      <CardHeader>
        <CardTitle>{t("products")}</CardTitle>
      </CardHeader>
      <CardContent className="space-y-2">
        <SkuPicker id="po-add-product" addedIds={addedIds} disabled={full} onPick={(variant) => editor.addLine(lineFromVariant(variant))} />
        {full ? <p className="text-body text-muted-foreground">{t("maxLines", { count: PURCHASING_MAX_LINES })}</p> : null}
        {lines.length === 0 ? (
          <p className={showErrors ? "text-body text-destructive" : "text-body text-muted-foreground"}>
            {showErrors ? t("needLines") : t("noLinesYet")}
          </p>
        ) : null}
      </CardContent>
      {lines.length > 0 ? (
        <DocumentLines
          lines={lines}
          reveal={editor.reveal}
          invalidIds={new Set(lines.filter((line) => Object.values(problemsOf(line)).some(Boolean)).map((line) => line.variantId))}
          columns={[
            { key: "product", head: t("colProduct"), width: LINE_NAME_WIDTH, cell: (line) => <><LineProduct line={line} retired={line.retired} />{fields(line).error}</> },
            { key: "quantity", head: t("colQuantity"), width: 104, top: true, cell: (line) => fields(line).quantity },
            { key: "cost", head: t("colCost"), width: 152, top: true, cell: (line) => <div className="space-y-1">{fields(line).cost}{fields(line).costHint}</div> },
            {
              key: "total", head: t("colLineTotal"), width: 120, numeric: true, top: true,
              cell: (line) => <span className="flex h-11 items-center justify-end sm:pointer-fine:h-9">{fields(line).total}</span>,
            },
            { key: "actions", head: r("actions"), width: 52, actions: true, top: true, cell: (line) => <span className="flex h-11 items-center justify-end sm:pointer-fine:h-9">{fields(line).remove}</span> },
          ]}
          stacked={(line) => {
            const field = fields(line);
            return (
              <div className="space-y-2">
                <div className="flex items-start gap-2">
                  <div className="min-w-0 flex-1"><LineProduct line={line} retired={line.retired} /></div>
                  {field.remove}
                </div>
                <div className="space-y-1">
                  <div className="flex flex-wrap items-end gap-3">
                    <div className="space-y-1">
                      <span className="block text-body text-muted-foreground">{t("colQuantity")}</span>
                      {field.quantity}
                    </div>
                    <div className="space-y-1">
                      <span className="block text-body text-muted-foreground">{t("colCost")}</span>
                      {field.cost}
                    </div>
                  </div>
                  <div className="flex flex-wrap items-baseline justify-between gap-x-3 text-body">
                    {field.costHint}
                    <span className="ms-auto"><span className="text-muted-foreground">{t("colLineTotal")}</span> {field.total}</span>
                  </div>
                  {field.error}
                </div>
              </div>
            );
          }}
        />
      ) : null}
    </Card>
  );
}
