import { memo } from "react";
import { Link } from "@tanstack/react-router";
import type { OrderListItem } from "@scalius/core/modules/orders/browser";
import type { RealtimePresence } from "@scalius/shared/realtime";
import { RowPresence } from "~/components/admin/realtime/RowPresence";
import { formatPhone } from "~/lib/phone-display";
import { cn } from "@scalius/shared/utils";
import { Checkbox } from "../../ui/checkbox";
import { Badge } from "../../ui/badge";
import { useOrderCurrency } from "@/hooks/use-order-currency";
import { orderStatusBadge, paymentAndFulfilmentBadges } from "~/components/admin/orderview/status-badges";
import { useMessages } from "~/i18n";
import { orderMessages } from "~/i18n/orders";
import { orderListMessages } from "~/i18n/order-list";
import { shipmentStatusMessages } from "~/i18n/shipment-status";
import { resourceMessages } from "~/i18n/resource";
import { AttentionMarker, orderName } from "./order-columns";
import { codToCollect, deliveryMethod, deliveryStatus, orderAttention, TONE_TEXT } from "./order-row-facts";
import { ListDate, listDateLabel } from "~/components/admin/data-table/ListDate";
import { dataTableMessages } from "~/i18n/data-table";
import { unixToDate } from "@scalius/shared/timestamps";
import { shownText } from "~/lib/erased-text";
import { cashForDue } from "~/lib/typed-money";

/**
 * Phone row, the table's hierarchy in four lines that every card has:
 * "#1001 [!]" and the total; the customer and phone; the status, payment
 * and fulfilment badges; then one muted line with when, where the parcel is
 * (or how it's delivered) and cash still to collect, where that is not the
 * whole total. Tap opens the order.
 */
export const OrderMobileCard = memo(function OrderMobileCard({
  order,
  people,
  dateField,
  explainsParcels = false,
  selectable,
  isSelected,
  onToggleSelection,
}: {
  order: OrderListItem;
  people?: readonly RealtimePresence[];
  dateField: "createdAt" | "updatedAt";
  /** On Parcels to check: why the order is there has a line of its own, never cut. */
  explainsParcels?: boolean;
  selectable: boolean;
  isSelected: boolean;
  onToggleSelection: () => void;
}) {
  const { fmtIn } = useOrderCurrency();
  const t = useMessages(orderListMessages);
  const tr = useMessages(resourceMessages);
  const to = useMessages(orderMessages);
  const customerName = shownText(order.customerName, to("erasedCustomer"));
  const due = codToCollect(order);
  // The whole total due says itself ("Due on delivery"); only another amount is worth a word.
  const collect = due === cashForDue(order.totalAmount, order.currencyCode) ? 0 : due;
  const sh = useMessages(shipmentStatusMessages);
  const delivery = deliveryStatus(order, t, sh);
  const reason = explainsParcels ? delivery : null;
  const attention = orderAttention(order, t, to).find((item) => item.text !== reason?.text) ?? null;
  // Where the parcel is, unless the status badge above says that very word ("Delivered").
  const parcel = delivery && !reason && delivery.text !== to(orderStatusBadge(order).key) ? delivery : null;
  const dt = useMessages(dataTableMessages);
  const placed = unixToDate(order[dateField] as Date | string | number | null);
  // The whole line on hover, where a narrow phone cuts it (T7).
  const lineTitle = [
    placed ? listDateLabel(placed, new Date(), dt) : null,
    attention ? attention.text : parcel ? parcel.text : deliveryMethod(order, to),
  ].filter(Boolean).join(" · ");
  return (
    <div className="flex items-start gap-1 py-1 pe-3" data-part="order-card">
      {selectable ? (
        // 44px touch target around the 16px box.
        <label className="flex size-11 shrink-0 items-center justify-center">
          <Checkbox
            checked={isSelected}
            onCheckedChange={() => onToggleSelection()}
            aria-label={tr("select", { name: to("order", { number: orderName(order) }) })}
          />
        </label>
      ) : null}
      <Link
        to="/admin/orders/$orderId"
        params={{ orderId: order.id }}
        className={cn("min-w-0 flex-1 space-y-1 rounded-sm py-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring", !selectable && "ps-3")}
      >
        <span className="flex items-center justify-between gap-3 text-body">
          <span className="flex min-w-0 items-center gap-1.5">
            <span className="whitespace-nowrap font-mono font-medium">{orderName(order)}</span>
            <AttentionMarker order={order} plain />
            <RowPresence people={people} />
          </span>
          <span className="shrink-0 font-medium tabular-nums">{fmtIn(order.totalAmount, order.currencyCode)}</span>
        </span>
        {/* The phone stands beside the name, or on a line of its own under a long one: staff call it, so it is never cut (T14). */}
        <span className="flex flex-wrap items-center justify-between gap-x-3 text-body">
          <span title={customerName} className="max-w-full shrink-0 truncate">{customerName}</span>
          {order.customerPhone ? (
            <span title={formatPhone(order.customerPhone)} className="whitespace-nowrap font-mono text-muted-foreground">
              {formatPhone(order.customerPhone)}
            </span>
          ) : null}
        </span>
        <span className="flex flex-wrap items-center gap-1">
          {/* The status, then payment and fulfilment, never the status's own words twice. */}
          {[orderStatusBadge(order), ...paymentAndFulfilmentBadges(order)].map((badge) => (
            <Badge key={badge.key} data-part="value" variant={badge.variant}>{to(badge.key)}</Badge>
          ))}
          {order.buyerUnpaidReturns ? <Badge data-part="came-back" variant="outline">{t("cameBackUnpaid", { count: order.buyerUnpaidReturns })}</Badge> : null}
        </span>
        {reason ? <span data-part="parcel-reason" className={cn("block break-words text-body", TONE_TEXT[reason.tone])}>{reason.text}</span> : null}
        {/* What holds the order up comes first; else where the parcel is, or how it's delivered.
            Cash still to collect keeps its own place at the end: a long line is cut before it, never through it.
            On Money to return the amount has a line of its own, and what it is for the one under it. */}
        <span className={cn("flex gap-x-3 text-body text-muted-foreground", order.moneyToReturn !== undefined ? "flex-col-reverse items-start gap-y-1" : "items-center justify-between")}>
          <span title={lineTitle} className="min-w-0 max-w-full truncate">
            <ListDate value={order[dateField]} />
            {" · "}
            {attention ? (
              <span className={TONE_TEXT[attention.tone]}>{attention.text}</span>
            ) : parcel ? (
              <span className={cn(TONE_TEXT[parcel.tone])}>{parcel.text}</span>
            ) : deliveryMethod(order, to)}
          </span>
          {order.moneyToReturn !== undefined || collect > 0 ? (
            <span className="shrink-0 text-foreground tabular-nums">
              {order.moneyToReturn !== undefined
                ? t("returnAmount", { amount: fmtIn(order.moneyToReturn, order.currencyCode) })
                : t("codToCollect", { amount: fmtIn(collect, order.currencyCode) })}
            </span>
          ) : null}
        </span>
      </Link>
    </div>
  );
});
