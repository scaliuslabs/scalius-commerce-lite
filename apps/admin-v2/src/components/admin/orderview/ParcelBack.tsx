import { lazy, Suspense, useState } from "react";
import { MoreHorizontal } from "lucide-react";
import { isOrderOver } from "@scalius/shared/order-due";
import { isSettledShipment, SILENT_PARCEL_DAYS } from "@scalius/shared/shipment-state";
import { Button } from "~/components/ui/button";
import { LazyMenu } from "~/components/ui/lazy-menu";
import { NumberInput } from "~/components/ui/number-input";
import { useOpenedOnce } from "~/hooks/use-opened-once";
import { useMessages } from "~/i18n";
import { orderDetailMessages } from "~/i18n/order-detail";
import { useParcelBack } from "~/lib/api-mutations/orders";
import type { Order, OrderShipment } from "./types";

const ConfirmDialog = lazy(() => import("~/components/admin/shared/ConfirmDialog").then((module) => ({ default: module.ConfirmDialog })));
const ParcelActionsMenu = lazy(() => import("./ParcelActionsMenu").then((module) => ({ default: module.ParcelActionsMenu })));

/**
 * Whether staff can say that a parcel is in the shop: nobody said yet where it
 * ended, or its rest is on its way back. `holdsItems`: a booking its courier
 * refused never had any, and is no parcel.
 */
export function canBeBack(order: Pick<Order, "status">, shipment: Pick<OrderShipment, "status" | "providerType" | "returningAt">, holdsItems: boolean): boolean {
  if (shipment.returningAt) return true;
  if (shipment.status === "failed" && !holdsItems) return false;
  // Your own rider's parcel of an order still being sent has "Came back": its items wait to be sent again.
  if (shipment.providerType === "manual" && order.status.toLowerCase() !== "shipped") return false;
  return shipment.status === "failed" || !(isSettledShipment(shipment.status) || shipment.status === "creating" || shipment.status === "reconcile_required");
}

/** Whole days since a courier last said something new of a parcel that is out; null for your own rider's, whom staff speak for. */
export function silentDays(shipment: Pick<OrderShipment, "providerType" | "updatedAt" | "createdAt">, now = Date.now()): number | null {
  if (shipment.providerType === "manual") return null;
  const at = shipment.updatedAt ?? shipment.createdAt;
  const news = typeof at === "number" ? at * 1000 : new Date(at).getTime();
  return Number.isFinite(news) ? Math.max(0, Math.floor((now - news) / 86_400_000)) : null;
}

/**
 * Whether the parcel asks for staff's word: its courier brings it back, gave it
 * up or has been silent for too long, or your own rider could not deliver it.
 * Any other is simply on its way and has its menu only: some couriers name no
 * state at all between the booking and the end.
 */
export function asksForStaff(shipment: Pick<OrderShipment, "status" | "providerType" | "returningAt" | "updatedAt" | "createdAt">, now = Date.now()): boolean {
  return Boolean(shipment.returningAt) || shipment.status === "failed"
    || (shipment.providerType === "manual" && shipment.status === "delivery_failed")
    || (silentDays(shipment, now) ?? 0) >= SILENT_PARCEL_DAYS;
}

/** Whether its items can go to the same customer again: not once the order says that the customer has them, or is closed. */
export function canSendAgain(order: Pick<Order, "status" | "paymentStatus">, shipment: Pick<OrderShipment, "status">): boolean {
  return shipment.status !== "partial_delivered" && !isOrderOver(order) && ["confirmed", "shipped"].includes(order.status.toLowerCase());
}

/** The courier's `returned`: it says the parcel is back, and nobody of the shop has said so yet. */
function courierSaysBack(metadata: OrderShipment["metadata"]): boolean {
  try {
    const facts: unknown = typeof metadata === "string" ? JSON.parse(metadata) : metadata;
    return (facts as { courierSaysBack?: unknown } | null | undefined)?.courierSaysBack === true;
  } catch {
    return false;
  }
}

/** The press, and the question before it for a parcel nobody said comes back. */
function usePress({ orderId, shipmentId, courier }: { orderId: string; shipmentId: string; courier: string }) {
  const t = useMessages(orderDetailMessages);
  const mutation = useParcelBack();
  const [asking, setAsking] = useState<"back" | "again" | null>(null);
  const [lines, setLines] = useState<PressLines>();
  const opened = useOpenedOnce(asking !== null);
  const press = (way: "back" | "again", wrong?: PressLines) => mutation.mutate({
    orderId, shipmentId, ...(way === "again" ? { sendAgain: true } : wrong ? { lines: wrong } : {}),
  }, { onSettled: () => setAsking(null) });
  return {
    pending: mutation.isPending,
    press,
    ask: (way: "back" | "again", wrong?: PressLines) => { setLines(wrong); setAsking(way); },
    question: opened ? (
      <Suspense fallback={null}>
        <ConfirmDialog
          open={asking !== null}
          onOpenChange={(open) => { if (!open) setAsking(null); }}
          title={t("parcelBack.confirmTitle")}
          description={t(asking === "again" ? "parcelBack.againConfirmHelp" : "parcelBack.confirmHelp", { courier })}
          confirmLabel={t(asking === "again" ? "parcelBack.again" : "parcelBack")}
          isLoading={mutation.isPending}
          onConfirm={() => press(asking ?? "back", lines)}
        />
      </Suspense>
    ) : null,
  };
}
/** What staff typed for a line; null: nothing yet. */
type Count = { quantity: number | null; good: number | null };
type PressLines = Array<{ orderItemId: string; quantity: number; good: number }>;

/** Both ends of the press for a parcel that is simply on its way: in its menu, each asked about first. */
export function ParcelBackMenu({ orderId, shipmentId, again, courier }: { orderId: string; shipmentId: string; again: boolean; courier: string }) {
  const t = useMessages(orderDetailMessages);
  const { ask, question } = usePress({ orderId, shipmentId, courier });
  return (
    <>
      <LazyMenu
        menu={ParcelActionsMenu}
        trigger={(
          <Button variant="ghost" size="icon-sm" aria-label={t("parcelBack.actions")} title={t("parcelBack.actions")}>
            <MoreHorizontal className="size-4" />
          </Button>
        )}
        props={{ onBack: () => ask("back"), onAgain: again ? () => ask("again") : null }}
      />
      {question}
    </>
  );
}

/**
 * The one press that ends a parcel staff have again: its items go back on
 * sale, or to the same customer in another parcel. Shown for a parcel that
 * asks for it (`asksForStaff`). Quantities are asked only for what is not as
 * expected, and for a parcel the buyer kept in part.
 */
export function ParcelBack({ orderId, shipment, again, courier, lines }: {
  orderId: string;
  shipment: OrderShipment;
  /** Its items can be sent to this customer again. */
  again: boolean;
  courier: string;
  lines: ReadonlyArray<{ id: string; name: string; quantity: number }>;
}) {
  const t = useMessages(orderDetailMessages);
  const { pending, press, ask: askFirst, question } = usePress({ orderId, shipmentId: shipment.id, courier });
  const partial = shipment.status === "partial_delivered";
  const [counting, setCounting] = useState(partial);
  // A whole parcel is back as it left; of one the buyer kept in part nobody knows yet.
  const [back, setBack] = useState<Record<string, Count>>({});
  const of = (line: { id: string; quantity: number }): Count => back[line.id] ?? (partial ? { quantity: null, good: null } : { quantity: line.quantity, good: line.quantity });
  const tooMany = (line: { id: string; quantity: number }) => (of(line).quantity ?? 0) > line.quantity ? line.quantity : (of(line).good ?? 0) > (of(line).quantity ?? 0) ? of(line).quantity : null;
  // No number is no answer: the press waits for one on every line.
  const said = (value: number | null) => value !== null && Number.isInteger(value) && value >= 0;
  const answered = lines.every((line) => said(of(line).quantity) && said(of(line).good) && tooMany(line) === null);
  const comingBack = Boolean(shipment.returningAt);
  // Nobody said anything of it: that is why it is asked. The menu's question then says what each button does.
  const silent = shipment.returningAt || shipment.status === "failed" || counting ? null : silentDays(shipment);
  const ask = (way: "back" | "again") => (comingBack || partial ? press : askFirst)(way, way === "back" && counting ? lines.map((line) => ({ orderItemId: line.id, quantity: of(line).quantity ?? 0, good: of(line).good ?? 0 })) : undefined);
  // Nobody said that it was picked up before it turned back: booked by mistake is as likely as refused.
  const neverLeft = !shipment.pickedUpAt || (shipment.returningAt != null && shipment.pickedUpAt >= shipment.returningAt);

  return (
    <div className="space-y-2" data-testid="parcel-back">
      <p className="text-muted-foreground">
        {silent !== null ? t("parcelBack.silent", { courier, count: silent })
          : partial ? t("parcelBack.part") : courierSaysBack(shipment.metadata) ? t("parcelBack.says", { courier }) : t(counting ? "parcelBack.wrongHelp" : "parcelBack.help")}
        {again && !counting && silent === null ? ` ${t("parcelBack.againHelp")}` : null}
      </p>
      {counting ? (
        <ul className="space-y-2">
          {lines.map((line) => {
            const limit = tooMany(line);
            return (
              <li key={line.id} className="space-y-1">
                <p className="break-words">{line.name}</p>
                <div className="flex flex-wrap gap-3">
                  {partial ? (
                    <label className="space-y-1">
                      <span className="text-muted-foreground">{t("parcelBack.quantity")}</span>
                      <NumberInput
                        integer
                        aria-label={t("parcelBack.quantityOf", { name: line.name, count: line.quantity })}
                        aria-invalid={limit !== null || undefined}
                        value={of(line).quantity}
                        disabled={pending}
                        onValueChange={(value) => setBack((all) => ({ ...all, [line.id]: { quantity: value, good: value } }))}
                      />
                    </label>
                  ) : null}
                  <label className="space-y-1">
                    <span className="text-muted-foreground">{t("parcelBack.good")}</span>
                    <NumberInput
                      integer
                      aria-label={t("parcelBack.goodOf", { name: line.name, count: said(of(line).quantity) ? of(line).quantity! : line.quantity })}
                      aria-invalid={limit !== null || undefined}
                      value={of(line).good}
                      disabled={pending}
                      onValueChange={(value) => setBack((all) => ({ ...all, [line.id]: { ...of(line), good: value } }))}
                    />
                  </label>
                </div>
                {limit !== null ? <p role="alert" className="text-destructive">{t("parcelBack.tooMany", { count: limit })}</p> : null}
              </li>
            );
          })}
        </ul>
      ) : null}
      <div className="flex flex-wrap gap-2">
        <Button
          type="button" size="sm" variant={partial || (comingBack && !(again && neverLeft)) ? "default" : "outline"} loading={pending}
          disabled={counting && !answered}
          onClick={() => ask("back")}
        >
          {t("parcelBack")}
        </Button>
        {partial ? (
          <Button type="button" size="sm" variant="ghost" disabled={pending} onClick={() => press("back", lines.map((line) => ({ orderItemId: line.id, quantity: 0, good: 0 })))}>{t("parcelBack.nothing")}</Button>
        ) : null}
        {again && !counting ? (
          <Button type="button" size="sm" variant={neverLeft || comingBack ? "outline" : "ghost"} disabled={pending} onClick={() => ask("again")}>{t("parcelBack.again")}</Button>
        ) : null}
        {!counting && lines.length > 0 ? (
          <Button type="button" size="sm" variant="ghost" disabled={pending} onClick={() => setCounting(true)}>{t("parcelBack.wrong")}</Button>
        ) : null}
      </div>
      {question}
    </div>
  );
}
