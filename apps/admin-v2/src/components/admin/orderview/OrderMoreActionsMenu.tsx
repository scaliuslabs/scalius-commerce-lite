// The order page's "More actions" menu, loaded after the page (LazyMenu in OrderView).
import { Link } from "@tanstack/react-router";
import { Archive } from "lucide-react";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "~/components/ui/dropdown-menu";
import type { LazyMenuSlot } from "~/components/ui/lazy-menu";
import { useMessages } from "~/i18n";
import { orderDetailMessages } from "~/i18n/order-detail";
import { useArchiveOrdersWithUndo } from "../order-list/use-order-list-mutations";
import { appActionKey, type AppActionEntry } from "../apps/ui/AppActions";
import { statusBlockText, type orderCancelChoice } from "./OrderStatusCard";
import { offersPackingSlip } from "./primary-action";
import type { Order } from "./types";

export function OrderMoreActionsMenu({
  order,
  trigger,
  defaultOpen,
  canArchive,
  canRestoreOrders,
  offersEdit,
  appEntries,
  onAppAction,
  cancelChoice,
  onCancel,
}: {
  order: Order;
  canArchive: boolean;
  canRestoreOrders: boolean;
  /** Its items can't change any more: the page still says why, and what to do instead. */
  offersEdit: boolean;
  appEntries: AppActionEntry[];
  onAppAction: (entry: AppActionEntry) => void;
  cancelChoice: ReturnType<typeof orderCancelChoice>;
  onCancel: () => void;
} & LazyMenuSlot) {
  const t = useMessages(orderDetailMessages);
  const archiveMutation = useArchiveOrdersWithUndo({ canUndo: canRestoreOrders });
  return (
    <DropdownMenu defaultOpen={defaultOpen}>
      <DropdownMenuTrigger asChild>{trigger}</DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        {offersEdit ? (
          <DropdownMenuItem asChild>
            <Link to="/admin/orders/$orderId/edit" params={{ orderId: order.id }}>{t("editItems")}</Link>
          </DropdownMenuItem>
        ) : null}
        {/* Whoever may read the order may print it. */}
        <DropdownMenuItem asChild>
          <Link to="/invoice/$orderId" params={{ orderId: order.id }} target="_blank" rel="noopener noreferrer">
            {t("printInvoice")}
          </Link>
        </DropdownMenuItem>
        {/* Goods handed over, delivered or at a pickup point, are picked and packed: the slip goes with them, the label on them. */}
        {offersPackingSlip(order) ? (["1", "label"] as const).map((slip) => (
          <DropdownMenuItem key={slip} asChild>
            <Link to="/invoice/$orderId" params={{ orderId: order.id }} search={{ slip }} target="_blank" rel="noopener noreferrer">
              {t(slip === "1" ? "printPackingSlip" : "printParcelLabel")}
            </Link>
          </DropdownMenuItem>
        )) : null}
        {canArchive ? (
          <DropdownMenuItem
            disabled={archiveMutation.isPending}
            onSelect={() => archiveMutation.mutate({ orders: [{ id: order.id, version: order.version }], skipped: 0 })}
          >
            <span className="flex h-lh items-center"><Archive className="size-4" /></span>
            {t("archive")}
          </DropdownMenuItem>
        ) : null}
        {/* Apps' actions for this order (apps.use). */}
        {appEntries.map((entry) => (
          <DropdownMenuItem
            key={appActionKey(entry)}
            variant={entry.action.destructive ? "destructive" : undefined}
            onSelect={() => onAppAction(entry)}
          >
            {entry.action.label}
          </DropdownMenuItem>
        ))}
        {cancelChoice ? (
          <>
            <DropdownMenuSeparator />
            {/* Blocked (a parcel is with the courier, money to refund first): the reason stays readable under it. */}
            <DropdownMenuItem variant="destructive" disabled={cancelChoice.block !== null} onSelect={onCancel}>
              {t("cancelOrder")}
            </DropdownMenuItem>
            {cancelChoice.block ? (
              <p className="max-w-64 px-2 pb-1.5 text-body text-muted-foreground">{statusBlockText(cancelChoice.block, order, t)}</p>
            ) : null}
          </>
        ) : null}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
