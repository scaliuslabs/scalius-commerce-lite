import { PresenceSlot, presenceKey } from "~/lib/realtime/store";
import { seededName } from "~/lib/seeded-names";
import { ReadOnlyNotice } from "~/components/admin/states/ReadOnlyNotice";
import { useState } from "react";
import { Link } from "@tanstack/react-router";
import { toast } from "~/lib/toast";
import { PageHeader } from "~/components/admin/resource/PageHeader";
import { ConfirmDialog } from "~/components/admin/shared/ConfirmDialog";
import { useActorText } from "~/components/admin/shared/ActorName";
import { typedActor } from "~/lib/actor";
import { Button } from "~/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "~/components/ui/card";
import { Progress } from "~/components/ui/progress";
import { useCurrency } from "~/hooks/use-currency";
import { useCatalogActionPermissions } from "~/hooks/use-catalog-action-permissions";
import { formatNumber, useMessages } from "~/i18n";
import { purchasingMessages } from "~/i18n/purchasing";
import { useTransferCommand, type Transfer } from "~/lib/api-query-options/purchasing";
import { formatDay, formatMoment, lineName } from "./purchasing-format";
import { isOpenTransfer, TransferStatusBadge, receivedText } from "./purchasing-status";
import { Fact, LineProduct, usePurchaseMoney, useUnitsText } from "./purchasing-ui";
import { LINE_NAME_WIDTH, type LineColumn } from "~/components/admin/shared/LineTable";
import { DocumentColumns, DocumentLines, NotesCard, useDocumentProblem } from "./stock-document";
import { Page } from "~/components/admin/resource/Page";
import { CommandKeyNotice } from "~/components/admin/shared/CommandKeyNotice";

type TransferLine = Transfer["lines"][number];

/**
 * A transfer once shipped (or a draft for staff who can't edit): what left,
 * what arrived and what is still on the road, with its activity. Receive acts
 * on it, and two ways end it: cancelling sends what is in transit back to the
 * origin, marking it as lost writes it off.
 */
export function TransferDetail({ transfer, onReload }: { transfer: Transfer; onReload: () => Promise<void> }) {
  const t = useMessages(purchasingMessages);
  const { inventory: { canManageOperations: canEdit } } = useCatalogActionPermissions();
  const unitsText = useUnitsText();
  const command = useTransferCommand();
  const [ending, setEnding] = useState<"cancel" | "writeOff" | null>(null);
  const { clear, fail, banner } = useDocumentProblem("transfer", onReload);
  const problem = banner(t("cancelFailed"));
  const open = isOpenTransfer(transfer.status);
  const shipped = transfer.lines.reduce((sum, line) => sum + line.shippedQuantity, 0);
  const progress = shipped > 0 ? Math.round((transfer.receivedQuantity / shipped) * 100) : 0;
  const arrived = receivedText(t, "receivedProgress", { received: transfer.receivedQuantity, total: shipped, lost: transfer.lostQuantity });

  const end = (action: "cancel" | "writeOff") => {
    command.mutate({ id: transfer.id, revision: transfer.revision, action }, {
      onSuccess: () => {
        setEnding(null);
        clear();
        toast.success(t(action === "writeOff" ? "writtenOff" : "transferCancelled"));
      },
      onError: (error) => {
        setEnding(null);
        fail(error);
      },
    });
  };
  const closeConfirm = command.guardClose((next) => { if (!next) setEnding(null); });

  return (
    <Page data-presence-root={presenceKey("transfer", transfer.id)} width="detail">
      <PageHeader
        presence={<PresenceSlot presenceKey={presenceKey("transfer", transfer.id)} revision={transfer.revision} dirty={false} readOnly={!canEdit} />}
        backTo="/admin/inventory/transfers"
        title={transfer.displayNumber}
        status={<TransferStatusBadge transfer={transfer} />}
        actions={canEdit && open ? (
          <>
            <Button type="button" variant="outline" disabled={command.isPending} onClick={() => setEnding("writeOff")}>
              {t("writeOff")}
            </Button>
            <Button type="button" variant="outline" disabled={command.isPending} onClick={() => setEnding("cancel")}>
              {t("cancelTransfer")}
            </Button>
            <Button asChild>
              <Link to="/admin/inventory/transfers/$transferId/receive" params={{ transferId: transfer.id }}>{t("receive")}</Link>
            </Button>
          </>
        ) : null}
      />
      {!canEdit ? (
        <ReadOnlyNotice />
      ) : null}
      <CommandKeyNotice notice={command.notice({ id: transfer.id })} target="document" />
      {problem ? <div className="mb-4">{problem}</div> : null}

      <DocumentColumns
        main={(
          <>
          <Card>
            <CardHeader className="gap-2">
              <div className="flex flex-wrap items-baseline justify-between gap-2">
                <CardTitle>{t("products")}</CardTitle>
                {shipped > 0 ? (
                  <span className="text-body text-muted-foreground tabular-nums">{arrived}</span>
                ) : null}
              </div>
              {shipped > 0 ? (
                <Progress value={progress} aria-label={arrived} />
              ) : null}
            </CardHeader>
            <TransferLines transfer={transfer} />
          </Card>
          <ActivityCard transfer={transfer} />
          </>
        )}
        side={(
          <>
          <Card>
            <CardHeader>
              <CardTitle>{t("details")}</CardTitle>
            </CardHeader>
            <CardContent>
              <dl className="space-y-3">
                <Fact label={t("origin")}>{seededName(transfer.origin)}</Fact>
                <Fact label={t("destination")}>{seededName(transfer.destination)}</Fact>
                <Fact label={t("expectedArrival")}>{formatDay(transfer.expectedOn) ?? t("notSet")}</Fact>
                <Fact label={t("reference")}>{transfer.reference ?? t("none")}</Fact>
                <Fact label={t("createdOn")}>{formatMoment(transfer.createdAt) ?? "—"}</Fact>
                {transfer.shippedAt ? <Fact label={t("shippedOn")}>{formatMoment(transfer.shippedAt)}</Fact> : null}
                {transfer.receivedAt ? <Fact label={t("receivedOn")}>{formatMoment(transfer.receivedAt)}</Fact> : null}
                {transfer.cancelledAt ? <Fact label={t(transfer.lostQuantity > 0 ? "colLost" : "cancelledOn")}>{formatMoment(transfer.cancelledAt)}</Fact> : null}
              </dl>
            </CardContent>
          </Card>
          <Card>
            <CardHeader>
              <CardTitle>{t("colInTransit")}</CardTitle>
            </CardHeader>
            <CardContent className="space-y-2">
              <p className="text-heading-lg tabular-nums">{unitsText(transfer.inTransitQuantity)}</p>
              <p className="text-body text-muted-foreground">{t("inTransitHelp")}</p>
            </CardContent>
          </Card>
          <NotesCard notes={transfer.notes} />
          </>
        )}
      />

      <ConfirmDialog
        open={ending === "cancel" && canEdit}
        onOpenChange={closeConfirm}
        title={t("cancelTransferTitle", { number: transfer.displayNumber })}
        description={transfer.status === "draft"
          ? t("cancelDraftBody")
          : t("cancelInTransitBody", {
            units: unitsText(transfer.inTransitQuantity),
            origin: seededName(transfer.origin),
            destination: seededName(transfer.destination),
          })}
        confirmLabel={t("cancelTransfer")}
        cancelLabel={t("keepTransfer")}
        isLoading={command.isPending}
        onConfirm={() => end("cancel")}
      />
      <ConfirmDialog
        open={ending === "writeOff" && canEdit}
        onOpenChange={closeConfirm}
        title={t("writeOffTitle", { number: transfer.displayNumber })}
        description={t("writeOffBody", { count: transfer.inTransitQuantity })}
        confirmLabel={t("writeOff")}
        cancelLabel={t("keepTransfer")}
        isLoading={command.isPending}
        onConfirm={() => end("writeOff")}
      />
    </Page>
  );
}

/** Per line: ordered, shipped, received, in transit (and returned or lost once any was). */
function TransferLines({ transfer }: { transfer: Transfer }) {
  const t = useMessages(purchasingMessages);
  const quantity = (key: "colQuantity" | "colShipped" | "colReceived" | "colInTransit" | "colReturned" | "colLost", of: (line: TransferLine) => number): LineColumn<TransferLine> =>
    ({ key, head: t(key), width: { en: 76, bn: 104 }, numeric: true, cell: (line) => formatNumber(of(line)) });
  const quantities = [
    quantity("colQuantity", (line) => line.quantity),
    quantity("colShipped", (line) => line.shippedQuantity),
    quantity("colReceived", (line) => line.receivedQuantity),
    quantity("colInTransit", (line) => line.inTransitQuantity),
    ...(transfer.returnedQuantity > 0 ? [quantity("colReturned", (line) => line.returnedQuantity)] : []),
    ...(transfer.lostQuantity > 0 ? [quantity("colLost", (line) => line.lostQuantity)] : []),
  ];
  return (
    <DocumentLines
      lines={transfer.lines}
      columns={[
        { key: "product", head: t("colProduct"), width: LINE_NAME_WIDTH, cell: (line) => <LineProduct line={line} retired={line.retired} /> },
        ...quantities,
      ]}
      stacked={(line) => (
        <div className="space-y-1">
          <LineProduct line={line} retired={line.retired} />
          <dl className="flex flex-wrap gap-x-4 gap-y-1 text-body tabular-nums">
            {quantities.filter((column) => column.key !== "colShipped").map((column) => (
              <div key={column.key} className="flex gap-1"><dt className="text-muted-foreground">{column.head}</dt><dd>{column.cell(line)}</dd></div>
            ))}
          </dl>
        </div>
      )}
    />
  );
}

/** Ship, receive, return and loss events, newest first. */
function ActivityCard({ transfer }: { transfer: Transfer }) {
  const t = useMessages(purchasingMessages);
  const unitsText = useUnitsText();
  const money = usePurchaseMoney(useCurrency().code);
  const lines = new Map(transfer.lines.map((line) => [line.id, line]));
  const locationName = (id: string) =>
    id === transfer.origin.id ? seededName(transfer.origin) : id === transfer.destination.id ? seededName(transfer.destination) : "";
  const activity = [...transfer.activity].reverse();
  const actorText = useActorText(activity.map(typedActor));
  return (
    <Card>
      <CardHeader>
        <CardTitle>{t("activity")}</CardTitle>
      </CardHeader>
      {activity.length === 0 ? (
        <CardContent><p className="text-body text-muted-foreground">{t("noActivity")}</p></CardContent>
      ) : (
        <ul className="divide-y border-t">
          {activity.map((event) => {
            const units = event.lines.reduce((sum, line) => sum + line.quantity, 0);
            const location = locationName(event.lines[0]?.locationId ?? "");
            // What the loss cost, unless a unit's cost is unknown or this reader may not see costs.
            const loss = event.kind === "lose" && event.lines.every((line) => typeof line.unitCostMinor === "number")
              ? event.lines.reduce((sum, line) => sum + line.quantity * line.unitCostMinor!, 0) : null;
            return (
              <li key={`${event.kind}:${event.operationKey}`} className="space-y-1 px-4 py-3">
                <p className="flex flex-wrap items-baseline justify-between gap-x-4 text-body">
                  <span className="font-medium">{t(`activity_${event.kind}`, { location })}</span>
                  <span className="tabular-nums text-muted-foreground">{unitsText(units)}{loss === null ? null : ` · ${t("lossAtCost", { amount: money(loss) })}`}</span>
                </p>
                <p className="text-body text-muted-foreground">
                  {t("receiptBy", { date: formatMoment(event.createdAt) ?? "—", name: actorText(typedActor(event)) })}
                </p>
                <ul className="space-y-0.5">
                  {event.lines.map((entry) => {
                    const line = lines.get(entry.lineId);
                    return (
                      <li key={entry.lineId} className="flex items-baseline justify-between gap-x-4 text-body">
                        <span className="min-w-0">
                          {line ? lineName(line, t("unknownProduct")) : null}{" "}
                          <span className="font-mono wrap-anywhere text-muted-foreground">{entry.sku}</span>
                        </span>
                        <span className="shrink-0 tabular-nums">{formatNumber(entry.quantity)}</span>
                      </li>
                    );
                  })}
                </ul>
              </li>
            );
          })}
        </ul>
      )}
    </Card>
  );
}
