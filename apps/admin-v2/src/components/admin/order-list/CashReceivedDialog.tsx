import { useState } from "react";
import { Link, useRouteContext } from "@tanstack/react-router";
import type { OrderListItem } from "@scalius/core/modules/orders/browser";
import { cashRunRefusal } from "@scalius/shared/bulk-order-refusals";
import { getDecimalPlaces } from "@scalius/shared/currency";
import { formatList } from "@scalius/shared/locale-words";
import { fromMinor, MAX_MINOR_AMOUNT } from "@scalius/shared/money";
import { Button } from "~/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "~/components/ui/dialog";
import { Field } from "~/components/ui/field";
import { Input } from "~/components/ui/input";
import { listedActions } from "~/components/admin/orderview/order-actions";
import { parcelCarrier } from "~/components/admin/orderview/order-shipment";
import { MoneyInput } from "~/components/admin/shared/MoneyInput";
import { useOrderCurrency } from "~/hooks/use-order-currency";
import { getLocale, useMessages } from "~/i18n";
import { orderListDialogMessages } from "~/i18n/order-list-dialogs";
import { resourceMessages } from "~/i18n/resource";
import { formatOrderNumber } from "~/lib/order-number";
import { shownText } from "~/lib/erased-text";
import { orderMessages } from "~/i18n/orders";
import { cashForDue, typedMinor } from "~/lib/typed-money";
import { useRecordCourierCash, type CashEntry, type CashLine } from "./use-order-list-mutations";

/** An order the run takes, with what is due in its own currency. */
function dueOf(order: OrderListItem): number {
  return cashForDue(order.balanceDue, order.currencyCode);
}

function collectorOf(orders: readonly OrderListItem[], me: string): string {
  const carriers = new Set(orders.map((order) => parcelCarrier(order.latestShipment)));
  const [only] = carriers;
  return carriers.size === 1 && only ? only : me;
}

/**
 * The courier's cash for the ticked orders: each amount due filled in and
 * changeable, one collector, the total on the one button, then what became of
 * every order. The server takes only the whole amount due of a delivered order
 * with nothing open, so anything else is left out here with its reason.
 */
export function CashReceivedDialog({ orders, open, onOpenChange, onRecorded }: {
  /** The ticked orders, as they were when the dialog opened. */
  orders: OrderListItem[];
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** The orders that now have their cash on record. */
  onRecorded: (orderIds: string[]) => void;
}) {
  const t = useMessages(orderListDialogMessages);
  const tr = useMessages(resourceMessages);
  const to = useMessages(orderMessages);
  const { fmtIn } = useOrderCurrency();
  const me = useRouteContext({ from: "/admin", select: (context) => context.user.name });
  const run = useRecordCourierCash();

  // What can be recorded is fixed at opening: the run itself changes the rows behind it.
  const [{ taken, left }] = useState(() => {
    const taken: OrderListItem[] = [];
    const left: Array<{ order: OrderListItem; why: string }> = [];
    for (const order of orders) {
      const refusal = cashRunRefusal(order.status, listedActions(order).cod.collectInBulk);
      if (!refusal) taken.push(order);
      else left.push({ order, why: order.cod?.status === "collected" ? t("cashAlready") : t(`cashWhy.${refusal}`) });
    }
    return { taken, left };
  });
  const [amounts, setAmounts] = useState<Record<string, number | null>>(() => Object.fromEntries(taken.map((order) => [order.id, dueOf(order)])));
  const [collectedBy, setCollectedBy] = useState(() => collectorOf(taken, me));
  const [collectorMissing, setCollectorMissing] = useState(false);
  const [lines, setLines] = useState<CashLine[] | null>(null);
  const [sent, setSent] = useState<CashEntry[]>([]);

  const number = (order: OrderListItem) => formatOrderNumber(order.orderNumber, order.id);
  /** What was typed, in minor units; null for nothing the server takes: empty, rounded to zero, or past any amount of money. */
  const paidOf = (order: OrderListItem): number | null => {
    const amount = amounts[order.id];
    if (typeof amount !== "number" || !(amount > 0 && amount <= fromMinor(MAX_MINOR_AMOUNT, getDecimalPlaces(order.currencyCode)))) return null;
    return typedMinor(amount, order.currencyCode) || null;
  };
  const inOrdersMoney = (minor: number, currencyCode: string) => fmtIn(fromMinor(minor, getDecimalPlaces(currencyCode)), currencyCode);
  const problem = (order: OrderListItem): string | null => {
    const paid = paidOf(order);
    if (paid === null) return t("cashMissing");
    const minor = paid - typedMinor(dueOf(order), order.currencyCode);
    if (minor === 0) return null;
    return t(minor < 0 ? "cashShort" : "cashOver", { amount: inOrdersMoney(Math.abs(minor), order.currencyCode) });
  };

  // The button carries what will be recorded: one total a currency, never added across them.
  const recording = taken.filter((order) => problem(order) === null);
  const totals = new Map<string, number>();
  for (const order of recording) totals.set(order.currencyCode, (totals.get(order.currencyCode) ?? 0) + paidOf(order)!);
  const total = formatList([...totals].map(([code, minor]) => inOrdersMoney(minor, code)), getLocale());

  const send = (entries: CashEntry[]) => {
    setSent(entries);
    run.mutate({ collectedBy: collectedBy.trim(), entries }, {
      onSuccess: (answers) => {
        // A retry answers only for the orders it sent again.
        setLines((before) => [...(before ?? []).filter((line) => !answers.some((answer) => answer.orderId === line.orderId)), ...answers]);
        onRecorded(answers.filter((answer) => answer.outcome === "recorded" || answer.outcome === "already_recorded").map((answer) => answer.orderId));
      },
    });
  };

  const submit = () => {
    if (!collectedBy.trim()) {
      setCollectorMissing(true);
      document.getElementById("cashCollector")?.focus();
      return;
    }
    send(taken.flatMap((order) => {
      const amountMinor = paidOf(order);
      return amountMinor === null ? [] : [{ orderId: order.id, currency: order.currencyCode, dueMinor: typedMinor(dueOf(order), order.currencyCode), amountMinor }];
    }));
  };

  const said = (line: CashLine, order: OrderListItem): string => {
    if (line.outcome === "recorded") return t("cashRecorded", { amount: inOrdersMoney(line.amountMinor ?? 0, order.currencyCode) });
    if (line.outcome === "already_recorded") return line.collectedBy ? t("cashAlreadyBy", { name: line.collectedBy }) : t("cashAlready");
    if (line.outcome === "no_answer") return t("cashNoAnswer");
    if (line.outcome === "refused") return line.error ?? t("cashWhy.failed");
    const entry = sent.find((candidate) => candidate.orderId === line.orderId);
    if ((line.code === "short" || line.code === "over") && entry && line.dueMinor !== undefined) {
      return t(line.code === "short" ? "cashShort" : "cashOver", { amount: inOrdersMoney(Math.abs(entry.amountMinor - line.dueMinor), order.currencyCode) });
    }
    return t(`cashWhy.${line.code ?? "failed"}`);
  };

  const unanswered = (lines ?? []).filter((line) => line.outcome === "no_answer");
  // Every order whose cash is on record now, this press or an earlier one.
  const done = (lines ?? []).filter((line) => line.outcome === "recorded" || line.outcome === "already_recorded").length;

  return (
    <Dialog open={open} onOpenChange={(next) => { if (!run.isPending) onOpenChange(next); }}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{lines ? t("cashDone", { done, total: lines.length }) : t("cashTitle")}</DialogTitle>
          <DialogDescription>{taken.length === 0 ? t("cashNone") : t("cashHelp")}</DialogDescription>
        </DialogHeader>

        {lines ? (
          <ul className="space-y-1 text-body" role="status">
            {taken.flatMap((order) => {
              const line = lines.find((candidate) => candidate.orderId === order.id);
              return line ? [(
                <li key={order.id} className="break-words">
                  <Link to="/admin/orders/$orderId" params={{ orderId: order.id }} className="font-medium text-link hover:underline">{number(order)}</Link>
                  {": "}
                  <span className={line.outcome === "recorded" || line.outcome === "already_recorded" ? undefined : "text-muted-foreground"}>{said(line, order)}</span>
                </li>
              )] : [];
            })}
          </ul>
        ) : (
          <>
            <ul className="space-y-3">
              {taken.map((order) => {
                const wrong = problem(order);
                return (
                  <li key={order.id} className="space-y-1">
                    <div className="flex items-center justify-between gap-3">
                      <span className="min-w-0">
                        <span className="block font-mono font-medium">{number(order)}</span>
                        <span className="block truncate text-muted-foreground">{shownText(order.customerName, to("erasedCustomer"))}</span>
                      </span>
                      <div className="w-36 shrink-0">
                        <MoneyInput
                          currencyCode={order.currencyCode}
                          cashOnDelivery
                          aria-label={t("cashAmountFor", { number: number(order) })}
                          aria-invalid={wrong !== null || undefined}
                          value={amounts[order.id] ?? null}
                          onValueChange={(next) => setAmounts((current) => ({ ...current, [order.id]: next }))}
                        />
                      </div>
                    </div>
                    {wrong ? <p className="text-body text-destructive">{wrong}</p> : null}
                  </li>
                );
              })}
            </ul>
            {left.length > 0 ? (
              <div className="space-y-1 text-body text-muted-foreground">
                <p className="font-medium">{t("cashLeftOut", { count: left.length })}</p>
                <ul className="space-y-1">
                  {left.map(({ order, why }) => <li key={order.id} className="break-words"><span className="font-mono">{number(order)}</span>: {why}</li>)}
                </ul>
              </div>
            ) : null}
            {taken.length > 0 ? (
              <Field id="cashCollector" label={t("cashCollector")} error={collectorMissing ? t("cashCollectorRequired") : undefined}>
                <Input
                  id="cashCollector"
                  value={collectedBy}
                  required
                  maxLength={120}
                  aria-invalid={collectorMissing || undefined}
                  onChange={(event) => {
                    setCollectedBy(event.target.value);
                    setCollectorMissing(false);
                  }}
                />
              </Field>
            ) : null}
          </>
        )}

        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)} disabled={run.isPending}>{tr(lines ? "close" : "cancel")}</Button>
          {lines === null ? (
            <Button onClick={submit} loading={run.isPending} disabled={recording.length === 0}>
              {recording.length === 0 ? t("cashRunNone") : t("cashRun", { count: recording.length, total })}
            </Button>
          ) : unanswered.length > 0 ? (
            <Button loading={run.isPending} onClick={() => send(sent.filter((entry) => unanswered.some((line) => line.orderId === entry.orderId)))}>
              {t("cashTryAgain")}
            </Button>
          ) : null}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
