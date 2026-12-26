import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { storeAddressLine } from "@scalius/shared/store-address";
import { Alert, AlertDescription } from "~/components/ui/alert";
import { Button } from "~/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "~/components/ui/dialog";
import { NumberInput } from "~/components/ui/number-input";
import { Textarea } from "~/components/ui/textarea";
import { useMessages } from "~/i18n";
import { orderReturnMessages } from "~/i18n/order-returns";
import { resourceMessages } from "~/i18n/resource";
import { orderErrorMessage, useApproveOrderReturn } from "~/lib/api-mutations/orders";
import { businessQuery } from "~/lib/api-query-options/settings-screens";
import type { OrderReturnDto } from "~/lib/order-return-workflow";
import type { OrderItem } from "../types";
import { getOrderItemName, clampQuantity } from "./shared";
import { Field } from "~/components/ui/field";
import { CommandKeyNotice } from "~/components/admin/shared/CommandKeyNotice";

/** Where the buyer is told to send the goods. Without an address the message can't say it, so whoever approves is told first. */
function ReturnAddress() {
  const t = useMessages(orderReturnMessages);
  const { data: store } = useQuery(businessQuery);
  if (!store) return null;
  const address = storeAddressLine(store);
  if (address) return <p className="text-body text-muted-foreground">{t("returns.sentTo", { address })}</p>;
  return (
    <Alert variant="warning">
      <AlertDescription>
        {t("returns.noStoreAddress")}{" "}
        <Link to="/admin/settings/store" hash="business" className="text-link underline">{t("returns.addStoreAddress")}</Link>
      </AlertDescription>
    </Alert>
  );
}

/** Approve or reject each requested unit. The decision never changes stock. */
export function ApproveReturnDialog({
  orderReturn,
  itemsById,
  open,
  onOpenChange,
}: {
  /** The return being acted on; the dialog stays mounted without one. */
  orderReturn: OrderReturnDto | null;
  itemsById: ReadonlyMap<string, OrderItem>;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const t = useMessages(orderReturnMessages);
  const r = useMessages(resourceMessages);
  const [approved, setApproved] = useState<Record<string, number>>(() =>
    Object.fromEntries((orderReturn?.lines ?? []).map((line) => [line.id, line.requestedQuantity])),
  );
  const [notes, setNotes] = useState("");
  const mutation = useApproveOrderReturn();
  if (!orderReturn) return <Dialog open={false} onOpenChange={onOpenChange} />;
  const lines = orderReturn.lines.map((line) => ({
    lineId: line.id,
    approvedQuantity: approved[line.id] ?? line.requestedQuantity,
    rejectedQuantity: line.requestedQuantity - (approved[line.id] ?? line.requestedQuantity),
  }));
  const rejectAll = lines.every((line) => line.approvedQuantity === 0);

  const submit = () => {
    const intent = { expectedVersion: orderReturn.version, notes: notes.trim() || null, lines };
    mutation.mutate(
      { orderId: orderReturn.orderId, returnId: orderReturn.id, ...intent },
      {
        onSuccess: () => {
          onOpenChange(false);
        },
      },
    );
  };

  const approvedCount = lines.reduce((sum, line) => sum + line.approvedQuantity, 0);
  const rejectedCount = lines.reduce((sum, line) => sum + line.rejectedQuantity, 0);

  return (
    <Dialog open={open} onOpenChange={mutation.guardClose(onOpenChange)}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{t("returns.reviewTitle")}</DialogTitle>
          <DialogDescription>{t("returns.reviewHelp")}</DialogDescription>
        </DialogHeader>
        <div className="space-y-4">
          <CommandKeyNotice notice={mutation.notice({ returnId: orderReturn.id })} target="order" />
          {mutation.isError ? <Alert variant="destructive"><AlertDescription>{orderErrorMessage(mutation.error)}</AlertDescription></Alert> : null}
          <ul className="divide-y rounded-md border">
            {orderReturn.lines.map((line) => {
              const name = getOrderItemName(itemsById.get(line.orderItemId));
              const value = approved[line.id] ?? line.requestedQuantity;
              return (
                <li key={line.id} className="flex items-center justify-between gap-3 px-3 py-2 text-body">
                  <div className="min-w-0">
                    <p className="font-medium">{name}</p>
                    <p className="text-muted-foreground">
                      {t("returns.qtyRequested", { count: line.requestedQuantity })} · {t("returns.qtyRejected", { count: line.requestedQuantity - value })}
                    </p>
                  </div>
                  <NumberInput
                    integer
                    className="w-20 shrink-0"
                    aria-label={t("returns.approveQty", { name })}
                    value={value}
                    onValueChange={(value) => setApproved((current) => ({
                      ...current,
                      [line.id]: clampQuantity(value, line.requestedQuantity),
                    }))}
                  />
                </li>
              );
            })}
          </ul>
          {rejectAll ? null : <ReturnAddress />}
          <Field id={`approval-notes-${orderReturn.id}`} label={t("returns.notes")}>
            <Textarea id={`approval-notes-${orderReturn.id}`} value={notes} onChange={(e) => setNotes(e.target.value)} maxLength={2000} />
          </Field>
        </div>
        <DialogFooter>
          <Button type="button" variant="outline" onClick={() => onOpenChange(false)} disabled={mutation.isPending}>{r("cancel")}</Button>
          <Button type="button" variant={rejectAll ? "destructive" : "default"} onClick={submit} loading={mutation.isPending}>
{rejectAll
              ? t("returns.reject")
              : rejectedCount === 0
                ? t("returns.approveAll", { count: approvedCount })
                : t("returns.approveSummary", { approved: approvedCount, rejected: rejectedCount })}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
