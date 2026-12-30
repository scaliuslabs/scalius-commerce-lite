import { useState, type FormEvent } from "react";
import { getDecimalPlaces } from "@scalius/shared/currency";
import { fromMinor } from "@scalius/shared/money";
import { Alert, AlertDescription } from "~/components/ui/alert";
import { Button } from "~/components/ui/button";
import { Checkbox } from "~/components/ui/checkbox";
import { DateInput } from "~/components/ui/date-input";
import { storeDayEnd } from "~/lib/store-wall-time";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "~/components/ui/dialog";
import { Field } from "~/components/ui/field";
import { Label } from "~/components/ui/label";
import { SearchableSelect } from "~/components/ui/searchable-select";
import { Textarea } from "~/components/ui/textarea";
import { useMessages } from "~/i18n";
import { orderDisputeMessages } from "~/i18n/order-disputes";
import { resourceMessages } from "~/i18n/resource";
import { useRecordOrderDispute } from "~/lib/api-mutations/order-money";
import { orderErrorMessage } from "~/lib/api-mutations/orders";
import type { OrderPaymentsPayload } from "~/lib/api-query-options/orders";
import { formatSavedMinorAmount } from "~/lib/order-money-format";
import { typedMinor } from "~/lib/typed-money";
import { MoneyInput, useUnreadAmount } from "../shared/MoneyInput";
import { CommandKeyNotice } from "~/components/admin/shared/CommandKeyNotice";

/** A payment and what it still holds: the most a chargeback on it may take. */
type Payment = OrderPaymentsPayload["payments"][number] & { heldMinor: number };

/**
 * A chargeback recorded by hand on a payment whose gateway reports none.
 * Each opening mounts it fresh with its own request key, so a retry after a
 * lost answer records it once.
 */
export function RecordDisputeDialog({
  open,
  onOpenChange,
  orderId,
  payments,
  methodLabel,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  orderId: string;
  /**
   * The payments a chargeback may be recorded on, each with what it still holds. The
   * server's list can empty while the dialog is open (this save took the last of it,
   * or someone else's did): the form then keeps the payment it showed until it closes,
   * and says nothing is left to dispute when no save of its own is under way.
   */
  payments: readonly Payment[];
  methodLabel: (method: string) => string;
}) {
  const onClose = () => onOpenChange(false);
  const t = useMessages(orderDisputeMessages);
  const r = useMessages(resourceMessages);
  const mutation = useRecordOrderDispute();
  const [paymentId, setPaymentId] = useState(payments[0]?.id ?? "");
  // The last list that held a payment: a refetch that empties it never leaves the form without one.
  const [shown, setShown] = useState(payments);
  if (payments.length > 0 && payments !== shown) setShown(payments);
  const list = payments.length > 0 ? payments : shown;
  const payment: Payment | undefined = list.find((each) => each.id === paymentId) ?? list[0];
  const unread = useUnreadAmount(payment?.currency ?? "", { exact: true });
  const heldOf = (each: Payment) => fromMinor(each.heldMinor, getDecimalPlaces(each.currency));
  const heldMoneyOf = (each: Payment) =>
    formatSavedMinorAmount(each.heldMinor, { currencyCode: each.currency, decimalPlaces: getDecimalPlaces(each.currency) });
  const [amount, setAmount] = useState<number | null>(() => (payment ? heldOf(payment) : null));
  const [reason, setReason] = useState("");
  const [dueDate, setDueDate] = useState("");
  const [withdrawn, setWithdrawn] = useState(true);
  const [lost, setLost] = useState(false);
  const [errors, setErrors] = useState<{ amount?: string; reason?: string }>({});
  // Nothing left on the order to dispute, and no save of this dialog's own is closing it.
  if (!payment || (payments.length === 0 && !mutation.isPending && !mutation.isSuccess)) {
    return (
      <Dialog open={open} onOpenChange={(next) => { if (!next) onClose(); }}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{t("recordTitle")}</DialogTitle>
            <DialogDescription>{t("nothingToDispute")}</DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" onClick={onClose}>{r("close")}</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    );
  }
  const heldMoney = heldMoneyOf(payment);

  function check() {
    if (!payment) return {};
    const found: { amount?: string; reason?: string } = {};
    if (amount === null || !Number.isFinite(amount) || amount <= 0) found.amount = unread(amount) ?? t("amountRequired");
    else if (typedMinor(amount, payment.currency) > payment.heldMinor) found.amount = t("amountTooHigh", { amount: heldMoney });
    if (!reason.trim()) found.reason = t("reasonRequired");
    return found;
  }

  function submit(event: FormEvent) {
    event.preventDefault();
    const found = check();
    setErrors(found);
    if (!payment || found.amount || found.reason) {
      document.getElementById(found.amount ? "disputeAmount" : "disputeReason")?.focus();
      return;
    }
    mutation.mutate({
      orderId,
      paymentId: payment.id,
      amountMinor: typedMinor(amount!, payment.currency),
      reason: reason.trim(),
      fundsWithdrawn: withdrawn || lost,
      ...(lost ? { lost: true } : {}),
      ...(dueDate ? { evidenceDueAt: storeDayEnd(dueDate).toISOString() } : {}),
    }, { onSuccess: onClose });
  }

  return (
    <Dialog open={open} onOpenChange={mutation.guardClose((next) => { if (!next) onClose(); })}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{t("recordTitle")}</DialogTitle>
          <DialogDescription>{t("recordHelp")}</DialogDescription>
        </DialogHeader>
        <form id="order-record-dispute" method="post" className="space-y-4" onSubmit={submit} noValidate>
          <CommandKeyNotice notice={mutation.notice({ paymentId: payment.id })} target="order" startOver={{ kind: "dispute", onClick: () => mutation.forget({ paymentId: payment.id }) }} />
          {mutation.isError ? <Alert variant="destructive"><AlertDescription>{orderErrorMessage(mutation.error)}</AlertDescription></Alert> : null}
          {list.length > 1 ? (
            <Field id="disputePayment" label={t("payment")}>
              <SearchableSelect
                triggerClassName="w-full"
                value={payment.id}
                onValueChange={(value) => {
                  setPaymentId(value);
                  const next = list.find((each) => each.id === value);
                  if (next) setAmount(heldOf(next));
                }}
                options={list.map((each) => ({
                  value: each.id,
                  label: `${methodLabel(each.paymentMethod)} · ${heldMoneyOf(each)}`,
                }))}
              />
            </Field>
          ) : null}
          <Field id="disputeAmount" label={t("amount")} help={t("amountHelp", { amount: heldMoney })} error={errors.amount}>
            <MoneyInput
              exact
              currencyCode={payment.currency}
              value={amount}
              onValueChange={(next) => {
                setAmount(next);
                if (errors.amount) setErrors((current) => ({ ...current, amount: undefined }));
              }}
            />
          </Field>
          <Field id="disputeReason" label={t("reasonLabel")} help={t("reasonHelp")} error={errors.reason}>
            <Textarea id="disputeReason" value={reason} maxLength={300} rows={2} onChange={(event) => setReason(event.target.value)} />
          </Field>
          <Field id="disputeDueDate" label={t("dueDate")} optional>
            <DateInput value={dueDate} onValueChange={setDueDate} />
          </Field>
          <div className="flex items-start gap-3">
            <span className="flex h-5 items-center">
              <Checkbox id="dispute-withdrawn" checked={withdrawn || lost} disabled={lost || mutation.isPending} onCheckedChange={(value) => setWithdrawn(value === true)} />
            </span>
            <Label htmlFor="dispute-withdrawn">{t("withdrawn")}</Label>
          </div>
          <div className="flex items-start gap-3">
            <span className="flex h-5 items-center">
              <Checkbox id="dispute-lost" checked={lost} disabled={mutation.isPending} onCheckedChange={(value) => setLost(value === true)} />
            </span>
            <Label htmlFor="dispute-lost">{t("alreadyLost")}</Label>
          </div>
        </form>
        <DialogFooter>
          <Button variant="outline" onClick={onClose} disabled={mutation.isPending}>{r("cancel")}</Button>
          <Button type="submit" form="order-record-dispute" loading={mutation.isPending}>{t("save")}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
