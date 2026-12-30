import { Suspense, useEffect, useState } from "react";
import { orderRunRefusalText } from "~/i18n/order-run-refusals";
import { formatOrderNumber } from "~/lib/order-number";
import { Button } from "~/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "~/components/ui/card";
import { SearchableSelect } from "~/components/ui/searchable-select";
import { useOpenedOnce } from "~/hooks/use-opened-once";
import { useMessages } from "~/i18n";
import { orderDetailMessages } from "~/i18n/order-detail";
import { orderMessages, orderStatusLabel } from "~/i18n/orders";
import { resourceMessages } from "~/i18n/resource";
import { usePutOrderStockBack, useUpdateOrderStatus } from "~/lib/api-mutations/orders";
import { useOrderActionPermissions } from "~/hooks/use-order-action-permissions";
import type { OrderActionBlock } from "@scalius/shared/order-admin-actions";
import type { OrderDetailMessageKey } from "~/i18n/order-detail";
import { clearOrderNotice } from "~/lib/order-notice";
import { lazy } from "~/lib/lazy";
import { useCancelRequestGuard } from "./CancelRequestGuard";
import { restockedUnits, shippedCancelReason, unitsHandedOverForGood } from "./cancel-order";
import { bookingsCanBeCancelled, openParcels } from "./CancelBooking";
import { listedActions, statusLock } from "./order-actions";
import { parcelsToTakeBack } from "./parcel-asks";
import type { OrderActionRequest, ParcelStep } from "./primary-action";
import type { Order } from "./types";

/** Why a status can't be chosen, from the reason the server listed it with. */
export function statusBlockText(
  reason: OrderActionBlock,
  order: Pick<Order, "items" | "shipments" | "deliveryProviders">,
  t: (key: OrderDetailMessageKey, vars?: { count: number }) => string,
): string {
  switch (reason) {
    case "handed_over": return shippedCancelReason(order, t) ?? t("statusBlock.withCourier");
    case "cancel_needs_refund": return t("status.refundToCancel");
    case "cash_not_collected": return t("statusBlock.cashFirst");
    case "on_hold": return t("statusBlock.onHold");
    case "refund_in_progress":
    case "courier_check":
    case "payment_in_progress": return orderRunRefusalText(reason, null);
    case "payment_unsettled": return t("statusBlock.paymentUnsettled");
    default: return t("statusBlock.moneyDue");
  }
}

// The cancel confirmation (its reason picker) loads when first asked for.
const CancelOrderDialog = lazy(() => import("~/components/admin/order-list/CancelOrderDialog").then((module) => ({ default: module.CancelOrderDialog })));

/**
 * The action that settles the parcel still with the courier, so the order can
 * be cancelled: its card, its button's name, and whether one parcel alone can
 * take it (of several staff choose on their cards). Null when none can now.
 */
function parcelStep(order: Order): { step: ParcelStep; href: string; label: OrderDetailMessageKey; one: boolean } | null {
  if (bookingsCanBeCancelled(order)) return { step: "cancelBooking", href: "#order-shipments", label: "cancelBooking", one: openParcels(order).length === 1 };
  const unsendable = (order.fulfillments ?? []).filter((fulfillment) => fulfillment.kind === "ship" && fulfillment.canVoid).length;
  if (unsendable > 0) return { step: "cameBack", href: "#order-fulfilment", label: "shipments.cameBack", one: unsendable === 1 };
  const out = parcelsToTakeBack(order).length;
  return out > 0 ? { step: "parcelBack", href: "#order-shipments", label: "parcelBack", one: out === 1 } : null;
}

/**
 * Whether the header's "Cancel order…" is offered (null: not at all) and what
 * blocks it right now: the server's Cancelled move, as the status card shows it.
 */
export function orderCancelChoice(order: Order, canChangeStatus: boolean): { block: OrderActionBlock | null } | null {
  const actions = listedActions(order);
  if (!canChangeStatus || statusLock(actions)) return null;
  const cancel = actions.moves.find((move) => move.status === "cancelled");
  return cancel ? { block: cancel.reason } : null;
}

export function OrderStatusCard({ order, request, onAsk }: { order: Order; request?: OrderActionRequest | null; /** The parcel's own question, opened from here. */ onAsk?: (step: ParcelStep) => void }) {
  const t = useMessages(orderDetailMessages);
  const o = useMessages(orderMessages);
  const r = useMessages(resourceMessages);
  const permissions = useOrderActionPermissions();
  const canChangeStatus = permissions.canChangeOrderStatus;
  const statusMutation = useUpdateOrderStatus();
  const putStockBack = usePutOrderStockBack();
  const cancelRequest = useCancelRequestGuard(order);
  const [confirmCancel, setConfirmCancel] = useState(false);
  const cancelLoaded = useOpenedOnce(confirmCancel);
  const status = order.status.toLowerCase();
  // The server's moves (only changes without side effects); one that can't be chosen says why, right in the menu.
  const actions = listedActions(order);
  const options = actions.moves;
  const lock = statusLock(actions);
  const cancelBlock = options.find((option) => option.status === "cancelled")?.reason ?? null;
  const changeable = canChangeStatus && !lock && options.length > 0;
  // Only a parcel can come back; nothing undoes a key or a service already handed over.
  const parcelInTheWay = changeable && cancelBlock === "handed_over" && unitsHandedOverForGood(order) === 0;
  const nextStep = parcelInTheWay && permissions.canManageOrderShipments ? parcelStep(order) : null;

  const change = (value: string) => {
    const next = options.find((option) => option.status === value && option.available)?.status;
    if (!next) return;
    clearOrderNotice(order.id);
    if (next === "cancelled") {
      setConfirmCancel(true);
      return;
    }
    const run = () => statusMutation.mutate({ orderId: order.id, status: next });
    if (next === "confirmed") cancelRequest.guard("confirm", run);
    else run();
  };

  // "Cancel order…" in the header's More actions opens the same confirmation.
  useEffect(() => {
    if (request?.action === "cancel" && changeable) change("cancelled");
    // Only a new request should open the dialog.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [request?.id]);

  const help = options.length === 0
    ? status === "cancelled" ? t("status.cancelledFinal") : t("status.final")
    : !canChangeStatus
      ? r("readOnly")
      : lock
        ? statusBlockText(lock, order, t)
        : null;

  return (
    <Card>
      <CardHeader>
        <CardTitle>{t("status.title")}</CardTitle>
      </CardHeader>
      <CardContent className="space-y-2">
        {changeable ? (
          <SearchableSelect
            value={status}
            onValueChange={change}
            disabled={statusMutation.isPending}
            ariaLabel={t("status.title")}
            triggerClassName="w-full"
            options={[
              { value: status, label: orderStatusLabel(o, status) },
              ...options.map(({ status: value, reason }) => ({
                value,
                label: reason ? `${orderStatusLabel(o, value)} — ${statusBlockText(reason, order, t)}` : orderStatusLabel(o, value),
                disabled: reason !== null,
              })),
            ]}
          />
        ) : (
          // A final or locked status is a fact, not a menu.
          <p className="font-medium">{orderStatusLabel(o, status)}</p>
        )}
        {help ? <p className="text-muted-foreground">{help}</p> : null}
        {order.stockHeld ? (
          // A refund cancelled the order but its location refused the stock: why, and the remedy.
          <div role="note" className="space-y-2 border-t pt-2">
            <p className="font-medium">{t("stockHeld.title")}</p>
            <p className="text-muted-foreground">
              {t(`stockHeld.reason.${order.stockHeld.reason}`, {
                skus: order.stockHeld.skus.length > 0 ? t("stockHeld.skus", { skus: order.stockHeld.skus.join(", ") }) : "",
              })}
            </p>
            {canChangeStatus && !order.archivedAt ? (
              <Button
                type="button"
                variant="outline"
                size="sm"
                loading={putStockBack.isPending}
                onClick={() => {
                  clearOrderNotice(order.id);
                  putStockBack.mutate({ orderId: order.id });
                }}
              >
                {t("stockHeld.action")}
              </Button>
            ) : null}
          </div>
        ) : null}
        {parcelInTheWay && cancelBlock ? (
          <>
            <p className="text-muted-foreground">
              {statusBlockText(cancelBlock, order, t)}
              {/* Of several parcels staff choose one where they stand. */}
              {nextStep && !nextStep.one ? <>{" "}<a href={nextStep.href} className="text-link hover:underline">{t("status.chooseParcel")}</a></> : null}
            </p>
            {nextStep?.one ? (
              <Button type="button" variant="outline" size="sm" onClick={() => onAsk?.(nextStep.step)}>{t(nextStep.label)}</Button>
            ) : null}
          </>
        ) : null}
      </CardContent>
      {cancelLoaded ? (
        <Suspense fallback={null}>
          <CancelOrderDialog
            open={confirmCancel}
            onOpenChange={setConfirmCancel}
            orderName={formatOrderNumber(order.orderNumber, order.id)}
            restock={restockedUnits(order)}
            notify={Boolean(order.customerEmail || order.customerPhone)}
            unpaid={order.status === "incomplete"}
            pending={statusMutation.isPending}
            onConfirm={(reason, notifyCustomer) => statusMutation.mutate({
              orderId: order.id,
              status: "cancelled",
              ...(reason ? { reason } : {}),
              ...(notifyCustomer === false ? { notifyCustomer: false } : {}),
            })}
          />
        </Suspense>
      ) : null}
      {cancelRequest.dialog}
    </Card>
  );
}
