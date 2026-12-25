import { useState } from "react";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "~/components/ui/alert-dialog";
import { Checkbox } from "~/components/ui/checkbox";
import { useMessages } from "~/i18n";
import { orderLaterMessages } from "~/i18n/order-detail-later";
import { resourceMessages } from "~/i18n/resource";
import { formatOrderNumber } from "~/lib/order-number";
import type { Order } from "./types";

export function MarkDeliveredDialog({ open, onOpenChange, order, onConfirm }: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  order: Pick<Order, "id" | "orderNumber" | "customerEmail">;
  onConfirm: (notifyCustomer: boolean) => void;
}) {
  const t = useMessages(orderLaterMessages);
  const r = useMessages(resourceMessages);
  const [notify, setNotify] = useState(true);
  return (
    <AlertDialog open={open} onOpenChange={onOpenChange}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>{t("deliver.title", { name: formatOrderNumber(order.orderNumber, order.id) })}</AlertDialogTitle>
          <AlertDialogDescription>{t("cancel.body")}</AlertDialogDescription>
        </AlertDialogHeader>
        <label className="flex items-start gap-3 text-body">
          <Checkbox checked={notify} onCheckedChange={(checked) => setNotify(checked === true)} className="mt-0.5" />
          <span>{t("deliver.notifyChoice")}</span>
        </label>
        <AlertDialogFooter>
          <AlertDialogCancel>{r("cancel")}</AlertDialogCancel>
          <AlertDialogAction onClick={() => onConfirm(notify)}>{t("primary.markDelivered")}</AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
