import { Suspense, useState } from "react";
import { Link } from "@tanstack/react-router";
import { Button } from "~/components/ui/button";
import { useOpenedOnce } from "~/hooks/use-opened-once";
import { useOrderActionPermissions } from "~/hooks/use-order-action-permissions";
import { useOrderMoney } from "~/hooks/use-order-currency";
import { formatDateTime, formatNumber, useMessages } from "~/i18n";
import { parcelMessages } from "~/i18n/parcel";
import { getOrderItemName } from "./order-returns/shared";
import type { ClosedOrder, Order } from "./types";
import { lazy } from "~/lib/lazy";

const ConfirmDialog = lazy(() => import("~/components/admin/shared/ConfirmDialog").then((module) => ({ default: module.ConfirmDialog })));

/**
 * The courier delivered a parcel of an order that was already over. One
 * question with two ends: the customer has it, and pays, or it came back.
 * Items the staff already took in can't be with the customer: then only the
 * second is true, and a mistake at the press is put right with a new order.
 */
export function ClosedOrderQuestion({ order, closed, items, pending, decide }: {
  order: Order;
  /** What the parcel holds, e.g. "2 × Kurta". */
  items: readonly string[];
  closed: ClosedOrder;
  pending: boolean;
  decide: (courierReport: "apply" | "back") => void;
}) {
  const t = useMessages(parcelMessages);
  const { fmt } = useOrderMoney(order);
  // The order becomes delivered again: the server takes that only from who may change its status.
  const { canChangeOrderStatus } = useOrderActionPermissions();
  const [asked, setAsked] = useState<"apply" | "back">("back");
  const [open, setOpen] = useState(false);
  const opened = useOpenedOnce(open);
  const ask = (end: "apply" | "back") => { setAsked(end); setOpen(true); };
  const { takenIn, returnedAmount } = closed;
  // Money nobody owes is not asked for.
  const due = closed.totalAmount > 0;
  const has = t(due ? "closedOrder.has" : "closedOrder.hasOnly");
  const neverLeft = closed.neverLeft.map((line) => `${formatNumber(line.quantity)} × ${getOrderItemName(order.items.find((item) => item.id === line.orderItemId))}`);
  const time = takenIn?.at ? formatDateTime(new Date(takenIn.at), { dateStyle: "medium", timeStyle: "short" }) : null;
  return (
    <div className="space-y-2">
      <p className="text-muted-foreground">
        {!takenIn ? [t("closedOrder.question"), canChangeOrderStatus ? null : t("closedOrder.hasNotYours")].filter(Boolean).join(" ")
          : !time ? t("closedOrder.takenIn")
            : takenIn.by ? t("closedOrder.takenInBy", { name: takenIn.by, time }) : t("closedOrder.takenInAt", { time })}
      </p>
      <div className="flex flex-wrap gap-2">
        {takenIn || !canChangeOrderStatus ? null : (
          <Button type="button" size="sm" loading={pending && asked === "apply"} disabled={pending} onClick={() => ask("apply")}>{has}</Button>
        )}
        <Button type="button" size="sm" variant="outline" loading={pending && asked === "back"} disabled={pending} onClick={() => ask("back")}>{t("closedOrder.back")}</Button>
      </div>
      {takenIn ? (
        <p className="text-muted-foreground">
          {items.length > 0 ? t("closedOrder.mistakeItems", { items: items.join(", ") }) : t("closedOrder.mistake")}{" "}
          <Link to="/admin/orders/new" search={order.customerId ? { customerId: order.customerId } : {}} className="font-medium text-foreground underline underline-offset-4">
            {t("closedOrder.newOrder")}
          </Link>
        </p>
      ) : null}
      {opened ? (
        <Suspense fallback={null}>
          <ConfirmDialog
            open={open}
            onOpenChange={setOpen}
            title={asked === "back" ? t("closedOrder.backTitle") : t("closedOrder.hasTitle")}
            description={asked === "back" ? (takenIn ? t("closedOrder.backTakenIn") : t("closedOrder.backEffect"))
              : [t(due ? "closedOrder.hasEffect" : "closedOrder.hasNothingDue", { total: fmt(closed.totalAmount) }), neverLeft.length > 0 ? t("closedOrder.hasPart", { items: neverLeft.join(", ") }) : null, returnedAmount > 0 ? t("closedOrder.hasRefunded", { amount: fmt(returnedAmount) }) : null, t("closedOrder.hasQuiet")].filter(Boolean).join(" ")}
            confirmLabel={asked === "back" ? t("closedOrder.back") : has}
            isLoading={pending}
            onConfirm={() => { decide(asked); setOpen(false); }}
          />
        </Suspense>
      ) : null}
    </div>
  );
}
