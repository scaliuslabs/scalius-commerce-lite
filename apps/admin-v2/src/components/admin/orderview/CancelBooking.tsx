import { Suspense, useEffect, useState } from "react";
import { CANCELLABLE_SHIPMENT_STATUSES, isSettledShipment } from "@scalius/shared/shipment-state";
import { Button } from "~/components/ui/button";
import { useOpenedOnce } from "~/hooks/use-opened-once";
import { useMessages } from "~/i18n";
import { orderDetailMessages } from "~/i18n/order-detail";
import { useCancelBooking } from "~/lib/api-mutations/orders";
import { lazy } from "~/lib/lazy";
import type { Order, OrderShipment } from "./types";

const ConfirmDialog = lazy(() => import("~/components/admin/shared/ConfirmDialog").then((module) => ({ default: module.ConfirmDialog })));

/** The courier of a parcel nobody has picked up, when the store can ask it to cancel; null otherwise. */
export function cancellableCourier(order: Pick<Order, "deliveryProviders">, shipment: Pick<OrderShipment, "status" | "providerType" | "externalId" | "pickedUpAt">): string | null {
  if (!shipment.externalId || shipment.pickedUpAt || !(CANCELLABLE_SHIPMENT_STATUSES as readonly string[]).includes(shipment.status)) return null;
  const provider = order.deliveryProviders?.find((candidate) => candidate.type === shipment.providerType);
  return provider?.canCancelShipment ? provider.courierName : null;
}

/** Whether every parcel still with a courier can be cancelled there: then that is the way to cancel the order. */
export function bookingsCanBeCancelled(order: Pick<Order, "shipments" | "deliveryProviders">): boolean {
  const open = openParcels(order);
  return open.length > 0 && open.every((shipment) => cancellableCourier(order, shipment) !== null);
}

export const openParcels = (order: Pick<Order, "shipments">) => (order.shipments ?? []).filter((shipment) => !isSettledShipment(shipment.status));

/**
 * Asks the courier to cancel a booked parcel. Anything but its yes leaves the
 * parcel where it is, so staff read what may still happen to it, its cash
 * included, and what they can do meanwhile.
 */
export function CancelBooking({ orderId, shipmentId, courier, cash, askedFor }: {
  orderId: string;
  shipmentId: string;
  courier: string;
  /** What the rider collects at the door, formatted; null when it is paid. */
  cash: string | null;
  /** "Cancel booking" was pressed on the status card: each press its own number. */
  askedFor?: number | undefined;
}) {
  const t = useMessages(orderDetailMessages);
  const [confirming, setConfirming] = useState(false);
  useEffect(() => { if (askedFor !== undefined) setConfirming(true); }, [askedFor]);
  const opened = useOpenedOnce(confirming);
  const mutation = useCancelBooking();
  const answer = mutation.data;
  // A parcel that is cancelled or moved on leaves this button: the page says those.
  const stays = answer?.outcome === "refused" || answer?.outcome === "requested" || answer?.outcome === "no_answer" ? answer.outcome : null;
  return (
    <div className="space-y-2">
      <Button type="button" size="sm" variant="outline" loading={mutation.isPending} onClick={() => setConfirming(true)}>
        {t("cancelBooking")}
      </Button>
      {stays ? (
        <div role="status" className="space-y-1">
          <p>
            {t(`cancelBooking.${stays}`, { courier })}
            {cash ? ` ${t("cancelBooking.cash", { amount: cash })}` : null}
          </p>
          {answer?.message ? <p className="break-words text-muted-foreground">{t("shipments.courierSays", { courier, words: answer.message })}</p> : null}
        </div>
      ) : null}
      {opened ? (
        <Suspense fallback={null}>
          <ConfirmDialog
            open={confirming}
            onOpenChange={setConfirming}
            title={t("cancelBooking.title", { courier })}
            description={t("cancelBooking.help", { courier })}
            confirmLabel={t("cancelBooking")}
            isLoading={mutation.isPending}
            onConfirm={() => mutation.mutate({ orderId, shipmentId }, { onSettled: () => setConfirming(false) })}
          />
        </Suspense>
      ) : null}
    </div>
  );
}
