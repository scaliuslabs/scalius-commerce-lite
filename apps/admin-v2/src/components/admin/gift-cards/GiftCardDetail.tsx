import { formatOrderNumber } from "~/lib/order-number";
import { PresenceSlot, presenceKey } from "~/lib/realtime/store";
import { ReadOnlyNotice } from "~/components/admin/states/ReadOnlyNotice";
import { Suspense, useState, type ReactNode } from "react";
import { Link } from "@tanstack/react-router";
import { toast } from "~/lib/toast";
import { PERMISSIONS } from "@scalius/core/auth/rbac/permissions";
import { unixToDate } from "@scalius/shared/timestamps";
import { PageHeader } from "~/components/admin/resource/PageHeader";
import { ConfirmDialog } from "~/components/admin/shared/ConfirmDialog";
import { useActorText } from "~/components/admin/shared/ActorName";
import { Button } from "~/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "~/components/ui/card";
import { standaloneLinkClassName } from "~/components/ui/link";
import { usePermissions } from "~/contexts/PermissionContext";
import { formatDateTime, useMessages } from "~/i18n";
import { giftCardsMessages, type GiftCardMessageKey } from "~/i18n/gift-cards";
import { giftCardIssuer, typedActor } from "~/lib/actor";
import type { GiftCardDetail as GiftCardDetailRecord, GiftCardTransaction } from "~/lib/api-query-options/gift-cards";
import { GiftCardStatusBadge } from "./gift-card-fields";
import { formatGiftCardLastDay, formatGiftCardMoney } from "./gift-card-format";
import { giftCardErrorText, useResendGiftCard, useUpdateGiftCard } from "./use-gift-card-mutations";
import { Page } from "~/components/admin/resource/Page";
import { lazy } from "~/lib/lazy";
import { useOpenedOnce } from "~/hooks/use-opened-once";

/** The card's forms load with the first one opened. */
const actionDialogs = () => import("./GiftCardActionDialogs");
const AdjustBalanceDialog = lazy(() => actionDialogs().then((module) => ({ default: module.AdjustBalanceDialog })));
const ExpiryDialog = lazy(() => actionDialogs().then((module) => ({ default: module.ExpiryDialog })));
const EditDetailsDialog = lazy(() => actionDialogs().then((module) => ({ default: module.EditDetailsDialog })));

type DialogName = "adjust" | "expiry" | "details" | "disable" | null;

function when(value: string | number | null | undefined, options: Intl.DateTimeFormatOptions = { dateStyle: "medium", timeStyle: "short" }): string {
  const date = unixToDate(value ?? null);
  return date ? formatDateTime(date, options) : "—";
}

/** The order by its number, in the dashboard's digits; the API sends the number unformatted. */
function OrderLink({ id, number }: { id: string; number: number | null }) {
  const t = useMessages(giftCardsMessages);
  return (
    <Link to="/admin/orders/$orderId" params={{ orderId: id }} className="text-link hover:underline">
      {number ? t("orderNumber", { number: formatOrderNumber(number, id) }) : t("orderLink")}
    </Link>
  );
}

/** Where the card came from: an order (bought or store credit), or whoever issued it (a staff member or an app). */
function SourceText({ card, transactions }: { card: GiftCardDetailRecord; transactions: GiftCardTransaction[] }) {
  const t = useMessages(giftCardsMessages);
  const order = card.sourceOrder;
  const issuer = card.source === "manual" ? giftCardIssuer(card, transactions.find((transaction) => transaction.kind === "issue")) : null;
  const actorText = useActorText(issuer);
  if (card.source === "manual") {
    return <>{issuer ? t("source_manual", { name: actorText(issuer) }) : t("source_manualNoName")}</>;
  }
  const withOrder = card.source === "refund" ? "source_refund" : "source_purchase";
  if (!order) return <>{t(card.source === "refund" ? "source_refundNoOrder" : "source_purchaseNoOrder")}</>;
  // "Bought in order {order}": the order number is a link inside the sentence.
  const [before, after] = t(withOrder, { order: "\u0000" }).split("\u0000");
  return <>{before}<OrderLink id={order.id} number={order.orderNumber} />{after}</>;
}

function Fact({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex flex-col gap-0.5">
      <dt className="text-body text-muted-foreground">{label}</dt>
      <dd className="text-body">{children}</dd>
    </div>
  );
}

/** Who moved the balance: the customer at checkout, else a staff member, an app or the system. */
function byWhom(transaction: GiftCardTransaction, t: (key: GiftCardMessageKey, vars?: Record<string, string | number>) => string, actorText: (actor: ReturnType<typeof typedActor>) => string): string {
  return transaction.actorType === "customer" ? t("byCustomer") : t("byName", { name: actorText(typedActor(transaction)) });
}

/** Newest first: what moved the balance, by whom, on which order. */
function TransactionsCard({ card, transactions }: { card: GiftCardDetailRecord; transactions: GiftCardTransaction[] }) {
  const t = useMessages(giftCardsMessages);
  const actorText = useActorText(transactions.map((transaction) => (transaction.actorType === "customer" ? null : typedActor(transaction))));
  return (
    <Card>
      <CardHeader>
        <CardTitle>{t("transactions")}</CardTitle>
      </CardHeader>
      {transactions.length === 0 ? (
        <CardContent><p className="text-body text-muted-foreground">{t("noTransactions")}</p></CardContent>
      ) : (
        <ul className="divide-y border-t">
          {transactions.map((transaction) => (
            <li key={transaction.id} className="flex flex-col gap-1 px-4 py-3 sm:flex-row sm:items-start sm:justify-between sm:gap-4">
              <div className="min-w-0 space-y-0.5">
                <p className="text-body font-medium">{t(`kind_${transaction.kind}`)}</p>
                <p className="text-body text-muted-foreground">
                  {when(transaction.createdAt)} · {byWhom(transaction, t, actorText)}
                  {transaction.orderId ? (
                    <> · <OrderLink id={transaction.orderId} number={transaction.orderNumber} /></>
                  ) : null}
                </p>
                {transaction.reason ? <p className="break-words text-body">“{transaction.reason}”</p> : null}
              </div>
              <div className="shrink-0 space-y-0.5 sm:text-end">
                <p className="text-body font-medium tabular-nums">
                  {transaction.amountMinor > 0 ? "+" : ""}{formatGiftCardMoney(transaction.amountMinor, card.currencyCode)}
                </p>
                <p className="text-body tabular-nums text-muted-foreground">
                  {t("balanceAfter", { amount: formatGiftCardMoney(transaction.balanceAfterMinor, card.currencyCode) })}
                </p>
              </div>
            </li>
          ))}
        </ul>
      )}
    </Card>
  );
}

/** Shopify's gift card page: balance and facts, the transactions, and the card's customer and note. */
export function GiftCardDetail({ card, transactions }: { card: GiftCardDetailRecord; transactions: GiftCardTransaction[] }) {
  const t = useMessages(giftCardsMessages);
  const { hasPermission } = usePermissions();
  const canManage = hasPermission(PERMISSIONS.GIFT_CARDS_MANAGE);
  const [dialog, setDialog] = useState<DialogName>(null);
  const formUsed = useOpenedOnce(dialog !== null && dialog !== "disable");
  const update = useUpdateGiftCard(card.id);
  const resend = useResendGiftCard(card.id);
  const closeDialog = (open: boolean) => { if (!open) setDialog(null); };
  const isDisabled = card.status === "disabled";
  const lastDay = formatGiftCardLastDay(card.expiresAt);
  const recipientContact = card.recipientEmail ?? card.recipientPhone;
  const canResend = Boolean(recipientContact || card.customer);

  const setStatus = (status: "active" | "disabled") => {
    update.mutate(
      { version: card.version, status },
      {
        onSuccess: () => {
          toast.success(t(status === "disabled" ? "disabled" : "enabled"));
          setDialog(null);
        },
        onError: (error) => {
          toast.error(giftCardErrorText(error, "saveFailed"));
          setDialog(null);
        },
      },
    );
  };

  const sendAgain = () => {
    resend.mutate(undefined, {
      onSuccess: () => toast.success(t("resent")),
      onError: (error) => toast.error(giftCardErrorText(error, "resendFailed")),
    });
  };

  const actions = canManage ? (
    <>
      {canResend ? (
        <Button type="button" variant="outline" loading={resend.isPending} onClick={sendAgain}>{t("resend")}</Button>
      ) : null}
      <Button type="button" variant="outline" onClick={() => setDialog("expiry")}>{t("changeExpiry")}</Button>
      {isDisabled ? (
        <Button type="button" variant="outline" loading={update.isPending} onClick={() => setStatus("active")}>{t("enable")}</Button>
      ) : (
        <Button type="button" variant="outline" onClick={() => setDialog("disable")}>{t("disable")}</Button>
      )}
      <Button type="button" onClick={() => setDialog("adjust")}>{t("adjustBalance")}</Button>
    </>
  ) : null;

  return (
    <Page width="detail" data-presence-root={presenceKey("gift-card", card.id)}>
      <PageHeader
        presence={<PresenceSlot presenceKey={presenceKey("gift-card", card.id)} revision={card.version} dirty={false} readOnly={!canManage} />}
        backTo="/admin/gift-cards"
        title={t("detailTitle", { last4: card.last4 })}
        status={<GiftCardStatusBadge card={card} />}
        actions={actions}
      />
      {!canManage ? (
        <ReadOnlyNotice />
      ) : null}
      <div className="grid gap-4 lg:grid-cols-3">
        <div className="min-w-0 space-y-4 lg:col-span-2">
          <Card>
            <CardContent className="space-y-4 pt-4">
              <div className="flex flex-col gap-1">
                <p className="text-body text-muted-foreground">{t("balance")}</p>
                <p className="flex flex-wrap items-baseline gap-x-2">
                  <span className="text-heading-lg tabular-nums">{formatGiftCardMoney(card.balanceMinor, card.currencyCode)}</span>
                  <span className="text-body tabular-nums text-muted-foreground">
                    / {formatGiftCardMoney(card.initialAmountMinor, card.currencyCode)}
                  </span>
                </p>
              </div>
              <dl className="grid gap-4 border-t pt-4 sm:grid-cols-2">
                <Fact label={t("initialValue")}>
                  <span className="tabular-nums">{formatGiftCardMoney(card.initialAmountMinor, card.currencyCode)}</span>
                </Fact>
                <Fact label={t("expires")}>
                  {lastDay ? (card.expired ? t("expiredOn", { date: lastDay }) : t("expiresOn", { date: lastDay })) : t("never")}
                </Fact>
                <Fact label={t("source")}><SourceText card={card} transactions={transactions} /></Fact>
                <Fact label={t("created")}>{when(card.createdAt)}</Fact>
              </dl>
            </CardContent>
          </Card>
          <TransactionsCard card={card} transactions={transactions} />
        </div>

        <div className="min-w-0 space-y-4">
          <Card>
            <CardHeader className="flex-row items-center justify-between gap-2">
              <CardTitle>{t("customerTitle")}</CardTitle>
              {canManage ? (
                <Button type="button" variant="link" size="sm" onClick={() => setDialog("details")}>{t("edit")}</Button>
              ) : null}
            </CardHeader>
            <CardContent className="space-y-4">
              {card.customer ? (
                <Link to="/admin/customers/$customerId/edit" params={{ customerId: card.customer.id }} className={standaloneLinkClassName}>
                  {card.customer.name}
                </Link>
              ) : (
                <p className="text-body text-muted-foreground">{t("noCustomer")}</p>
              )}
              <div className="space-y-1 border-t pt-4">
                <p className="text-heading-sm">{t("recipient")}</p>
                {card.recipientName || recipientContact ? (
                  <>
                    {card.recipientName ? <p className="text-body">{card.recipientName}</p> : null}
                    {recipientContact ? <p className="break-all text-body text-muted-foreground">{recipientContact}</p> : null}
                  </>
                ) : (
                  <p className="text-body text-muted-foreground">{t("noRecipient")}</p>
                )}
                {card.message ? <p className="break-words pt-1 text-body">“{card.message}”</p> : null}
              </div>
            </CardContent>
          </Card>
          <Card>
            <CardHeader className="flex-row items-center justify-between gap-2">
              <CardTitle>{t("noteTitle")}</CardTitle>
              {canManage ? (
                <Button type="button" variant="link" size="sm" onClick={() => setDialog("details")}>{t("edit")}</Button>
              ) : null}
            </CardHeader>
            <CardContent>
              <p className={card.note ? "whitespace-pre-wrap break-words text-body" : "text-body text-muted-foreground"}>
                {card.note ?? t("noNote")}
              </p>
            </CardContent>
          </Card>
        </div>
      </div>

      {canManage ? (
        <>
          {formUsed ? (
            <Suspense fallback={null}>
              <AdjustBalanceDialog card={card} open={dialog === "adjust"} onOpenChange={closeDialog} />
              <ExpiryDialog card={card} open={dialog === "expiry"} onOpenChange={closeDialog} />
              <EditDetailsDialog card={card} open={dialog === "details"} onOpenChange={closeDialog} />
            </Suspense>
          ) : null}
          <ConfirmDialog
            open={dialog === "disable"}
            onOpenChange={update.guardClose((open) => { if (!open) setDialog(null); })}
            title={t("disableTitle", { last4: card.last4 })}
            description={t("disableBody")}
            confirmLabel={t("disable")}
            cancelLabel={t("cancel")}
            isLoading={update.isPending}
            onConfirm={() => setStatus("disabled")}
          />
        </>
      ) : null}
    </Page>
  );
}

