import { Suspense, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { useMessages } from "~/i18n";
import { orderDetailMessages } from "~/i18n/order-detail";
import { parcelMessages } from "~/i18n/parcel";
import { useParcelBack } from "~/lib/api-mutations/parcels";
import { orderReturnsQueryOptions } from "~/lib/api-query-options/orders";
import { lazy } from "~/lib/lazy";
import { ORDER_DETAIL_PREFETCH_STALE_MS } from "~/lib/order-detail-prefetch";
import type { OrderReturnDto } from "~/lib/order-return-workflow";
import { formatOrderDate } from "./formatters";
import { getOrderItemName, returnedQuantities } from "./order-returns/shared";
import type { Order } from "./types";

const ConfirmDialog = lazy(() => import("~/components/admin/shared/ConfirmDialog").then((module) => ({ default: module.ConfirmDialog })));

/** How many of each line are in the shop, and of those how many can be sold again. */
export type BackLine = { orderItemId: string; quantity: number; good: number };
/** What the numbers were counted for: a parcel on its way back whole, or what is left of one the customer kept in part. */
export type CountedFor = "coming_back" | "kept_in_part";
type Count = { lines: BackLine[]; countedFor: CountedFor };
/** "nothing": the customer kept every item of a parcel that was partly delivered. */
type Way = "back" | "again" | "nothing";
export type OrderOfParcel = Pick<Order, "id" | "status" | "paymentStatus" | "items">;

const COMES_BACK = new Set(["confirmed", "processing", "shipped", "delivered", "completed"]);

/**
 * Whether the order came back with these units, which its customer is told:
 * nothing of it is left to send, and nothing else is on its way or with the
 * customer. The server's rule (`orderEndByUnits`), said before the press.
 */
export function endsOrder(order: OrderOfParcel, back: ReadonlyArray<Pick<BackLine, "orderItemId" | "quantity">>, returned: ReadonlyMap<string, number>): boolean {
  const here = new Map(back.map((line) => [line.orderItemId, line.quantity]));
  return COMES_BACK.has(order.status.toLowerCase()) && order.items.every((item) =>
    (order.paymentStatus === "refunded" || item.fulfillableQuantity <= 0)
    && item.fulfilledQuantity - (returned.get(item.id) ?? 0) <= (here.get(item.id) ?? 0));
}

/** What a return already took in of the lines in this parcel: whoever recorded one and presses too puts the same goods on the shelf twice. */
function takenBefore(order: OrderOfParcel, back: readonly BackLine[], returns: ReadonlyArray<Pick<OrderReturnDto, "lines" | "receipts">>) {
  const received = returnedQuantities(returns);
  return order.items.filter((item) => received.has(item.id) && back.some((line) => line.orderItemId === item.id)).map((item) => {
    const dates = returns.flatMap(({ lines, receipts }) => receipts.filter((receipt) => receipt.receivedQuantity > 0
      && lines.some((line) => line.id === receipt.returnLineId && line.orderItemId === item.id)).map((receipt) => receipt.createdAt));
    return { name: getOrderItemName(item), received: received.get(item.id)!, count: item.fulfilledQuantity, date: formatOrderDate(dates.sort().at(-1)) ?? "" };
  });
}

/** The press, what it does in words, and the question before it where one is asked. */
export function useParcelPress({ order, shipmentId, courier }: { order: OrderOfParcel; shipmentId: string; /** null: your own rider, for whom staff speak. */ courier: string | null }) {
  const t = useMessages(parcelMessages);
  const o = useMessages(orderDetailMessages);
  const mutation = useParcelBack();
  // The Returns card reads the same query.
  const { data } = useQuery({ ...orderReturnsQueryOptions(order.id), staleTime: ORDER_DETAIL_PREFETCH_STALE_MS });
  const [asked, setAsked] = useState<{ way: Way; back: readonly BackLine[]; count: Count | undefined } | null>(null);
  const [open, setOpen] = useState(false);
  const press = (way: Way, count?: Count) => mutation.mutate({
    orderId: order.id, shipmentId, ...(way === "again" ? { sendAgain: true } : count),
  }, { onSettled: () => setOpen(false) });
  /** What "It is here" does with these units. */
  const effect = (back: readonly BackLine[]) => {
    const count = back.reduce((sum, line) => sum + line.quantity, 0);
    const good = back.reduce((sum, line) => sum + line.good, 0);
    return [
      count === 0 ? null : good === count ? t("parcelBack.allOnSale") : good === 0 ? t("parcelBack.noneOnSale") : t("parcelBack.someOnSale", { good, count }),
      endsOrder(order, back, returnedQuantities(data?.returns ?? [])) ? t("parcelBack.told") : null,
    ].filter(Boolean).join(" ");
  };
  /** Said before the press: goods of this parcel's lines that came back before it. */
  const before = (back: readonly BackLine[]) => takenBefore(order, back, data?.returns ?? []).map((line) => t("parcelBack.takenBefore", line)).join(" ");
  const way = asked?.way;
  const unsaid = courier === null ? null : t("parcelBack.confirmHelp", { courier });
  return {
    pending: mutation.isPending,
    press,
    effect,
    before,
    ask: (next: Way, back: readonly BackLine[], count?: Count) => { setAsked({ way: next, back, count }); setOpen(true); },
    question: asked ? (
      <Suspense fallback={null}>
        <ConfirmDialog
          open={open}
          onOpenChange={setOpen}
          title={t(way === "nothing" ? "parcelBack.nothingTitle" : "parcelBack.confirmTitle")}
          description={way === "nothing" ? t("parcelBack.nothingHelp")
            : [unsaid, ...(way === "again" ? [t("parcelBack.againConfirmHelp")] : [before(asked.back), effect(asked.back)])].filter(Boolean).join(" ")}
          variant={way === "nothing" ? "destructive" : "default"}
          confirmLabel={way === "nothing" ? t("parcelBack.nothing") : way === "again" ? t("parcelBack.again") : o("parcelBack")}
          isLoading={mutation.isPending}
          onConfirm={() => press(asked.way, asked.count)}
        />
      </Suspense>
    ) : null,
  };
}
