import { useState, type FormEvent } from "react";
import { Alert, AlertDescription } from "~/components/ui/alert";
import { Button } from "~/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "~/components/ui/dialog";
import { Field } from "~/components/ui/field";
import { Textarea } from "~/components/ui/textarea";
import { useMessages } from "~/i18n";
import { orderPaymentIssueMessages } from "~/i18n/order-payment-issues";
import { resourceMessages } from "~/i18n/resource";
import { useSettlePaymentIssue } from "~/lib/api-mutations/order-money";
import { orderErrorMessage } from "~/lib/api-mutations/orders";

/** Ends a payment update the store could not apply, with what staff found: mounted fresh for each update. */
export function SettlePaymentIssueDialog({ orderId, issueId, gateway, onClose }: {
  orderId: string;
  issueId: string;
  gateway: string;
  onClose: () => void;
}) {
  const t = useMessages(orderPaymentIssueMessages);
  const r = useMessages(resourceMessages);
  const mutation = useSettlePaymentIssue();
  const [reason, setReason] = useState("");
  const [missing, setMissing] = useState(false);

  function submit(event: FormEvent) {
    event.preventDefault();
    setMissing(!reason.trim());
    if (!reason.trim()) {
      document.getElementById("settleReason")?.focus();
      return;
    }
    mutation.mutate({ orderId, issueId, reason: reason.trim() }, { onSuccess: onClose });
  }

  return (
    <Dialog open onOpenChange={mutation.guardClose((next) => { if (!next) onClose(); })}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{t("settleTitle")}</DialogTitle>
          <DialogDescription>{t("settleHelp", { gateway })}</DialogDescription>
        </DialogHeader>
        <form id="settle-payment-issue" method="post" className="space-y-4" onSubmit={submit} noValidate>
          {mutation.isError ? <Alert variant="destructive"><AlertDescription>{orderErrorMessage(mutation.error)}</AlertDescription></Alert> : null}
          <Field id="settleReason" label={t("settleReason")} help={t("settleReasonHelp")} error={missing ? t("settleReasonRequired") : undefined}>
            <Textarea id="settleReason" value={reason} maxLength={500} rows={2} onChange={(event) => { setReason(event.target.value); setMissing(false); }} />
          </Field>
        </form>
        <DialogFooter>
          <Button variant="outline" onClick={onClose} disabled={mutation.isPending}>{r("cancel")}</Button>
          <Button type="submit" form="settle-payment-issue" loading={mutation.isPending}>{t("settle")}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
