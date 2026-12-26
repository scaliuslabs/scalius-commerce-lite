import { lazy, Suspense, useEffect, useRef, useState } from "react";
import { sessionReasonOf, type SessionStatus } from "@scalius/shared/payment-session-state";
import { orderHeldAmount } from "@scalius/shared/order-admin-actions";
import { isOrderOver } from "@scalius/shared/order-due";
import { refundRecordedByHand } from "@scalius/shared/order-payment-methods";
import { RECORDED_PAYMENT_METHOD } from "@scalius/shared/recorded-payment";
import { isQualifiedProviderId } from "@scalius/shared/plugins/providers/ids";
import { SETTLED_SHIPMENT_STATUSES } from "@scalius/shared/shipment-state";
import { useOpenedOnce } from "~/hooks/use-opened-once";
import { InlineError } from "~/components/admin/states/InlineError";
import { pollWhileOffline } from "~/lib/admin-query-client";
import { useQuery } from "@tanstack/react-query";
import { Alert, AlertDescription, AlertTitle } from "~/components/ui/alert";
import { Card, CardContent, CardHeader, CardTitle } from "~/components/ui/card";
import { standaloneLinkClassName } from "~/components/ui/link";
import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import { hasAppPaymentMethod, useAppPaymentMethodNames, useOrderPaymentApp } from "~/hooks/use-app-payment-method-names";
import { useOrderMoney } from "~/hooks/use-order-currency";
import { useOrderActionPermissions } from "~/hooks/use-order-action-permissions";
import { formatNumber, useMessages } from "~/i18n";
import { orderDetailLabel, orderDetailMessages, refundStateCopy, type OrderDetailMessageKey } from "~/i18n/order-detail";
import { cashBalanceLabel, orderMessages, paymentMethodLabel } from "~/i18n/orders";
import {
  orderCodQueryOptions,
  orderDisputesQueryOptions,
  orderPaymentsQueryOptions,
  type OrderPaymentsPayload,
} from "~/lib/api-query-options/orders";
import { useReconcileRefundAttempt } from "~/lib/api-mutations/orders";
import { ORDER_DETAIL_PREFETCH_STALE_MS } from "~/lib/order-detail-prefetch";
import { resolveOrderOperationalReadState } from "~/lib/order-operational-read-state";
import { resolveSavedOrderMoneySummary } from "@scalius/shared/order-money-presentation";
import { formatSavedMajorAmount } from "~/lib/order-money-format";
import { buildOrderPaymentPresentation } from "~/lib/order-payment-presentation";
import { formatCurrencyAmount, formatOrderDate, formatOrderTimestamp } from "./formatters";
import type { CodAction } from "./CodDialogs";
import { OperationalReadNotice } from "./OperationalReadNotice";
import { paymentBadge, statusBadgeVariant } from "./status-badges";
import { resolveOrderPrimaryAction, type OrderActionRequest } from "./primary-action";
import { isOffered, listedActions } from "./order-actions";
import { giftCardTenderLines } from "./gift-card-tender-lines";
import { getOrderItemName } from "./order-returns/shared";
import { OrderSummaryRows } from "./OrderItemsCard";
import type { Order, OrderRefundAttempt, OrderTimestamp } from "./types";
import { fromMinor, toMinor } from "@scalius/shared/money";

// The refund form loads the first time it opens.
const RefundDialog = lazy(() => import("./RefundDialog"));
const KeepRest = lazy(() => import("./KeepRest").then((module) => ({ default: module.KeepRest })));
// So do the cash-on-delivery dialogs (collected, failed, returned).
const CodDialogs = lazy(() => import("./CodDialogs").then((module) => ({ default: module.CodDialogs })));
// And the record-a-payment dialog.
const RecordPaymentDialog = lazy(() => import("./RecordPaymentDialog").then((module) => ({ default: module.RecordPaymentDialog })));
// And the one that sends the customer a payment link.
const PaymentLinkDialog = lazy(() => import("./PaymentLinkDialog").then((module) => ({ default: module.PaymentLinkDialog })));
// Gift-card tender rows (and their words) load only for an order a gift card paid.
const GiftCardTenderRows = lazy(() => import("./GiftCardTenderRows").then((module) => ({ default: module.GiftCardTenderRows })));
// Late money to return and payment updates that failed or wait (and their words) load only for an order that has one.
const PaymentIssues = lazy(() => import("./PaymentIssues").then((module) => ({ default: module.PaymentIssues })));
// Disputes (and their words) load only for an order that has one, or a payment one may be recorded on.
const DisputesSection = lazy(() => import("./DisputesSection").then((module) => ({ default: module.DisputesSection })));

type Payment = OrderPaymentsPayload["payments"][number];
type SessionAttempt = OrderPaymentsPayload["paymentSessionAttempts"][number];

const MANUAL_REFUND_CHECK_STATUSES = new Set(["processing", "provider_unknown", "provider_processing", "reconcile_required", "pending"]);
function sessionAttemptLabel(attempt: SessionAttempt): OrderDetailMessageKey {
  if (attempt.activeProcessing) return "session.processing";
  if (attempt.staleProcessing) return "session.unfinished";
  if (attempt.status === "created") return attempt.gateway === "stripe" ? "session.cardStarted" : "session.pageOpened";
  // Each state of a hosted payment has its words: a new one does not compile without them.
  return `session.${attempt.status as Exclude<SessionStatus, "created">}`;
}

function time(value: unknown): string | null {
  return formatOrderTimestamp(value as OrderTimestamp | null);
}

export function PaymentCard({ order, request }: { order: Order; request?: OrderActionRequest | null }) {
  const t = useMessages(orderDetailMessages);
  const o = useMessages(orderMessages);
  const { fmt } = useOrderMoney(order);
  const cardRef = useRef<HTMLDivElement>(null);
  const orderActions = useOrderActionPermissions();
  const canRefund = orderActions.canRefundOrders;
  const canRecordPayment = orderActions.canRecordPayments;
  const savedSummary = resolveSavedOrderMoneySummary(order);
  const money = (major: number) => (savedSummary ? formatSavedMajorAmount(major, savedSummary) : fmt(major));
  const isCOD = order.paymentMethod === "cod";
  const paid = Number(order.paidAmount ?? 0);

  const [historyOpen, setHistoryOpen] = useState(false);
  const [refundOpen, setRefundOpen] = useState(false);
  // Each opening mounts a fresh refund dialog (its own amount and request key).
  const [refundSession, setRefundSession] = useState(0);
  const refundLoaded = useOpenedOnce(refundOpen);
  const [codAction, setCodAction] = useState<CodAction | null>(null);
  // Each opening mounts fresh cash dialogs (their own fields), loaded the first time one opens.
  const [codSession, setCodSession] = useState(0);
  const [codCollector, setCodCollector] = useState("");
  const codLoaded = useOpenedOnce(codAction !== null);
  // Each opening mounts a fresh record-a-payment dialog (its own amount and request key).
  const [recordOpen, setRecordOpen] = useState(false);
  const [recordSession, setRecordSession] = useState(0);
  const recordLoaded = useOpenedOnce(recordOpen);
  const [linkOpen, setLinkOpen] = useState(false);
  const linkLoaded = useOpenedOnce(linkOpen);
  const terms = order.paymentTerms ?? null;

  // Payment history is optional: a failed read stays inside this card.
  const paymentsQuery = useQuery({
    ...orderPaymentsQueryOptions(order.id),
    staleTime: ORDER_DETAIL_PREFETCH_STALE_MS,
    // Live through the realtime hub; polls only while it is unreachable.
    refetchInterval: (query) => {
      if (pollWhileOffline(30_000)() === false) return false;
      const data = query.state.data;
      const busy = data?.paymentSessionAttempts?.some((attempt) => attempt.activeProcessing)
        || Boolean(data?.activeRefundOperation?.active && data.activeRefundOperation.locksOrder !== false)
        || data?.refundAttempts?.some((attempt) => attempt.active);
      return busy ? 30_000 : false;
    },
  });
  // Ignore warm cache until hydration so server and first client render agree.
  const paymentsResult = paymentsQuery.data ?? null;
  // Disputes (chargebacks): their own read, live through the realtime hub like the payments.
  const disputesQuery = useQuery({ ...orderDisputesQueryOptions(order.id), staleTime: ORDER_DETAIL_PREFETCH_STALE_MS });
  const disputesResult = disputesQuery.data ?? null;
  const historyFetching = paymentsQuery.isFetching;
  const refetchPayments = () => void paymentsQuery.refetch();
  const payments = paymentsResult?.payments ?? [];
  const sessionAttempts = paymentsResult?.paymentSessionAttempts ?? [];
  const webhookIssues = paymentsResult?.paymentWebhookIssues ?? [];
  const lateMoney = paymentsResult?.lateMoney ?? [];
  const refundAttempts: OrderRefundAttempt[] = paymentsResult?.refundAttempts ?? order.refundAttempts ?? [];
  const activeRefund = paymentsResult?.activeRefundOperation ?? order.activeRefundOperation ?? null;
  // An app's method reads as its provider's name (orders store `<plugin id>:<provider id>`).
  const appNames = useAppPaymentMethodNames(hasAppPaymentMethod([
    order.paymentMethod,
    order.paymentRecovery?.gateway,
    activeRefund?.gateway,
    ...payments.map((payment) => payment.paymentMethod),
    ...sessionAttempts.map((attempt) => attempt.gateway),
    ...webhookIssues.map((issue) => issue.provider),
    ...refundAttempts.map((attempt) => attempt.gateway),
    ...(disputesResult?.disputes ?? []).map((dispute) => dispute.gateway),
  ]));
  const methodLabel = (method: string) => paymentMethodLabel(o, method, order, appNames);
  // An app's method whose app is not active (or removed) can't refund, check or take a payment.
  const orderApp = useOrderPaymentApp(order.paymentMethod, hasAppPaymentMethod([order.paymentMethod]));
  const inactiveApp = orderApp === undefined || orderApp?.working ? null : orderApp?.appName ?? methodLabel(order.paymentMethod ?? "");
  const activeRefundCopy = activeRefund
    ? refundStateCopy(t, activeRefund.status, activeRefund.gateway, methodLabel(activeRefund.gateway))
    : null;
  // A refund its provider took and is completing is on its way: it locks nothing on the order.
  const isRefundLocked = Boolean(activeRefund?.active) && activeRefund?.locksOrder !== false;
  const plan = paymentsResult?.plan ?? null;
  // All that goes back, as Money to return says it, beside what is owed for returned goods.
  const backBesideGoods = Number(((order.moneyToReturn ?? 0) - order.refundDue).toFixed(6));
  // paidAmount is net of refunds; the gross is what came in.
  const refundedAmount = Number(order.refundedAmount ?? 0);
  const grossPaid = paid + refundedAmount;
  // Gift-card tender shows as its own rows: "Paid · <method>" counts only
  // the money the order's own method took (never the card's share).
  const paidDecimalPlaces = order.currencyDecimalPlaces;
  const giftCardLines = giftCardTenderLines(payments);
  const giftCardHeldMinor = giftCardLines
    .filter((line) => line.kind === "tender" && line.state !== "released")
    .reduce((total, line) => total + line.amountMinor, 0);
  const methodPaidMinor = Math.max(0, Math.round(grossPaid * 10 ** paidDecimalPlaces) - giftCardHeldMinor);
  const methodPaid = methodPaidMinor / 10 ** paidDecimalPlaces;
  // Money banks withdrew in disputes and kept: the store's loss, never owed by the buyer.
  const lostToDisputeMinor = disputesResult?.disputedMinor ?? 0;
  const lostToDispute = lostToDisputeMinor / 10 ** paidDecimalPlaces;
  // What the store still holds: what a refund could give back (the server's rule).
  const held = orderHeldAmount({ paid, disputed: lostToDispute });

  // Payments the provider took but flagged for review: paid, and the order is held until staff look.
  const flaggedPayments = payments.filter((payment) =>
    payment.review && payment.paymentType !== "refund" && (payment.status === "succeeded" || payment.status === "authorized"));
  // Where a refund draws from (the API's refund order); unknown until the payments read lands.
  const refundSources = paymentsResult?.refundSources ?? null;
  // Every payment a refund can take is paid back by hand (cash, a recorded transfer): it is recorded, not sent.
  const refundIsRecordOnly = refundRecordedByHand(order.paymentMethod, refundSources ?? []);
  const hasCashBalanceDueOnDelivery = plan?.status === "deposit_paid"
    && order.paymentStatus === "partial"
    && Number(order.balanceDue ?? 0) > 0;
  const sentUnits = order.items.reduce((sum, item) => sum + item.fulfilledQuantity, 0);

  // The cash actions the server lists for the order (at the door once it is out; at the counter or visit from confirmed on).
  const codActions = listedActions(order).cod;
  // An order that was to be paid at the door and was paid online meanwhile: its rider may still bring the cash.
  const wasCash = !isCOD && !hasCashBalanceDueOnDelivery && codActions.collect.available;
  const usesCashCollection = isCOD || hasCashBalanceDueOnDelivery || wasCash;
  const canRecordCodCollection = canRecordPayment && isOffered(codActions.collect);
  const canRecordCodFailure = orderActions.canEditOrders && isOffered(codActions.fail);
  const canRecordCodReturn = orderActions.canEditOrders && isOffered(codActions.return);

  const codQuery = useQuery({
    ...orderCodQueryOptions(order.id),
    enabled: usesCashCollection,
    staleTime: ORDER_DETAIL_PREFETCH_STALE_MS,
  });
  const codTracking = usesCashCollection ? codQuery.data?.tracking ?? null : null;
  const codRead = resolveOrderOperationalReadState({
    loading: codQuery.isLoading,
    error: codQuery.isError,
    fetching: codQuery.isFetching,
    hasData: codQuery.data !== undefined,
  });
  const codOpen = !codTracking || !["collected", "returned"].includes(codTracking.codStatus);
  const canOpenCollect = codRead.status === "ready" && canRecordPayment && codActions.collect.available;

  const refundCheckMutation = useReconcileRefundAttempt();
  const presentation = buildOrderPaymentPresentation({ orderStatus: order.status, balanceDue: order.balanceDue });
  const badge = paymentBadge(order);
  // Whether a link would work now, and why not, is the server's answer when the dialog opens.
  const canSendPaymentLink = orderActions.canEditOrders && !presentation.collectionClosed && presentation.amountDue > 0;
  // Money that came by hand (a bKash transfer, a cheque) on any order that still owes it.
  const canRecordByHand = canRecordPayment && !presentation.collectionClosed && presentation.amountDue > 0;
  const courierToTell = order.cashAtDoor && !terms ? courierToldCashBefore(order, payments) : null;

  const openCod = (action: CodAction) => {
    // Usually the rider who took the parcel collected the cash (R3-ORD-08); still editable.
    setCodCollector(latestCourierName(order));
    setCodSession((session) => session + 1);
    setCodAction(action);
  };
  const openRefund = () => {
    setRefundSession((session) => session + 1);
    setRefundOpen(true);
  };

  // The next-step button and the Returns card ask this card to open its own flows.
  useEffect(() => {
    if (request?.action !== "collectCod" && request?.action !== "refund") return;
    cardRef.current?.scrollIntoView({ behavior: "smooth", block: "start" });
    if (request.action === "collectCod" && canOpenCollect) openCod("collected");
    if (request.action === "refund" && canRefund && !isRefundLocked) openRefund();
    // Only a new request should open a dialog.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [request?.id]);

  const collectTitle = t(hasCashBalanceDueOnDelivery ? "cod.recordBalance" : presentation.amountDue > 0 ? "cod.markCollected" : "cod.recordBrought");
  // Collecting is the page's next step (header, phone bar) when it's due: it has one place.
  const showCollect = canRecordCodCollection && resolveOrderPrimaryAction(order, orderActions) !== "collectCod";

  const refreshButton = (
    <Button type="button" variant="ghost" size="sm" onClick={refetchPayments} loading={historyFetching}>
      {t("refresh")}
    </Button>
  );

  return (
    <Card ref={cardRef} id="order-payment" className="scroll-mt-4">
      <CardHeader className="flex-row items-center justify-between gap-2 space-y-0">
        <CardTitle>{t("payment.title")}</CardTitle>
        {badge ? <Badge variant={badge.variant}>{o(badge.key)}</Badge> : null}
      </CardHeader>
      <CardContent className="space-y-4">
        {inactiveApp ? (
          <Alert>
            <AlertDescription>{t("payment.appInactive", { app: inactiveApp, method: methodLabel(order.paymentMethod ?? "") })}</AlertDescription>
          </Alert>
        ) : null}
        {flaggedPayments.length > 0 ? (
          <Alert variant="warning" data-testid="payment-review">
            <AlertTitle>{t("review.title")}</AlertTitle>
            <AlertDescription>
              {flaggedPayments.map((payment) => (
                <p key={payment.id}>{t("review.reason", { method: methodLabel(payment.paymentMethod), reason: payment.review!.reason })}</p>
              ))}
              <p>{t("review.help")}</p>
            </AlertDescription>
          </Alert>
        ) : null}
        {activeRefundCopy && activeRefund ? (
          <div role="status" className="space-y-1">
            <p className="font-medium">{activeRefundCopy.label} · {formatCurrencyAmount(activeRefund.amount, activeRefund.currency)}</p>
            {activeRefundCopy.help ? <p className="text-muted-foreground">{activeRefundCopy.help}</p> : null}
          </div>
        ) : null}

        <dl className="space-y-1 tabular-nums">
          <OrderSummaryRows order={order} />
          {(order.returnedNotCharged ?? 0) > 0 ? <Row label={t(isOrderOver(order) ? "payment.notCharged" : "payment.returnedNotCharged")} value={`−${money(order.returnedNotCharged!)}`} /> : null}
          {methodPaidMinor > 0 ? (
            <Row label={t("payment.paidWith", { method: methodLabel(order.paymentMethod ?? "cod") })} value={money(methodPaid)} />
          ) : order.paymentMethod === "gift_card" && giftCardHeldMinor > 0 ? null : (
            <Row label={t("payment.method")} value={methodLabel(order.paymentMethod ?? "cod")} />
          )}
          {giftCardLines.some((line) => line.kind === "tender") ? <Suspense fallback={null}><GiftCardTenderRows order={order} payments={payments} kind="tender" /></Suspense> : null}
          {refundedAmount > 0 ? (
            <>
              <Row label={t("payment.refunded")} value={`−${money(refundedAmount)}`} />
              {giftCardLines.some((line) => line.kind === "storeCredit") ? <Suspense fallback={null}><GiftCardTenderRows order={order} payments={payments} kind="storeCredit" /></Suspense> : null}
              <div className="flex justify-between gap-4 border-t pt-1 font-medium">
                <dt>{t("payment.net")}</dt>
                <dd>{money(paid)}</dd>
              </div>
            </>
          ) : null}
          {lostToDisputeMinor > 0 ? (
            <>
              <Row label={t("payment.lostToDisputes")} value={`−${money(lostToDispute)}`} />
              <div className="flex justify-between gap-4 border-t pt-1 font-medium">
                <dt>{t("payment.storeHolds")}</dt>
                <dd>{money(held)}</dd>
              </div>
            </>
          ) : null}
          {!presentation.collectionClosed && presentation.amountDue > 0 ? (
            <div className="flex justify-between gap-4 border-t pt-1 font-medium">
              <dt>{t("payment.balanceDue")}</dt>
              <dd>{money(presentation.amountDue)}</dd>
            </div>
          ) : null}
          {order.refundDue > 0 ? (
            <div className="flex justify-between gap-4 border-t pt-1 font-medium">
              <dt>{o("refundOwed")}</dt>
              <dd>{money(order.refundDue)}</dd>
            </div>
          ) : null}
          {backBesideGoods > 0 ? (
            <div className="flex justify-between gap-4 border-t pt-1 font-medium">
              <dt>{t("payment.giveBack")}</dt>
              <dd>{money(backBesideGoods)}</dd>
            </div>
          ) : null}
          {plan ? (
            <>
              <Row
                label={t("plan.deposit")}
                value={`${fmt(plan.depositAmount)} · ${plan.depositPaidAt ? t("plan.paid") : presentation.collectionClosed ? t("plan.closed") : t("plan.pending")}`}
              />
              <Row
                label={t("plan.balance")}
                value={`${fmt(plan.status === "deposit_paid" ? presentation.amountDue : plan.balanceDue)} · ${plan.balancePaidAt
                  ? t("plan.paid")
                  : presentation.collectionClosed
                    ? t("plan.closed")
                    : plan.balanceDueDate ? t("plan.due", { date: plan.balanceDueDate }) : t("plan.pending")}`}
              />
            </>
          ) : null}
        </dl>

        {canRefund && !isRefundLocked && (order.failedRefund ?? 0) > 0 && order.refundDue <= 0 ? (
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className="text-muted-foreground">{t("payment.refundNotBack", { amount: money(order.failedRefund!) })}</p>
            <Suspense fallback={null}><KeepRest orderId={order.id} amount={money(order.failedRefund!)} /></Suspense>
          </div>
        ) : null}

        {/* A dispute is money the bank may take back: shown first, before anything else to do. */}
        {disputesResult && (disputesResult.disputes.length > 0 || (canRefund && disputesResult.handDisputePayments.length > 0)) ? (
          <Suspense fallback={null}>
            <DisputesSection
              order={order}
              disputes={disputesResult.disputes}
              payments={payments}
              handDisputePayments={disputesResult.handDisputePayments}
              canRecord={canRefund}
              methodLabel={methodLabel}
            />
          </Suspense>
        ) : null}

        {/* An invoice paid in full has no due date left to show. */}
        {terms && presentation.amountDue > 0 ? (
          <section className="space-y-2" aria-label={t("netTerms.title")} data-invoice-terms>
            <dl className="space-y-1">
              <Row label={t("netTerms.terms")} value={t("netTerms.netDays", { days: formatNumber(terms.days) })} />
              <div className="flex items-center justify-between gap-4">
                <dt className="text-muted-foreground">{t("netTerms.due")}</dt>
                <dd className="flex items-center gap-2">
                  {formatOrderDate(terms.dueAt)}
                  {terms.overdue && !presentation.collectionClosed ? <Badge variant="destructive">{t("netTerms.overdue")}</Badge> : null}
                </dd>
              </div>
            </dl>
          </section>
        ) : null}

        {paymentsQuery.isError ? (
          <InlineError title={t("history.failed")} error={paymentsQuery.error} onRetry={refetchPayments} />
        ) : null}

        {courierToTell !== null ? (
          <Alert variant="warning" data-testid="courier-cash-changed">
            <AlertDescription>
              {presentation.amountDue > 0
                ? t("paymentLink.courierCash", { courier: courierToTell || t("paymentLink.yourRider"), amount: money(presentation.amountDue) })
                : t("paymentLink.courierNothing", { courier: courierToTell || t("paymentLink.yourRider") })}
            </AlertDescription>
          </Alert>
        ) : null}

        {canSendPaymentLink || canRecordByHand ? (
          <div className="flex flex-wrap gap-2">
            {canSendPaymentLink ? (
              <Button type="button" variant="outline" size="sm" disabled={isRefundLocked} onClick={() => setLinkOpen(true)}>
                {t("paymentLink.send")}
              </Button>
            ) : null}
            {canRecordByHand ? (
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={isRefundLocked}
                onClick={() => {
                  setRecordSession((session) => session + 1);
                  setRecordOpen(true);
                }}
              >
                {t("netTerms.recordPayment")}
              </Button>
            ) : null}
          </div>
        ) : null}

        {webhookIssues.length > 0 || lateMoney.length > 0 ? (
          <Suspense fallback={null}>
            <PaymentIssues orderId={order.id} issues={webhookIssues} lateMoney={lateMoney} canSettle={canRefund} money={money} methodLabel={methodLabel} refreshButton={refreshButton} />
          </Suspense>
        ) : null}

        {sessionAttempts.length > 0 ? (
          <section className="space-y-2" aria-label={t("session.title")}>
            <div className="flex items-center justify-between gap-2">
              <h3 className="font-medium">{t("session.title")}</h3>
              {refreshButton}
            </div>
            <ul className="divide-y">
              {sessionAttempts.map((attempt) => {
                const reason = attempt.lastError ? sessionReasonOf(attempt.lastError) : null;
                return (
                  <li key={attempt.id} className="space-y-1 py-2" data-testid="session-attempt">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="font-medium">{t(sessionAttemptLabel(attempt))}</span>
                      <span className="tabular-nums">{formatCurrencyAmount(attempt.amount, attempt.currency)}</span>
                    </div>
                    {attempt.activeProcessing ? <p className="text-muted-foreground">{t("session.processingHelp")}</p> : null}
                    <p className="text-muted-foreground">
                      {[
                        methodLabel(attempt.gateway),
                        time(attempt.createdAt),
                        attempt.claimExpiresAt && !attempt.activeProcessing ? t("session.expires", { date: time(attempt.claimExpiresAt) ?? "" }) : null,
                      ].filter(Boolean).join(" · ")}
                    </p>
                    {attempt.lastError ? <p className="break-words text-destructive">{reason ? t(`session.reason.${reason}`) : attempt.lastError}</p> : null}
                  </li>
                );
              })}
            </ul>
          </section>
        ) : null}

        {usesCashCollection ? (
          <section className="space-y-2" aria-label={hasCashBalanceDueOnDelivery ? cashBalanceLabel(o, order) : methodLabel("cod")}>
            <OperationalReadNotice read={codRead} label={t("cod.loadFailed")} onRetry={() => void codQuery.refetch()} />
            {codTracking && codRead.status !== "unavailable" ? (
              <dl className="space-y-1.5">
                <div className="flex items-center justify-between gap-4">
                  <dt className="font-medium">{hasCashBalanceDueOnDelivery ? cashBalanceLabel(o, order) : methodLabel("cod")}</dt>
                  <dd>
                    <Badge variant={statusBadgeVariant(codTracking.codStatus)}>
                      {presentation.collectionClosed ? t("cod.closed") : orderDetailLabel(t, "cod.status.", codTracking.codStatus)}
                    </Badge>
                  </dd>
                </div>
                {presentation.collectionClosed ? (
                  <Row label={t("cod.lastStatus")} value={orderDetailLabel(t, "cod.status.", codTracking.codStatus)} />
                ) : null}
                {codTracking.deliveryAttempts > 0 ? <Row label={t("cod.attempts")} value={formatNumber(codTracking.deliveryAttempts)} /> : null}
                {codTracking.collectedBy ? <Row label={t("cod.collectedBy")} value={codTracking.collectedBy} /> : null}
                {codTracking.collectedAmountMinor ? <Row label={t("cod.collectedAmount")} value={money(fromMinor(codTracking.collectedAmountMinor, order.currencyDecimalPlaces))} /> : null}
                {codTracking.codStatus === "failed" && codTracking.failureReason ? <Row label={t("cod.failureReason")} value={orderDetailLabel(t, "cod.reason.", codTracking.failureReason)} /> : null}
                {codTracking.codStatus === "failed" && codTracking.failureNote ? <Row label={t("cod.notes")} value={codTracking.failureNote} /> : null}
              </dl>
            ) : null}
            {codRead.status === "ready" && codOpen && (showCollect || (isCOD && (canRecordCodFailure || canRecordCodReturn))) ? (
              <div className="flex flex-wrap gap-2">
                {showCollect ? (
                  <Button size="sm" variant="outline" disabled={!codActions.collect.available} onClick={() => openCod("collected")}>{collectTitle}</Button>
                ) : null}
                {isCOD && canRecordCodFailure ? (
                  <Button size="sm" variant="outline" disabled={!codActions.fail.available} onClick={() => openCod("failed")}>
                    {t("cod.recordFailure")}
                  </Button>
                ) : null}
                {isCOD && canRecordCodReturn ? (
                  <Button size="sm" variant="outline" disabled={!codActions.return.available} onClick={() => openCod("returned")}>
                    {t("cod.markReturned")}
                  </Button>
                ) : null}
              </div>
            ) : null}
          </section>
        ) : null}

        {refundAttempts.length > 0 ? (
          <section className="space-y-2" aria-label={t("refund.history")}>
            <div className="flex items-center justify-between gap-2">
              <h3 className="font-medium">{t("refund.history")}</h3>
              {refreshButton}
            </div>
            <ul className="divide-y">
              {refundAttempts.map((attempt) => {
                const checking = refundCheckMutation.isPending && refundCheckMutation.variables?.attemptId === attempt.id;
                const when = time(attempt.refundedAt ?? attempt.failedAt ?? attempt.createdAt);
                const copy = refundStateCopy(t, attempt.status, attempt.gateway, methodLabel(attempt.gateway));
                return (
                  <li key={attempt.id} className="space-y-1 py-2">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="font-medium">{copy.label}</span>
                      <span className="tabular-nums">{formatCurrencyAmount(attempt.amount, attempt.currency)}</span>
                    </div>
                    {attempt.refundedAt || !copy.help ? null : <p className="text-muted-foreground">{copy.help}</p>}
                    {attempt.lastError ? <p className="break-words text-destructive">{attempt.lastError}</p> : null}
                    <p className="text-muted-foreground">
                      {[attempt.reason ? orderDetailLabel(t, "refund.reason.", attempt.reason) : null, when].filter(Boolean).join(" · ")}
                    </p>
                    {attempt.lines?.length ? (
                      <p className="text-muted-foreground">
                        {attempt.lines.map((line) => `${formatNumber(line.quantity)} × ${getOrderItemName(order.items.find((item) => item.id === line.orderItemId))}`).join(", ")}
                      </p>
                    ) : null}
                    {canRefund && attempt.active && MANUAL_REFUND_CHECK_STATUSES.has(attempt.status) ? (
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        onClick={() => refundCheckMutation.mutate({ orderId: order.id, attemptId: attempt.id }, { onSettled: refetchPayments })}
                        disabled={refundCheckMutation.isPending && !checking}
                        loading={checking}
                      >
                        {t("refund.checkNow")}
                      </Button>
                    ) : null}
                  </li>
                );
              })}
            </ul>
          </section>
        ) : null}

        {payments.length > 0 ? (
          <section className="space-y-2">
            <Button type="button" variant="link" size="sm" onClick={() => setHistoryOpen((open) => !open)} aria-expanded={historyOpen}>
              {historyOpen ? t("history.hide") : t("history.show", { count: payments.length })}
            </Button>
            {historyOpen ? (
              <ul className="divide-y">
                {payments.map((payment) => (
                  <li key={payment.id} className="space-y-1 py-2">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="font-medium">
                        {orderDetailLabel(t, "payment.type.", payment.paymentType)} · {methodLabel(payment.paymentMethod)}
                      </span>
                      <span className="tabular-nums">{formatCurrencyAmount(payment.amount, payment.currency)}</span>
                    </div>
                    <p className="break-all text-muted-foreground">
                      {[
                        orderDetailLabel(t, "payment.status.", payment.status),
                        time(payment.createdAt),
                        payment.providerRef,
                        payment.codCollectedBy ? t("cod.collectedByName", { name: payment.codCollectedBy }) : null,
                      ].filter(Boolean).join(" · ")}
                    </p>
                    {payment.codReceiptUrl ? (
                      <a href={payment.codReceiptUrl} target="_blank" rel="noreferrer" className={standaloneLinkClassName}>
                        {t("cod.receipt")}
                      </a>
                    ) : null}
                  </li>
                ))}
              </ul>
            ) : null}
          </section>
        ) : null}

        {canRefund && isOffered(listedActions(order).refund) ? (
          <Button variant="outline" size="sm" disabled={!listedActions(order).refund.available || !refundSources} onClick={openRefund}>
            {t(refundIsRecordOnly ? "refund.recordManual" : "refund.issue")}
          </Button>
        ) : null}
      </CardContent>

      {codLoaded ? (
        <Suspense fallback={null}>
          <CodDialogs
            key={codSession}
            orderId={order.id}
            action={codAction}
            onClose={() => setCodAction(null)}
            initialCollector={codCollector}
            hasBalanceDue={hasCashBalanceDueOnDelivery}
            delivered={["delivered", "completed"].includes(order.status.toLowerCase())}
            collectTitle={collectTitle}
            currencyCode={order.currencyCode}
            amountDue={presentation.amountDue}
            sentUnits={sentUnits}
            partlyDelivered={(order.shipments ?? []).some((shipment) => shipment.status === "partial_delivered")}
            money={money}
            canCollect={canRecordCodCollection}
            canFail={canRecordCodFailure}
            canReturn={canRecordCodReturn}
          />
        </Suspense>
      ) : null}

      {recordLoaded ? (
        <Suspense fallback={null}>
          <RecordPaymentDialog
            key={recordSession}
            open={recordOpen}
            onClose={() => setRecordOpen(false)}
            orderId={order.id}
            orderVersion={order.version}
            currencyCode={order.currencyCode}
            balanceDue={presentation.amountDue}
            invoice={Boolean(terms)}
            money={money}
          />
        </Suspense>
      ) : null}
      {linkLoaded ? (
        <Suspense fallback={null}><PaymentLinkDialog open={linkOpen} onClose={() => setLinkOpen(false)} orderId={order.id} /></Suspense>
      ) : null}
      {refundLoaded && refundSources ? (
        <Suspense fallback={null}>
          <RefundDialog
            key={refundSession}
            order={order}
            open={refundOpen}
            onOpenChange={setRefundOpen}
            paid={held}
            money={money}
            locked={isRefundLocked}
            refundSources={refundSources}
            refundLimit={paymentsResult?.refundLimit ?? null}
          />
        </Suspense>
      ) : null}
    </Card>
  );
}

const momentOf = (value: OrderTimestamp): number => new Date(typeof value === "number" ? value * 1000 : value).getTime();

/**
 * The courier service or own rider holding a parcel sent before the customer
 * paid online or by hand: they still collect what they were told then. Null when there is none.
 */
function courierToldCashBefore(order: Pick<Order, "shipments">, payments: ReadonlyArray<Pick<Payment, "paymentMethod" | "paymentType" | "status" | "createdAt">>): string | null {
  const paidSince = payments.filter((payment) => payment.status === "succeeded" && payment.paymentType !== "refund"
    && (payment.paymentMethod === "stripe" || payment.paymentMethod === RECORDED_PAYMENT_METHOD || isQualifiedProviderId(payment.paymentMethod)));
  const parcel = (order.shipments ?? []).find((shipment) =>
    !(SETTLED_SHIPMENT_STATUSES as readonly string[]).includes(shipment.status)
    && paidSince.some((payment) => momentOf(payment.createdAt) > momentOf(shipment.createdAt)));
  return parcel ? (parcel.providerType === "manual" ? parcel.courierName : parcel.providerName ?? parcel.courierName) ?? "" : null;
}

/** Who took the most recent parcel: your rider's name, or the courier service. */
function latestCourierName(order: Pick<Order, "shipments">): string {
  const when = (value: OrderTimestamp) => (value instanceof Date ? value.getTime() : typeof value === "number" ? value : Date.parse(value));
  const latest = [...(order.shipments ?? [])]
    .filter((shipment) => shipment.status.toLowerCase() !== "cancelled")
    .sort((a, b) => when(b.createdAt) - when(a.createdAt))[0];
  if (!latest) return "";
  const name = latest.providerType === "manual" ? latest.courierName : latest.providerName ?? latest.courierName;
  return name?.trim() ?? "";
}

function Row({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex justify-between gap-4">
      <dt className="text-muted-foreground">{label}</dt>
      <dd className="min-w-0 break-words text-end">{value}</dd>
    </div>
  );
}
