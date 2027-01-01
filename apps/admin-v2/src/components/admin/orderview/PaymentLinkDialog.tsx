import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { InlineError } from "~/components/admin/states/InlineError";
import { Alert, AlertDescription, AlertTitle } from "~/components/ui/alert";
import { Button } from "~/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "~/components/ui/dialog";
import { Field } from "~/components/ui/field";
import { Input } from "~/components/ui/input";
import { Skeleton } from "~/components/ui/skeleton";
import { useMessages } from "~/i18n";
import { orderPaymentLinkMessages } from "~/i18n/order-payment-link";
import { resourceMessages } from "~/i18n/resource";
import { orderErrorMessage, useSendOrderPaymentLink, useTurnOffOrderPaymentLinks } from "~/lib/api-mutations/orders";
import { orderPaymentLinkQueryOptions } from "~/lib/api-query-options/orders";
import { formatCurrencyAmount, formatOrderDate } from "./formatters";
import { copyText } from "~/lib/copy-text";

/** Refusals a payment setting can clear: the way there is offered beside the reason. */
const SETTINGS_REFUSALS: ReadonlySet<string> = new Set(["no_online_method", "method_unavailable", "method_not_accepted"]);

/**
 * Sends the customer a private link to pay what the order owes: copied to
 * paste in a chat, or emailed or texted to the order's contact. What is due,
 * and why a link would not work, is the server's answer as the dialog opens.
 */
export function PaymentLinkDialog({ open, onOpenChange, orderId }: { open: boolean; onOpenChange: (open: boolean) => void; orderId: string }) {
  const onClose = () => onOpenChange(false);
  const t = useMessages(orderPaymentLinkMessages);
  const r = useMessages(resourceMessages);
  const query = useQuery({ ...orderPaymentLinkQueryOptions(orderId), enabled: open });
  const send = useSendOrderPaymentLink();
  const turnOff = useTurnOffOrderPaymentLinks();
  /** Shown only when the browser refused to copy. */
  const [uncopied, setUncopied] = useState<string | null>(null);
  const link = query.data;
  const sending = send.isPending ? send.variables?.via : undefined;
  const amount = link ? formatCurrencyAmount(link.amountDue, link.currency) : "";

  async function copy() {
    let url: string | null;
    try {
      url = (await send.mutateAsync({ orderId, via: "copy" })).url;
    } catch {
      return;
    }
    if (!url) return;
    try {
      await copyText(url);
    } catch {
      return setUncopied(url);
    }
    send.copied();
    onClose();
  }

  return (
    <Dialog open={open} onOpenChange={send.guardClose((next) => { if (!next) onClose(); })}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{t("title")}</DialogTitle>
          {link?.payable ? (
            <DialogDescription>{t(link.paymentType === "deposit" ? "introDeposit" : "intro", { amount })}</DialogDescription>
          ) : null}
        </DialogHeader>
        <div className="space-y-4">
          {query.isError ? <InlineError title={t("loadFailed")} error={query.error} onRetry={() => void query.refetch()} /> : null}
          {!link && !query.isError ? <Skeleton className="h-20 w-full" /> : null}
          {send.isError ? <Alert variant="destructive"><AlertDescription>{orderErrorMessage(send.error)}</AlertDescription></Alert> : null}
          {link && !link.payable ? (
            <Alert variant="warning" data-testid="payment-link-refusal">
              <div className="flex flex-col items-start gap-2">
                <AlertTitle>{t("unavailable")}</AlertTitle>
                <AlertDescription>{t(`refusal.${link.refusal ?? "not_payable"}`)}</AlertDescription>
                {SETTINGS_REFUSALS.has(link.refusal ?? "") ? (
                  <Button variant="outline" size="sm" asChild><Link to="/admin/settings/payments">{t("openSettings")}</Link></Button>
                ) : null}
              </div>
            </Alert>
          ) : null}
          {link?.payable ? (
            <>
              {link.courier !== null ? (
                <Alert variant="warning"><AlertDescription>{t("courier", { courier: link.courier || t("courierUnnamed") })}</AlertDescription></Alert>
              ) : null}
              {(["email", "sms"] as const).map((via) => link.sendTo[via] ? (
                <div key={via} className="flex items-center justify-between gap-4">
                  <div className="min-w-0">
                    <p className="font-medium">{t(via)}</p>
                    <p className="break-words text-muted-foreground">{link.sendTo[via]}</p>
                  </div>
                  <Button
                    type="button"
                    variant="outline"
                    loading={sending === via}
                    disabled={send.isPending && sending !== via}
                    onClick={() => send.mutate({ orderId, via }, { onSuccess: onClose })}
                  >
                    {t(via === "email" ? "sendEmail" : "sendSms")}
                  </Button>
                </div>
              ) : null)}
              {uncopied ? (
                <Field id="paymentLinkUrl" label={t("linkLabel")} help={t("copyFailed")}>
                  <Input id="paymentLinkUrl" readOnly value={uncopied} onFocus={(event) => event.target.select()} />
                </Field>
              ) : <p className="text-muted-foreground">{t("copyHelp")}</p>}
            </>
          ) : null}
          {link?.payable && link.off ? <p className="text-muted-foreground">{t("off")}</p> : null}
          {link && link.activeLinks > 0 ? (
            <div className="flex items-center justify-between gap-4 border-t pt-4">
              <p className="text-muted-foreground">{t("active", { count: link.activeLinks, date: formatOrderDate(link.expiresAt) ?? "" })}</p>
              <Button type="button" variant="outline" size="sm" loading={turnOff.isPending} onClick={() => turnOff.mutate({ orderId })}>{t("turnOff")}</Button>
            </div>
          ) : null}
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={onClose} disabled={send.isPending}>{r("cancel")}</Button>
          {link?.payable ? (
            <Button type="button" loading={sending === "copy"} disabled={send.isPending && sending !== "copy"} onClick={() => void copy()}>{t("copy")}</Button>
          ) : null}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
