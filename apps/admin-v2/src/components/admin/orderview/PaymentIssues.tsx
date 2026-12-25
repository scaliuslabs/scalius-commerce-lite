import { useState, type ReactNode } from "react";
import { Button } from "~/components/ui/button";
import { useMessages } from "~/i18n";
import { orderPaymentIssueMessages } from "~/i18n/order-payment-issues";
import type { OrderPaymentsPayload } from "~/lib/api-query-options/orders";
import { formatOrderTimestamp } from "./formatters";
import { SettlePaymentIssueDialog } from "./SettlePaymentIssueDialog";
import type { OrderTimestamp } from "./types";

type Issue = OrderPaymentsPayload["paymentWebhookIssues"][number];
type LateMoney = OrderPaymentsPayload["lateMoney"][number];

function time(value: unknown): string | null {
  return formatOrderTimestamp(value as OrderTimestamp | null);
}

/**
 * Money and holds that came late and have not gone back yet, and the
 * payment card's provider updates that did not apply as they came: a
 * refund made outside Scalius, a payment or dispute waiting for something
 * else to finish, and updates that failed. Loads only for an order that has one.
 */
export function PaymentIssues({ orderId, issues, lateMoney, canSettle, money, methodLabel, refreshButton }: {
  orderId: string;
  issues: readonly Issue[];
  lateMoney: readonly LateMoney[];
  /** Staff who may refund end an update nobody else will. */
  canSettle: boolean;
  money: (major: number) => string;
  methodLabel: (method: string) => string;
  refreshButton: ReactNode;
}) {
  const t = useMessages(orderPaymentIssueMessages);
  const [settling, setSettling] = useState<Issue | null>(null);
  const settleButton = (issue: Issue) => canSettle ? (
    <Button type="button" variant="outline" size="sm" className="mt-2" onClick={() => setSettling(issue)}>{t("settle")}</Button>
  ) : null;
  // A refund the provider reports that the order doesn't record yet is being
  // reconciled, not a failed update: its own words, apart from the failures.
  const externalRefundIssues = issues.filter((issue) => issue.reason === "external_refund");
  // A captured payment waiting for the order's courier booking: recorded on
  // its own once the booking is resolved, so it is not a failure either.
  // A dispute waiting for a refund on the order to settle is waiting too.
  const waitingPaymentIssues = issues.filter((issue) => issue.reason === "shipment_claim" || issue.reason === "refund_in_flight");
  const failedWebhookIssues = issues.filter((issue) => issue.reason !== "external_refund" && issue.reason !== "shipment_claim" && issue.reason !== "refund_in_flight");
  // A parked event waiting for a refund is a dispute, or the provider's change to an earlier refund.
  const isRefundChange = (issue: { reason: string; eventType: string }) => issue.reason === "refund_in_flight" && !issue.eventType.includes("dispute");
  const waitingOnlyForRefund = waitingPaymentIssues.every((issue) => issue.reason === "refund_in_flight");
  const waitingOnlyForRefundChange = waitingPaymentIssues.every(isRefundChange);

  return (
    <>
      {lateMoney.length > 0 ? (
        <section role="status" className="space-y-2" data-testid="late-money">
          <div className="flex items-start justify-between gap-2">
            <p className="font-medium">{t("lateTitle")}</p>
            {refreshButton}
          </div>
          <ul className="divide-y text-muted-foreground">
            {lateMoney.map((late) => (
              <li key={late.paymentId} className="py-2">
                {t(late.paymentMethod === "cod" ? "late.cash" : late.held ? late.asked ? "late.held" : "late.releasing" : late.asked ? "late.asked" : "late.sending", {
                  amount: money(late.amount),
                  gateway: methodLabel(late.paymentMethod),
                })}
                {late.held && late.asked && late.heldUntil ? <> {t("late.heldUntil", { date: time(late.heldUntil) ?? "" })}</> : null}
              </li>
            ))}
          </ul>
        </section>
      ) : null}

      {externalRefundIssues.length > 0 ? (
        <section role="status" className="space-y-2" data-testid="external-refunds">
          <div className="flex items-start justify-between gap-2">
            <div>
              <p className="font-medium">{t("externalTitle")}</p>
              <p className="text-muted-foreground">{t("externalHelp")}</p>
            </div>
            {refreshButton}
          </div>
          <ul className="divide-y text-muted-foreground">
            {externalRefundIssues.map((issue) => (
              <li key={issue.id} className="py-2">
                <p>{[methodLabel(issue.provider), time(issue.processedAt)].filter(Boolean).join(" · ")}</p>
                <p>{t("reason.external_refund", { gateway: methodLabel(issue.provider) })}</p>
                {settleButton(issue)}
              </li>
            ))}
          </ul>
        </section>
      ) : null}

      {waitingPaymentIssues.length > 0 ? (
        <section role="status" className="space-y-2" data-testid="payments-waiting-for-shipment">
          <div className="flex items-start justify-between gap-2">
            <div>
              <p className="font-medium">{t(waitingOnlyForRefundChange ? "refundChangeWaitingTitle" : waitingOnlyForRefund ? "refundWaitingTitle" : "waitingTitle")}</p>
              <p className="text-muted-foreground">{t(waitingOnlyForRefundChange ? "refundChangeWaitingHelp" : waitingOnlyForRefund ? "refundWaitingHelp" : "waitingHelp")}</p>
            </div>
            {refreshButton}
          </div>
          <ul className="divide-y text-muted-foreground">
            {waitingPaymentIssues.map((issue) => (
              <li key={issue.id} className="py-2">
                <p>{[methodLabel(issue.provider), time(issue.processedAt)].filter(Boolean).join(" · ")}</p>
                <p>{t(isRefundChange(issue) ? "reason.refund_change_waiting" : issue.reason === "refund_in_flight" ? "reason.refund_in_flight" : "reason.shipment_claim", { gateway: methodLabel(issue.provider) })}</p>
              </li>
            ))}
          </ul>
        </section>
      ) : null}

      {failedWebhookIssues.length > 0 ? (
        <section role="status" className="space-y-2">
          <div className="flex items-start justify-between gap-2">
            <div>
              <p className="font-medium text-destructive">{t("title")}</p>
              <p className="text-muted-foreground">{t("help")}</p>
            </div>
            {refreshButton}
          </div>
          <ul className="divide-y text-muted-foreground">
            {failedWebhookIssues.map((issue) => (
              <li key={issue.id} className="py-2">
                <p>{[methodLabel(issue.provider), time(issue.processedAt)].filter(Boolean).join(" · ")}</p>
                <p>{t(`reason.${issue.reason}`, { gateway: methodLabel(issue.provider) })}</p>
                {issue.error ? <p className="break-words">{issue.error}</p> : null}
                {settleButton(issue)}
              </li>
            ))}
          </ul>
        </section>
      ) : null}

      {settling ? (
        <SettlePaymentIssueDialog
          key={settling.id}
          orderId={orderId}
          issueId={settling.id}
          gateway={methodLabel(settling.provider)}
          onClose={() => setSettling(null)}
        />
      ) : null}
    </>
  );
}
