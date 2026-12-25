// Answering a customer request on the order page: loaded the first time a
// request is reviewed, so the page renders without its form.
import { useEffect, useMemo, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Alert, AlertDescription } from "~/components/ui/alert";
import { Button } from "~/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "~/components/ui/dialog";
import { NumberInput } from "~/components/ui/number-input";
import { Label } from "~/components/ui/label";
import { RadioGroup, RadioGroupItem } from "~/components/ui/radio-group";
import { Textarea } from "~/components/ui/textarea";
import { useOrderActionPermissions } from "~/hooks/use-order-action-permissions";
import { useMessages } from "~/i18n";
import { orderLaterMessages } from "~/i18n/order-detail-later";
import { orderMessages } from "~/i18n/orders";
import { resourceMessages } from "~/i18n/resource";
import { orderErrorMessage, useResolveOrderSupportRequest } from "~/lib/api-mutations/orders";
import { getRemainingReturnableQuantities, type OrderReturnDto } from "~/lib/order-return-workflow";
import { getOrderItemName, clampQuantity } from "./order-returns/shared";
import { restockedUnits, shippedCancelReason } from "./cancel-order";
import type { Order, OrderSupportRequest } from "./types";
import { resolutionsFor, type Resolution } from "./request-resolutions";
import { inboxKeys } from "~/lib/api-query-options/inbox";
import { orderReturnsQueryOptions } from "~/lib/api-query-options/orders";
import { Field } from "~/components/ui/field";
import { CommandKeyNotice } from "~/components/admin/shared/CommandKeyNotice";

const EMPTY_RETURNS: readonly OrderReturnDto[] = [];

export function ResolveDialog({
  order,
  request,
  open,
  onOpenChange,
}: {
  order: Order;
  request: OrderSupportRequest | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const t = useMessages(orderLaterMessages);
  const o = useMessages(orderMessages);
  const r = useMessages(resourceMessages);
  const { canChangeOrderStatus } = useOrderActionPermissions();
  const mutation = useResolveOrderSupportRequest();
  const queryClient = useQueryClient();
  const options = request ? resolutionsFor(request, canChangeOrderStatus) : [];
  const [selected, setSelected] = useState<Resolution | null>(null);
  const [choiceMissing, setChoiceMissing] = useState(false);
  const [note, setNote] = useState("");
  // What staff typed over the quantities the buyer asked for.
  const [quantities, setQuantities] = useState<Record<string, number>>({});
  const [quantityMissing, setQuantityMissing] = useState(false);
  const isReturnApproval = request?.type === "return" && selected === "approved";
  const returnsQuery = useQuery({ ...orderReturnsQueryOptions(order.id), enabled: open && isReturnApproval });
  const returns = returnsQuery.data?.returns ?? EMPTY_RETURNS;
  const remaining = useMemo(() => getRemainingReturnableQuantities(order.items, returns), [order.items, returns]);
  const eligibleItems = useMemo(
    () => order.items.filter((item) => (remaining.get(item.id) ?? 0) > 0),
    [order.items, remaining],
  );
  const comingBack = (itemId: string) => Math.min(
    quantities[itemId] ?? request?.items?.find((item) => item.orderItemId === itemId)?.quantity ?? 0,
    remaining.get(itemId) ?? 0,
  );
  const returnLines = eligibleItems
    .map((item) => ({ orderItemId: item.id, quantity: comingBack(item.id), reason: request?.reason ?? null }))
    .filter((line) => line.quantity > 0);
  // An earlier press opened the return and ended before the answer: accepting again finishes it.
  const opened = returns.some((each) => each.source === "support_request" && each.sourceReferenceId === request?.id);

  useEffect(() => {
    if (!open || !request) return;
    // Nothing is pre-selected: the merchant picks the answer.
    setSelected(null);
    setChoiceMissing(false);
    setNote("");
    setQuantities({});
    setQuantityMissing(false);
    mutation.reset();
  }, [open, request?.id, request?.status]); // eslint-disable-line react-hooks/exhaustive-deps

  if (!request) return <Dialog open={false} onOpenChange={onOpenChange} />;

  const canSubmit = !isReturnApproval || (returnsQuery.isSuccess && (opened || eligibleItems.length > 0));
  const isCancelApproval = request.type === "cancel_pre_shipment" && selected === "approved";
  const restock = restockedUnits(order);
  const shippedReason = isCancelApproval ? shippedCancelReason(order, t) : null;

  const submit = () => {
    if (!selected) {
      setChoiceMissing(true);
      document.getElementById(`resolution-${options[0]}`)?.focus();
      return;
    }
    if (!canSubmit || shippedReason) return;
    if (isReturnApproval && !opened && returnLines.length === 0) {
      setQuantityMissing(true);
      return;
    }
    const returnRequest = isReturnApproval && !opened
      ? { expectedOrderVersion: order.version, reason: request.reason, notes: null, lines: returnLines }
      : null;
    mutation.mutate({
      orderId: order.id,
      requestId: request.id,
      status: selected,
      note: note.trim() || null,
      ...(returnRequest ? { returnRequest } : {}),
    }, {
      onSuccess: () => {
        // The status change is a line on the order's conversation.
        void queryClient.invalidateQueries({ queryKey: inboxKeys.order(order.id) });
        onOpenChange(false);
      },
    });
  };

  return (
    <Dialog open={open} onOpenChange={mutation.guardClose(onOpenChange)}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{o(`request.${request.type}`)}</DialogTitle>
          <DialogDescription>{request.reason}</DialogDescription>
        </DialogHeader>
        <div className="space-y-4">
          <CommandKeyNotice notice={mutation.notice({ requestId: request.id })} target="order" />
          {mutation.isError ? <Alert variant="destructive"><AlertDescription>{orderErrorMessage(mutation.error)}</AlertDescription></Alert> : null}
          <RadioGroup
            value={selected ?? ""}
            aria-invalid={choiceMissing || undefined}
            aria-describedby={choiceMissing ? "resolution-error" : undefined}
            onValueChange={(value) => {
              setSelected(value as Resolution);
              setChoiceMissing(false);
            }}
          >
            {options.map((option) => (
              <div key={option} className="flex items-center gap-3">
                <RadioGroupItem id={`resolution-${option}`} value={option} />
                <Label htmlFor={`resolution-${option}`}>{t(`requests.resolve.${option}`)}</Label>
              </div>
            ))}
          </RadioGroup>
          {choiceMissing ? <p id="resolution-error" className="text-destructive">{t("requests.chooseAction")}</p> : null}
          {request.type === "return" ? (
            <p className="text-body text-muted-foreground">{t("requests.returnHelp")}</p>
          ) : null}
          {shippedReason ? (
            <p className="text-body text-destructive">{shippedReason}</p>
          ) : isCancelApproval ? (
            <p className="text-body text-muted-foreground">
              {[t("requests.cancelHelp"), restock > 0 ? t("cancel.restock", { count: restock }) : null].filter(Boolean).join(" ")}
            </p>
          ) : null}

          {isReturnApproval ? (
            returnsQuery.isLoading ? (
              <p className="text-body text-muted-foreground">{t("read.loading")}</p>
            ) : returnsQuery.isError ? (
              <div className="flex items-center justify-between gap-2 text-body">
                <p className="text-muted-foreground">{t("returns.loadFailed")}</p>
                <Button type="button" size="sm" variant="outline" onClick={() => void returnsQuery.refetch()}>{r("retry")}</Button>
              </div>
            ) : opened ? null : eligibleItems.length === 0 ? (
              <p className="text-body text-muted-foreground">{t("requests.nothingToReturn")}</p>
            ) : (
              <div className="space-y-2">
              <ul className="divide-y rounded-md border">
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
                        integer
                        className="w-20 shrink-0"
                        aria-label={t("returns.returnQty", { name })}
                        value={comingBack(item.id)}
                        aria-invalid={quantityMissing || undefined}
                        aria-describedby={quantityMissing ? "return-quantity-error" : undefined}
                        onValueChange={(value) => {
                          setQuantityMissing(false);
                          setQuantities((current) => ({ ...current, [item.id]: clampQuantity(value, max) }));
                        }}
                      />
                    </li>
                  );
                })}
              </ul>
              {quantityMissing ? <p id="return-quantity-error" className="text-destructive">{t("requests.chooseQuantity")}</p> : null}
              </div>
            )
          ) : null}

          <Field id="support-request-note" label={t("requests.note")}>
            <Textarea id="support-request-note" value={note} onChange={(e) => setNote(e.target.value)} maxLength={1000} />
          </Field>
        </div>
        <DialogFooter>
          <Button type="button" variant="outline" onClick={() => onOpenChange(false)} disabled={mutation.isPending}>{r("cancel")}</Button>
          <Button
            type="button"
            variant={isCancelApproval ? "destructive" : "default"}
            onClick={submit}
            disabled={!canSubmit || shippedReason !== null}
            loading={mutation.isPending}
          >
            {isCancelApproval ? t("requests.acceptCancel") : isReturnApproval ? t("requests.acceptReturn") : r("save")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/**
 * The order's Messages card (Wave A §8.1): open requests with their answers,
 * the conversation with the customer (internal notes included) and the reply
 * box. Replaces the customer-requests card; the case actions are unchanged.
 */
