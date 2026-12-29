import type { ReactNode } from "react";
import { Link } from "@tanstack/react-router";
import { formatOrderNumber } from "~/lib/order-number";
import { Badge } from "~/components/ui/badge";
import { paymentBadgeBesideStatus, statusBadgeVariant } from "~/components/admin/orderview/status-badges";
import { useOrderCurrency } from "~/hooks/use-order-currency";
import { useMessages } from "~/i18n";
import { orderMessages, orderStatusLabel } from "~/i18n/orders";

const GIVEN_BACK: ReadonlySet<string> = new Set(["partially_refunded", "refunded"]);

/**
 * One order of a short list (Home, a customer's page): its number and who it
 * is for over when it came in, its status and its total. On a phone the total
 * stands beside the name and the status beside the date, so the name keeps
 * all the room the total leaves. An order whose money went back, in part or
 * whole, says so beside its status: the total is what it was placed for.
 */
export function OrderRow({ order, name, placed, placedTitle }: {
  order: { id: string; orderNumber: number | null; status: string; paymentStatus?: string | null; totalAmount: number; currencyCode: string };
  /** Who it is for; left out where the page is about them. */
  name?: string;
  placed: ReactNode;
  /** The whole date on hover. */
  placedTitle?: string;
}) {
  const t = useMessages(orderMessages);
  const { fmtIn } = useOrderCurrency();
  const refund = GIVEN_BACK.has(order.paymentStatus ?? "") ? paymentBadgeBesideStatus(order) : null;
  const title = [formatOrderNumber(order.orderNumber, order.id), name].filter(Boolean).join(" · ");
  return (
    <li>
      <Link
        to="/admin/orders/$orderId"
        params={{ orderId: order.id }}
        className="grid min-h-11 grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 px-4 py-2 text-body hover:bg-muted sm:grid-cols-[minmax(0,1fr)_auto_auto] md:pointer-fine:min-h-10"
      >
        <span title={title} className="truncate font-medium">{title}</span>
        <span className="justify-self-end tabular-nums sm:col-start-3 sm:row-span-2 sm:row-start-1">{fmtIn(order.totalAmount, order.currencyCode)}</span>
        <span title={placedTitle} className="truncate text-muted-foreground sm:col-start-1">{placed}</span>
        {/* Two badges stand one under the other on a phone: the date keeps its room. */}
        <span className="flex max-w-44 flex-wrap justify-end gap-1 justify-self-end sm:col-start-2 sm:max-w-none sm:row-span-2 sm:row-start-1">
          <Badge variant={statusBadgeVariant(order.status, "order")}>{orderStatusLabel(t, order.status)}</Badge>
          {refund ? <Badge variant={refund.variant}>{t(refund.key)}</Badge> : null}
        </span>
      </Link>
    </li>
  );
}
