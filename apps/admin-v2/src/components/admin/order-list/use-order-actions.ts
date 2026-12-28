import { useCallback, useState, type RefObject } from "react";
import { toast } from "~/lib/toast";
import type { OrderListItem } from "@scalius/core/modules/orders/browser";
import { orderErrorMessage, useRestoreOrder, useUpdateOrderStatus } from "~/lib/api-mutations/orders";
import { listedActions } from "~/components/admin/orderview/order-actions";
import type { OrderActionPermissions } from "~/lib/order-action-permissions";
import { useMessages } from "~/i18n";
import { orderListMessages, pluralKey } from "~/i18n/order-list";
import { orderRunRefusalText } from "~/i18n/order-run-refusals";
import { cancelRequested, planOrderBulkAction, type OrderBulkAction, type OrderBulkOutcome } from "./order-bulk-actions";
import type { BulkRunExtras } from "./BulkOrdersDialog";
import type { CancelReason } from "./CancelOrderDialog";
import type { BulkRun } from "~/components/admin/data-table/BulkSelection";
import { resourceMessages } from "~/i18n/resource";
import { useArchiveOrdersWithUndo, useMatchingOrdersRun, useOrderBulkRun } from "./use-order-list-mutations";

/** The current table selection; read when an action runs, so handlers stay stable. */
export interface OrderSelection {
  rows: OrderListItem[];
  clear: () => void;
  deselect: (ids: readonly string[]) => void;
}

/** Row and bulk actions of the order list, with every permission and safety check in one place. */
export function useOrderActions(
  permissions: OrderActionPermissions,
  selection: RefObject<OrderSelection>,
  runMatching: BulkRun["matching"],
) {
  const t = useMessages(orderListMessages);
  const tr = useMessages(resourceMessages);
  const statusMutation = useUpdateOrderStatus();
  const restoreMutation = useRestoreOrder();
  const bulkRun = useOrderBulkRun();
  const matchingRun = useMatchingOrdersRun(runMatching);
  const archiveMutation = useArchiveOrdersWithUndo({ canUndo: permissions.canRestoreOrders });

  const [cancelOrder, setCancelOrder] = useState<OrderListItem | null>(null);
  const [dialog, setDialog] = useState<{
    action: OrderBulkAction;
    /** The ticked orders; null for every order that matches `matching`. */
    orders: OrderListItem[] | null;
    matching: Record<string, unknown> | null;
    requestKey: string;
  } | null>(null);
  const [outcome, setOutcome] = useState<OrderBulkOutcome | null>(null);

  const changeStatus = useCallback(
    (order: OrderListItem, nextStatus: string, options: { confirmed?: boolean; reason?: CancelReason; notifyCustomer?: boolean } = {}) => {
      // Only a move the server listed as available for this order.
      const status = listedActions(order).moves.find((move) => move.available && move.status === nextStatus.toLowerCase())?.status;
      if (!status || !permissions.canChangeOrderStatus) return;
      // Cancelling asks first, with the same dialog as the order page.
      if (status === "cancelled" && !options.confirmed) {
        setCancelOrder(order);
        return;
      }
      if (status === "confirmed" && cancelRequested(order)) {
        toast.error(orderRunRefusalText("cancel_requested", null));
        return;
      }
      statusMutation.mutate(
        {
          orderId: order.id,
          status,
          ...(status === "cancelled" && options.reason ? { reason: options.reason } : {}),
          ...(options.notifyCustomer === false ? { notifyCustomer: false } : {}),
        },
        {
          // The list has no order banner, so a refused change is said here.
          onError: (error) => toast.error(orderErrorMessage(error)),
        },
      );
    },
    [permissions.canChangeOrderStatus, statusMutation],
  );

  /** Archives right away; the toast offers Undo instead of asking first. */
  const archive = useCallback(
    (orders: readonly OrderListItem[], onDone?: () => void, onSettled?: () => void) => {
      const plan = planOrderBulkAction(orders, "archive");
      if (!permissions.canDeleteOrders || plan.eligible.length === 0) {
        onSettled?.();
        return;
      }
      archiveMutation.mutate(
        { orders: plan.eligible, skipped: orders.length - plan.eligible.length },
        { onSuccess: () => onDone?.(), onSettled },
      );
    },
    [archiveMutation, permissions.canDeleteOrders],
  );

  const restore = useCallback(
    (order: OrderListItem) => {
      if (!permissions.canRestoreOrders) return;
      restoreMutation.mutate(
        { id: order.id, expectedVersion: order.version },
        { onError: (error) => toast.error(orderErrorMessage(error)) },
      );
    },
    [permissions.canRestoreOrders, restoreMutation],
  );

  /** Opens a bulk dialog for the ticked rows, or for every order the list's filter matches. */
  const openBulk = useCallback((action: OrderBulkAction, target: { orders: OrderListItem[] } | { matching: Record<string, unknown> }) => {
    setOutcome(null);
    setDialog({ action, orders: null, matching: null, ...target, requestKey: crypto.randomUUID() });
  }, []);

  // A bulk run never closes its dialog while it runs.
  const closeBulk = useCallback(() => bulkRun.guardClose(() => setDialog(null))(false), [bulkRun]);

  /** The dialog closes and the bulk bar shows the progress; orders that were refused open it again, by number. */
  const runMatchingOrders = (open: NonNullable<typeof dialog>, command: Parameters<typeof matchingRun.mutate>[0]["command"]) => {
    const { action } = open;
    setDialog(null);
    matchingRun.mutate({ label: t(`bulkRunning.${action}`), filter: open.matching!, command }, {
      onSuccess: (result) => {
        selection.current.clear();
        const refused = result.failures.length;
        const said = [
          result.processed > 0 || (!refused && !result.error)
            ? t(pluralKey(`bulkDone.${action}`, result.processed), { count: result.processed })
            : null,
          refused > 0 ? t("bulkRefused", { count: refused }) : null,
          action === "archive" && result.skipped > 0 ? t("bulkSkipped", { count: result.skipped }) : null,
        ].filter(Boolean).join(" · ");
        const description = result.error ?? (result.stopped ? tr("bulkStopped", { count: result.processed + result.skipped }) : undefined);
        if (result.error) toast.error(said || result.error, said ? { description } : undefined);
        else if (refused === 0 || description) (refused > 0 ? toast.warning : toast.success)(said, { description });
        if (refused === 0) return;
        // The dialog that opens says how many went through, so no toast says it over its lines.
        setOutcome({ succeeded: [], done: result.processed, failures: result.failures });
        setDialog(open);
      },
    });
  };

  const runBulk = (eligible: OrderListItem[], extras: BulkRunExtras) => {
    // A double click is dropped by the command itself, before React re-renders the disabled button.
    if (!dialog) return;
    const { action, requestKey } = dialog;
    const command = action === "confirm"
      ? { action, requestKey }
      : action === "send"
        ? { action, requestKey, courierName: extras.courierName?.trim(), note: extras.note?.trim() }
        : action === "ship"
          ? { action, providerId: extras.providerId ?? "" }
          : { action };
    if (dialog.matching) {
      runMatchingOrders(dialog, command);
      return;
    }
    // Ticked orders are archived at once, with Undo (`archive`), never through this dialog.
    if (eligible.length === 0 || command.action === "archive") return;
    const orderIds = eligible.map((order) => order.id);
    const input = { ...command, orderIds };
    const skipped = Math.max(0, (dialog.orders?.length ?? orderIds.length) - orderIds.length);
    bulkRun.mutate(input, {
      onSuccess: (result) => {
        if (result.failures.length === 0) {
          selection.current.clear();
          setDialog(null);
          const done = t(pluralKey(`bulkDone.${command.action}`, orderIds.length), { count: orderIds.length });
          toast.success(skipped > 0 ? `${done} · ${t("bulkSkipped", { count: skipped })}` : done);
          return;
        }
        // The result is said as a toast too: how many went through and how many were refused.
        const refused = t("bulkRefused", { count: result.failures.length });
        toast.warning(result.succeeded.length > 0
          ? `${t(pluralKey(`bulkDone.${command.action}`, result.succeeded.length), { count: result.succeeded.length })} · ${refused}`
          : refused);
        // Failed orders stay selected (and in the dialog) so the merchant can look at them or retry.
        const failed = new Set(result.failures.map((failure) => failure.orderId));
        selection.current.deselect(result.succeeded);
        setDialog((current) =>
          current ? { ...current, orders: current.orders?.filter((order) => failed.has(order.id)) ?? null } : current);
        setOutcome(result);
      },
    });
  };

  return {
    updatingStatusIds: statusMutation.pending,
    changeStatus,
    restore,
    archive,
    cancelOrder,
    setCancelOrder,
    dialog,
    openBulk,
    closeBulk,
    runBulk,
    outcome,
    running: bulkRun.isPending,
    busy: bulkRun.isPending || archiveMutation.isPending || matchingRun.isPending,
    dialogOpen: dialog !== null || cancelOrder !== null,
  };
}
