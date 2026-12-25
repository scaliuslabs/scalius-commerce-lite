import { useMessages } from "~/i18n";
import { purchasingMessages } from "~/i18n/purchasing";
import { useReceiveTransfer, type Transfer } from "~/lib/api-query-options/purchasing";
import { seededName } from "~/lib/seeded-names";
import { isOpenTransfer, TransferStatusBadge } from "./purchasing-status";
import { ReceiveDocument } from "./ReceiveDocument";

/** Receive a transfer at its destination, in parts: scan or type what arrived. */
export function TransferReceive({ transfer, onReload }: { transfer: Transfer; onReload: () => Promise<void> }) {
  const t = useMessages(purchasingMessages);
  // A removed SKU still arrives: units in transit are already out of stock.
  const lines = transfer.lines.map((line) => ({
    ...line, open: line.inTransitQuantity, received: line.receivedQuantity, total: line.shippedQuantity, retired: false,
  }));
  const destination = seededName(transfer.destination);
  return (
    <ReceiveDocument
      kind="transfer"
      document={transfer}
      status={<TransferStatusBadge status={transfer.status} />}
      lines={lines}
      open={isOpenTransfer(transfer.status) && lines.some((line) => line.open > 0)}
      receiving={`${t("route", { origin: seededName(transfer.origin), destination })} · ${t("receivingAt", { location: destination })}`}
      receive={useReceiveTransfer()}
      notOnDocument={(code) => t("notOnTransfer", { code })}
      onReload={onReload}
    />
  );
}
