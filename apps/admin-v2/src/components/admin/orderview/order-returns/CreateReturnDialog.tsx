import { useMemo, useState } from "react";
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
import { Input } from "~/components/ui/input";
import { NumberInput } from "~/components/ui/number-input";
import { Textarea } from "~/components/ui/textarea";
import { useMessages } from "~/i18n";
import { orderReturnMessages } from "~/i18n/order-returns";
import { resourceMessages } from "~/i18n/resource";
import { orderErrorMessage, useCreateOrderReturn } from "~/lib/api-mutations/orders";
import {
  getRemainingReturnableQuantities,
  type OrderReturnDto,
} from "~/lib/order-return-workflow";
import type { Order } from "../types";
import { getOrderItemName, clampQuantity } from "./shared";
import { Field, FieldSet } from "~/components/ui/field";
import { Segmented } from "~/components/ui/segmented";
import { CommandKeyNotice } from "~/components/admin/shared/CommandKeyNotice";

/**
 * Record a return. This never refunds money or changes stock. The customer is
 * asked to send only what they still have: what is here is counted next.
 */
export function CreateReturnDialog({
  order,
  returns,
  open,
  onOpenChange,
  onReceive,
}: {
  order: Order;
  returns: readonly OrderReturnDto[];
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** The items of this new return are here: it is ready to be received. */
  onReceive: (returnId: string) => void;
}) {
  const t = useMessages(orderReturnMessages);
  const r = useMessages(resourceMessages);
  const remaining = useMemo(() => getRemainingReturnableQuantities(order.items, returns), [order.items, returns]);
  const eligibleItems = order.items.filter((item) => (remaining.get(item.id) ?? 0) > 0);
  const [reason, setReason] = useState("");
  const [notes, setNotes] = useState("");
  const [quantities, setQuantities] = useState<Record<string, number>>({});
  // Before anything of the order is delivered only its rider can have brought some of it back.
  const fromTheDoor = order.status.toLowerCase() === "shipped" && order.shipments !== undefined
    && !order.shipments.some((shipment) => shipment.status === "delivered" || shipment.status === "partial_delivered");
  const [where, setWhere] = useState<"customer" | "here">("customer");
  const itemsHere = fromTheDoor || where === "here";
  const [errors, setErrors] = useState<{ reason?: string; quantity?: string }>({});
  const mutation = useCreateOrderReturn();
  // With one returnable line, the whole returnable amount is the likely answer (R3-ORD-14).
  const quantityOf = (itemId: string) => quantities[itemId] ?? (eligibleItems.length === 1 ? remaining.get(itemId) ?? 0 : 0);
  const lines = eligibleItems
    .map((item) => ({ orderItemId: item.id, quantity: quantityOf(item.id) }))
    .filter((line) => line.quantity > 0);

  const submit = () => {
    const next = {
      reason: reason.trim() ? undefined : t("returns.reasonRequired"),
      quantity: lines.length > 0 ? undefined : t("returns.quantityRequired"),
    };
    setErrors(next);
    if (next.reason || next.quantity) {
      document.getElementById(next.reason ? "return-reason" : `return-qty-${eligibleItems[0]?.id}`)?.focus();
      return;
    }
    const intent = { expectedOrderVersion: order.version, reason: reason.trim(), notes: notes.trim() || null, ...(itemsHere ? { itemsHere } : {}), lines };
    mutation.mutate(
      { orderId: order.id, ...intent },
      {
        onSuccess: ({ returnId }) => {
          setReason("");
          setNotes("");
          setQuantities({});
          setWhere("customer");
          setErrors({});
          onOpenChange(false);
          if (itemsHere) onReceive(returnId);
        },
      },
    );
  };

  return (
    <Dialog open={open} onOpenChange={mutation.guardClose(onOpenChange)}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{t("returns.new")}</DialogTitle>
          <DialogDescription>{t(fromTheDoor ? "returns.newHelpDoor" : "returns.newHelp")}</DialogDescription>
        </DialogHeader>
        <div className="space-y-4">
          <CommandKeyNotice notice={mutation.notice({ orderId: order.id })} target="order" />
          {mutation.isError ? <Alert variant="destructive"><AlertDescription>{orderErrorMessage(mutation.error)}</AlertDescription></Alert> : null}
          <Field id="return-reason" label={t("returns.reason")} error={errors.reason ? errors.reason : undefined}>
            <Input
              id="return-reason"
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              onBlur={() => setErrors((current) => ({ ...current, reason: reason.trim() ? undefined : current.reason }))}
              placeholder={t("returns.reasonPlaceholder")}
              maxLength={500}
              aria-invalid={Boolean(errors.reason) || undefined}
              aria-describedby={errors.reason ? "return-reason-error" : undefined}
            />
          </Field>
          <div className="space-y-2">
            <ul className="divide-y rounded-lg border">
              {eligibleItems.map((item) => {
                const max = remaining.get(item.id) ?? 0;
                const name = getOrderItemName(item);
                return (
                  <li key={item.id} className="flex items-center justify-between gap-3 px-3 py-2 text-body">
                    <div className="min-w-0">
                      <p className="font-medium">{name}</p>
                      <p className="text-muted-foreground">{t("returns.available", { count: max })}</p>
                    </div>
                    <NumberInput
                      id={`return-qty-${item.id}`}
                      integer
                      className="w-20 shrink-0"
                      aria-label={t("returns.returnQty", { name })}
                      aria-invalid={Boolean(errors.quantity) || undefined}
                      aria-describedby={errors.quantity ? "return-qty-error" : undefined}
                      value={quantityOf(item.id)}
                      onValueChange={(value) => {
                        setQuantities((current) => ({ ...current, [item.id]: clampQuantity(value, max) }));
                        setErrors((current) => ({ ...current, quantity: undefined }));
                      }}
                    />
                  </li>
                );
              })}
            </ul>
            {errors.quantity ? <p id="return-qty-error" className="text-destructive">{errors.quantity}</p> : null}
          </div>
          {fromTheDoor ? null : (
            <FieldSet label={t("returns.where")} help={t(itemsHere ? "returns.whereHereHelp" : "returns.whereCustomerHelp")}>
              <Segmented
                aria-label={t("returns.where")}
                value={where}
                onValueChange={setWhere}
                options={[{ value: "customer", label: t("returns.whereCustomer") }, { value: "here", label: t("returns.whereHere") }]}
              />
            </FieldSet>
          )}
          <Field id="return-notes" label={t("returns.notes")}>
            <Textarea id="return-notes" value={notes} onChange={(e) => setNotes(e.target.value)} maxLength={2000} />
          </Field>
        </div>
        <DialogFooter>
          <Button type="button" variant="outline" onClick={() => onOpenChange(false)} disabled={mutation.isPending}>{r("cancel")}</Button>
          <Button type="button" onClick={submit} loading={mutation.isPending}>
            {t(itemsHere ? "returns.next" : "returns.request")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
