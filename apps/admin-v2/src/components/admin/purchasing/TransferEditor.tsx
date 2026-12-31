import { seededName } from "~/lib/seeded-names";
import { useMemo, useState } from "react";
import { Link } from "@tanstack/react-router";
import { useQueries, useQuery, useQueryClient } from "@tanstack/react-query";
import { X } from "lucide-react";
import { ConfirmDialog } from "~/components/admin/shared/ConfirmDialog";
import { Alert, AlertDescription } from "~/components/ui/alert";
import { Button } from "~/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "~/components/ui/card";
import { Input } from "~/components/ui/input";
import { NumberInput } from "~/components/ui/number-input";
import { SearchableSelect } from "~/components/ui/searchable-select";
import { Textarea } from "~/components/ui/textarea";
import { formatNumber, useMessages } from "~/i18n";
import { purchasingMessages } from "~/i18n/purchasing";
import { resourceMessages } from "~/i18n/resource";
import {
  inventoryLocationsQueryOptions,
  productInventoryLevelsQueryOptions,
} from "~/lib/api-query-options/inventory-locations";
import {
  PURCHASING_MAX_LINES,
  transferQueryOptions,
  useDeleteTransfer,
  useSaveTransfer,
  useTransferCommand,
  type Transfer,
  type TransferBody,
} from "~/lib/api-query-options/purchasing";
import { lineName } from "./purchasing-format";
import { TransferStatusBadge } from "./purchasing-status";
import { LineProduct, useUnitsText } from "./purchasing-ui";
import { SkuPicker } from "./SkuPicker";
import { LINE_NAME_WIDTH } from "~/components/admin/shared/LineTable";
import { DocumentLines } from "./stock-document";
import { StockDocumentEditorPage, useStockDocumentEditor } from "./stock-document-editor";
import {
  transferBody,
  transferDraftFrom,
  transferLineFromVariant,
  validateTransferDraft,
  type TransferDraft,
  type TransferDraftLine,
} from "./transfer-draft";
import { DateInput } from "~/components/ui/date-input";
import { Field } from "~/components/ui/field";
import { CommandKeyNotice } from "~/components/admin/shared/CommandKeyNotice";

/** Per-line on-hand at the origin is read per product; past this many products it isn't shown. */
const ON_HAND_PRODUCT_LIMIT = 25;

/**
 * Create a transfer or edit its draft: origin and destination, details and
 * the products with their quantities (and how many the origin holds). Ship
 * saves any edits first, then takes every line out of the origin at once.
 */
export function TransferEditor({ transfer }: { transfer: Transfer | null }) {
  const t = useMessages(purchasingMessages);
  const r = useMessages(resourceMessages);
  const unitsText = useUnitsText();
  const locationsQuery = useQuery(inventoryLocationsQueryOptions());
  const activeLocations = useMemo(
    () => locationsQuery.data?.filter((location) => location.status === "active") ?? [],
    [locationsQuery.data],
  );
  const defaults = useMemo(() => {
    const origin = activeLocations.find((location) => location.isDefault) ?? activeLocations[0];
    const destination = activeLocations.find((location) => location.id !== origin?.id);
    return { originId: origin?.id ?? "", destinationId: destination?.id ?? "" };
  }, [activeLocations]);

  const [confirmShip, setConfirmShip] = useState(false);
  const save = useSaveTransfer();
  const command = useTransferCommand();
  const queryClient = useQueryClient();
  const editor = useStockDocumentEditor<Transfer, TransferDraft, TransferDraftLine, TransferBody>({
    kind: "transfer",
    document: transfer,
    toDraft: (from) => transferDraftFrom(from, defaults),
    // A new transfer starts at the default locations once they load.
    complete: (draft) => ({ ...draft, originId: draft.originId || defaults.originId, destinationId: draft.destinationId || defaults.destinationId }),
    started: (draft) => draft.lines.length > 0 || Boolean(draft.reference || draft.notes || draft.expectedOn),
    validate: (draft) => {
      const { valid, invalidLines } = validateTransferDraft(draft);
      return { valid, line: invalidLines.values().next().value };
    },
    body: transferBody,
    save: save.mutateAsync,
    latest: async (id) => {
      const found = await queryClient.fetchQuery({ ...transferQueryOptions(id), staleTime: 0 });
      return found.status === "draft" ? found : null;
    },
    act: (target) => command.mutateAsync({ ...target, action: "ship" }),
    text: { acted: t("shipped"), saveFailed: t("transferSaveFailed"), actFailed: t("shipFailed") },
    remove: useDeleteTransfer(),
  });
  const { draft, update, showErrors, addedIds } = editor;
  const { originId, destinationId } = draft;
  const validation = validateTransferDraft(draft);
  const origin = activeLocations.find((location) => location.id === originId) ?? (transfer ? { id: transfer.origin.id, name: seededName(transfer.origin) } : null);
  const destination = activeLocations.find((location) => location.id === destinationId) ?? (transfer ? { id: transfer.destination.id, name: seededName(transfer.destination) } : null);
  const totalUnits = draft.lines.reduce((sum, line) => sum + (line.quantity !== null && Number.isSafeInteger(line.quantity) && line.quantity > 0 ? line.quantity : 0), 0);
  const notEnoughLocations = locationsQuery.isSuccess && activeLocations.length < 2 && !transfer;

  // On hand at the origin, per line: one read per product (the product editor's levels).
  const productIds = useMemo(() => [...new Set(draft.lines.map((line) => line.productId))], [draft.lines]);
  const levelQueries = useQueries({
    queries: (productIds.length <= ON_HAND_PRODUCT_LIMIT ? productIds : []).map((productId) => ({
      ...productInventoryLevelsQueryOptions(productId),
      staleTime: 30_000,
    })),
  });
  // Levels list only the locations holding some: a loaded product without a row holds 0 there.
  const loadedProducts = new Set<string>();
  const onHand = new Map<string, number>();
  const movable = new Map<string, number>();
  levelQueries.forEach((query, index) => {
    if (!query.data) return;
    loadedProducts.add(productIds[index]!);
    for (const level of query.data.levels) {
      if (level.locationId !== originId) continue;
      onHand.set(level.variantId, level.onHand);
      movable.set(level.variantId, level.movable);
    }
  });
  const onHandAtOrigin = (line: TransferDraftLine): number | null =>
    loadedProducts.has(line.productId) ? onHand.get(line.variantId) ?? 0 : null;

  const locationOptions = activeLocations.map((location) => ({ value: location.id, label: seededName(location) }));

  const lineInvalid = (line: TransferDraftLine) => validation.invalidLines.has(line.variantId) && (showErrors || line.quantity !== null);
  const lineFields = (line: TransferDraftLine) => {
    const name = lineName(line, t("unknownProduct"));
    const invalid = lineInvalid(line);
    const available = onHandAtOrigin(line);
    const short = available !== null && line.quantity !== null && Number.isSafeInteger(line.quantity) && line.quantity > (movable.get(line.variantId) ?? 0);
    const errorId = `transfer-line-${line.variantId}-error`;
    return {
      quantity: (
        <NumberInput
          integer
          className="w-20"
          value={line.quantity}
          aria-label={t("quantityFor", { name })}
          aria-invalid={invalid ? true : undefined}
          aria-describedby={invalid || short ? errorId : undefined}
          onValueChange={(quantity) => editor.updateLine(line.variantId, { quantity })}
        />
      ),
      onHand: <span className="tabular-nums">{available === null ? "—" : formatNumber(available)}</span>,
      note: invalid ? (
        <p id={errorId} className="text-body text-destructive">{t("quantityInvalid")}</p>
      ) : short && origin ? (
        <p id={errorId} className="text-body text-warning">{
          (movable.get(line.variantId) ?? 0) < (available ?? 0)
            ? t("heldAtOrigin", { count: movable.get(line.variantId) ?? 0, location: seededName(origin) })
            : t("shortAtOrigin", { count: available ?? 0, location: seededName(origin) })
        }</p>
      ) : null,
      remove: (
        <Button type="button" variant="ghost" size="icon-sm" aria-label={t("removeLine", { name })}
          onClick={() => editor.removeLine(line.variantId)}
        >
          <X />
        </Button>
      ),
    };
  };

  const full = draft.lines.length >= PURCHASING_MAX_LINES;
  const originHeading = origin ? seededName(origin) : t("colAtOrigin");

  return (
    <>
    <StockDocumentEditorPage
      editor={editor}
      title={t("newTransfer")}
      displayNumber={transfer?.displayNumber}
      status={transfer ? <TransferStatusBadge transfer={transfer} /> : null}
      actLabel={t("ship")}
      onAct={() => { if (editor.checkAct()) setConfirmShip(true); }}
      blocked={notEnoughLocations}
      notice={(
        <>
          {notEnoughLocations ? (
            <Alert variant="warning" className="mb-4">
              <AlertDescription>
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span>{t("needTwoLocations")}</span>
                  <Button asChild variant="outline" size="sm">
                    <Link to="/admin/settings/locations">{t("addLocation")}</Link>
                  </Button>
                </div>
              </AlertDescription>
            </Alert>
          ) : null}
          {transfer ? <CommandKeyNotice notice={command.notice({ id: transfer.id })} target="document" /> : null}
        </>
      )}
      main={(
        <>
          <Card>
            <CardContent className="grid gap-4 pt-4 sm:grid-cols-2">
              <Field id="transfer-origin" label={t("origin")} help={t("originHelp")}>
                <SearchableSelect
                  id="transfer-origin"
                  triggerClassName="w-full"
                  value={originId}
                  placeholder={t("chooseLocation")}
                  onValueChange={(value) => {
                    if (activeLocations.some((location) => location.id === value)) update({ originId: value });
                  }}
                  options={locationOptions}
                />
              </Field>
              <Field id="transfer-destination" label={t("destination")}>
                <SearchableSelect
                  id="transfer-destination"
                  triggerClassName="w-full"
                  value={destinationId}
                  placeholder={t("chooseLocation")}
                  aria-invalid={validation.sameLocation ? true : undefined}
                  aria-describedby={validation.sameLocation ? "transfer-destination-error" : undefined}
                  onValueChange={(value) => {
                    if (activeLocations.some((location) => location.id === value)) update({ destinationId: value });
                  }}
                  options={locationOptions}
                />
                {validation.sameLocation ? (
                  <p id="transfer-destination-error" className="text-body text-destructive">{t("sameLocation")}</p>
                ) : (
                  <p className="text-body text-muted-foreground">{t("transferDestinationHelp")}</p>
                )}
              </Field>
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle>{t("products")}</CardTitle>
            </CardHeader>
            <CardContent className="space-y-2">
              <SkuPicker
                id="transfer-add-product"
                addedIds={addedIds}
                disabled={full}
                location={origin}
                onPick={(variant) => editor.addLine(transferLineFromVariant(variant))}
              />
              {full ? <p className="text-body text-muted-foreground">{t("maxTransferLines", { count: PURCHASING_MAX_LINES })}</p> : null}
              {draft.lines.length === 0 ? (
                <p className={showErrors ? "text-body text-destructive" : "text-body text-muted-foreground"}>
                  {showErrors ? t("needLines") : t("noTransferLinesYet")}
                </p>
              ) : null}
            </CardContent>
            {draft.lines.length > 0 ? (
              <DocumentLines
                lines={draft.lines}
                reveal={editor.reveal}
                invalidIds={new Set(draft.lines.filter(lineInvalid).map((line) => line.variantId))}
                columns={[
                  { key: "product", head: t("colProduct"), width: LINE_NAME_WIDTH, cell: (line) => <><LineProduct line={line} retired={line.retired} />{lineFields(line).note}</> },
                  {
                    key: "origin",
                    // A place's name can be longer than the column is worth.
                    head: <span className="block max-w-32 truncate" title={originHeading}>{originHeading}</span>,
                    width: 152, numeric: true,
                    cell: (line) => lineFields(line).onHand,
                  },
                  { key: "quantity", head: t("colQuantity"), width: 104, cell: (line) => lineFields(line).quantity },
                  { key: "actions", head: r("actions"), width: 52, actions: true, cell: (line) => lineFields(line).remove },
                ]}
                stacked={(line) => {
                  const field = lineFields(line);
                  const available = onHandAtOrigin(line);
                  return (
                    <div className="space-y-2">
                      <div className="flex items-start gap-2">
                        <div className="min-w-0 flex-1"><LineProduct line={line} retired={line.retired} /></div>
                        {field.remove}
                      </div>
                      <div className="space-y-1">
                        <div className="flex items-center justify-between gap-3">
                          <span className="text-body text-muted-foreground">
                            {origin && available !== null ? t("onHandAt", { count: available, location: seededName(origin) }) : null}
                          </span>
                          {field.quantity}
                        </div>
                        {field.note}
                      </div>
                    </div>
                  );
                }}
              />
            ) : null}
          </Card>
        </>
      )}
      side={(
        <>
          <Card>
            <CardHeader>
              <CardTitle>{t("shipmentDetails")}</CardTitle>
            </CardHeader>
            <CardContent className="space-y-4">
              <Field id="transfer-expected" label={t("expectedArrival")}>
                <DateInput id="transfer-expected" value={draft.expectedOn} onValueChange={(expectedOn) => update({ expectedOn })} />
              </Field>
              <Field id="transfer-reference" label={t("reference")}>
                <Input
                  id="transfer-reference"
                  maxLength={100}
                  autoComplete="off"
                  value={draft.reference}
                  onChange={(event) => update({ reference: event.target.value })}
                />
              </Field>
              <p className="border-t pt-4 text-body text-muted-foreground tabular-nums">{unitsText(totalUnits)}</p>
            </CardContent>
          </Card>
          <Card>
            <CardHeader>
              <CardTitle>{t("notes")}</CardTitle>
            </CardHeader>
            <CardContent className="space-y-2">
              <Textarea
                id="transfer-notes"
                aria-label={t("notes")}
                rows={4}
                maxLength={2000}
                value={draft.notes}
                onChange={(event) => update({ notes: event.target.value })}
              />
              <p className="text-body text-muted-foreground">{t("notesHelp")}</p>
            </CardContent>
          </Card>
        </>
      )}
    />
    <ConfirmDialog
      open={confirmShip}
      onOpenChange={(open) => { if (!open && editor.busy === null) setConfirmShip(false); }}
      title={transfer ? t("shipTitle", { number: transfer.displayNumber }) : t("shipNewTitle")}
      description={t("shipBody", { units: unitsText(totalUnits), origin: (origin ? seededName(origin) : ""), destination: (destination ? seededName(destination) : "") })}
      confirmLabel={t("ship")}
      variant="default"
      isLoading={editor.busy === "act"}
      onConfirm={() => void editor.runAct().finally(() => setConfirmShip(false))}
    />
    </>
  );
}
