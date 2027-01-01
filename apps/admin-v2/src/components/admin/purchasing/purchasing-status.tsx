import { PURCHASE_ORDER_MACHINE } from "@scalius/shared/record-lifecycles";
import { Badge, type BadgeVariant } from "~/components/ui/badge";
import { useMessages } from "~/i18n";
import { purchasingMessages } from "~/i18n/purchasing";
import type { PurchaseOrderStatus, TransferStatus } from "~/lib/api-query-options/purchasing";

/**
 * The one status mapping (DESIGN.md "Status → badge variant"): a draft needs
 * the merchant's attention, what is on its way is info, a partial receipt a
 * warning, a finished one success, a cancelled one neutral.
 */
const PURCHASE_ORDER_STATUS = {
  draft: { badge: "attention", label: "status_draft" },
  ordered: { badge: "info", label: "status_ordered" },
  partially_received: { badge: "warning", label: "status_partially_received" },
  received: { badge: "success", label: "status_received" },
  cancelled: { badge: "secondary", label: "status_cancelled" },
} as const satisfies Record<PurchaseOrderStatus, { badge: BadgeVariant; label: string }>;

const TRANSFER_STATUS = {
  draft: { badge: "attention", label: "status_draft" },
  in_transit: { badge: "info", label: "status_in_transit" },
  partially_received: { badge: "warning", label: "status_partially_received" },
  received: { badge: "success", label: "status_received" },
  cancelled: { badge: "secondary", label: "status_cancelled" },
} as const satisfies Record<TransferStatus, { badge: BadgeVariant; label: string }>;

export function purchaseOrderStatus(status: PurchaseOrderStatus) {
  return PURCHASE_ORDER_STATUS[status];
}

/** A transfer nothing of which arrived because it got lost was not called off: it reads "Lost". */
export function transferStatus({ status, lostQuantity }: { status: TransferStatus; lostQuantity: number }) {
  return status === "cancelled" && lostQuantity > 0 ? { badge: "warning", label: "colLost" } as const : TRANSFER_STATUS[status];
}

/** Still expecting units: they can be received (and cancelled). The server's open set. */
export function isOpenPurchaseOrder(status: PurchaseOrderStatus): boolean {
  return (PURCHASE_ORDER_MACHINE.moves.receive_part.from as readonly string[]).includes(status);
}

export function isOpenTransfer(status: TransferStatus): boolean {
  return status === "in_transit" || status === "partially_received";
}

export function PurchaseOrderStatusBadge({ status }: { status: PurchaseOrderStatus }) {
  const t = useMessages(purchasingMessages);
  const { badge, label } = purchaseOrderStatus(status);
  return <Badge variant={badge}>{t(label)}</Badge>;
}

export function TransferStatusBadge({ transfer }: { transfer: { status: TransferStatus; lostQuantity: number } }) {
  const t = useMessages(purchasingMessages);
  const { badge, label } = transferStatus(transfer);
  return <Badge variant={badge}>{t(label)}</Badge>;
}

/** How much of a document arrived ("4 of 5"), and what does not fit that count: units lost on the way or called off, or more than were ordered. */
export function receivedText(
  t: (key: "receivedOf" | "receivedProgress" | "lostUnits" | "cancelledUnits" | "extraUnits", vars: Record<string, number>) => string,
  message: "receivedOf" | "receivedProgress",
  { received, total, lost = 0, cancelled = 0, extra = 0 }: { received: number; total: number; lost?: number; cancelled?: number; extra?: number },
): string {
  return [
    t(message, { received, total }),
    lost > 0 ? t("lostUnits", { count: lost }) : null,
    cancelled > 0 ? t("cancelledUnits", { count: cancelled }) : null,
    extra > 0 ? t("extraUnits", { count: extra }) : null,
  ].filter(Boolean).join(" · ");
}

/** What of a purchase order arrived: extra units of one product never fill in for another, and are said apart. */
export function purchaseOrderArrival(order: { status: PurchaseOrderStatus; quantity: number; openQuantity: number; receivedQuantity: number }) {
  const received = order.quantity - order.openQuantity;
  return { received, total: order.quantity, cancelled: order.status === "received" ? order.openQuantity : 0, extra: order.receivedQuantity - received };
}
