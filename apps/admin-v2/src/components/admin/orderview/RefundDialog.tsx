// The refund dialog of the Payment card, loaded the first time it opens so the
// order page's first render carries no refund form.
import { useState, type FormEvent } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Alert, AlertDescription } from "~/components/ui/alert";
import { Button } from "~/components/ui/button";
import { Checkbox } from "~/components/ui/checkbox";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "~/components/ui/dialog";
import { ChoiceField, Field } from "~/components/ui/field";
import { SearchableSelect } from "~/components/ui/searchable-select";
import { MoneyInput, useUnreadAmount } from "~/components/admin/shared/MoneyInput";
import { Label } from "~/components/ui/label";
import { NumberInput } from "~/components/ui/number-input";
import { useMessages } from "~/i18n";
import { giftCardOrderMessages } from "~/i18n/gift-card-orders";
import { refundRefusalMessages } from "~/i18n/refund-refusals";
import { orderDetailLabel } from "~/i18n/order-detail";
import { orderPaymentDialogMessages } from "~/i18n/order-payment-dialogs";
import { orderReturnsQueryOptions } from "~/lib/api-query-options/orders";
import { ORDER_DETAIL_PREFETCH_STALE_MS } from "~/lib/order-detail-prefetch";
import { resourceMessages } from "~/i18n/resource";
import { invalidateOrder, orderErrorMessage, useRefundOrder } from "~/lib/api-mutations/orders";
import { toast } from "~/lib/toast";
import { readAdminApiError } from "~/lib/admin-api-error";
import { RefundSettlementField, refundSettlementBody, type RefundSettlement } from "./RefundSettlementField";
import { clampQuantity, getOrderItemName, returnedQuantities } from "./order-returns/shared";
import {
  asksWhatRefundIsFor,
  fullRefundCancelsOrder,
  initialRefundAmount,
  owedLineQuantities,
  refundLinesBody,
  refundableCharges,
  refundableLines,
  suggestedRefundAmount,
  unitsLeftToRefund,
  unsentAfterRefund,
} from "./refund-lines";
import type { Order } from "./types";
import type { OrderPaymentsPayload } from "~/lib/api-query-options/orders";
import { refundSettlementTotals } from "@scalius/shared/refund-sources";
import { toMinor } from "@scalius/shared/money";
import { refundRecordedByHand } from "@scalius/shared/order-payment-methods";
import { REFUND_REASONS } from "@scalius/shared/refund-reasons";
import { cashForDue, typedMinor } from "~/lib/typed-money";
import { CommandKeyNotice } from "~/components/admin/shared/CommandKeyNotice";

/**
 * The API's refusal of a refund larger than the order kept (gift cards it sold
 * were spent, or are still to be issued), from its minor units into the
 * order's major units; null for any other failure.
 */
function giftCardRefundLimit(error: unknown, decimalPlaces: number): { max: number; spent: number; unissued: number } | null {
  const details = readAdminApiError(error)?.details as Record<string, unknown> | undefined;
  if (details?.reason !== "gift_card_value_spent") return null;
  const major = (minor: unknown) => (Number.isSafeInteger(minor) && (minor as number) > 0 ? (minor as number) / 10 ** decimalPlaces : 0);
  return { max: major(details.maxRefundMinor), spent: major(details.spentMinor), unissued: major(details.unissuedMinor) };
}

/** The API refused because banks withdrew the money in disputes: the most it can refund (major units), or null. */
function lostToDisputeLimit(error: unknown, decimalPlaces: number): number | null {
  const details = readAdminApiError(error)?.details as Record<string, unknown> | undefined;
  if (details?.reason !== "payment_lost_to_dispute") return null;
  return Number.isSafeInteger(details.maxRefundMinor) ? (details.maxRefundMinor as number) / 10 ** decimalPlaces : 0;
}

/** The API refused because the refund would draw on a payment with an open dispute. */
function refusedForDispute(error: unknown): boolean {
  return (readAdminApiError(error)?.details as Record<string, unknown> | undefined)?.reason === "payment_disputed";
}

type RefundSource = OrderPaymentsPayload["refundSources"][number];

/**
 * How much of a refund staff pay back by hand (cash on delivery, a recorded
 * bank transfer), in minor units: the split `processRefund()` allocates,
 * previewed from the payments read's ordered sources.
 */
function manualRefundShareMinor(sources: readonly RefundSource[], amountMinor: number, decimalPlaces: number): number {
  const scale = 10 ** decimalPlaces;
  return refundSettlementTotals(
    sources.map((source) => ({ settlement: source.settlement, refundableMinor: Math.round(source.refundable * scale) })),
    amountMinor,
  ).manual;
}

/**
 * Mounted fresh for each opening (the card changes its `key`), so every
 * refund starts from what is owed and carries its own request key: a repeated
 * submit replays the first refund.
 */
export default function RefundDialog({ order, open, onOpenChange, paid: ownPaid, money, locked, refundSources, refundLimit = null }: {
  order: Order;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** What the store holds of the order's own money: with the money set aside among the sources, the most that can go back. */
  paid: number;
  money: (major: number) => string;
  /** A refund is already running at the provider. */
  locked: boolean;
  /** Where an original-method refund draws from, in refund order (the order's payments read). */
  refundSources: readonly RefundSource[];
  /** The most the gift cards this order sold leave refundable (some were spent), from the payments read; null when only `paid` bounds it. */
  refundLimit?: number | null;
}) {
  const t = useMessages(orderPaymentDialogMessages);
  const r = useMessages(resourceMessages);
  const g = useMessages(giftCardOrderMessages);
  const why = useMessages(refundRefusalMessages);
  const owed = initialRefundAmount(order);
  const overpaid = order.overpaid ?? 0;
  // Money that came late is not the order's: it can go back whatever the order owes, and it goes back first when no units are named.
  const setAside = refundSources.reduce((sum, source) => source.setAside ? sum + source.refundable : sum, 0);
  const [amount, setAmount] = useState<number | null>(owed ?? (setAside > 0 ? setAside : null));
  const [amountError, setAmountError] = useState<string | null>(null);
  const [reason, setReason] = useState<string>(order.refundDue > 0 ? "returned_items" : "requested_by_customer");
  const [settlement, setSettlement] = useState<RefundSettlement>("original");
  // A late payment its provider could not refund: staff may decide to pay it back by hand instead.
  const [byHand, setByHand] = useState(false);
  // The manual share (minor units) the merchant confirmed paying back: a changed share asks again.
  const [confirmedManualMinor, setConfirmedManualMinor] = useState<number | null>(null);
  const [manualError, setManualError] = useState(false);
  const queryClient = useQueryClient();
  // A refund of what came back starts with the returned lines named.
  const [lineQuantities, setLineQuantities] = useState<Record<string, number>>(() => order.refundDue > 0 ? owedLineQuantities(order.items) : {});
  const lineChoices = refundableLines(order.items);
  // Which of them are back in the shop, from the read the Returns card already made.
  const { data: returnsRead } = useQuery({ ...orderReturnsQueryOptions(order.id), staleTime: ORDER_DETAIL_PREFETCH_STALE_MS });
  const cameBack = returnedQuantities(returnsRead?.returns ?? []);
  // The order's charges (a cash fee, a gift box): never given back with goods unless staff tick them.
  const chargeChoices = refundableCharges(order);
  const [chargeKeys, setChargeKeys] = useState<ReadonlySet<string>>(new Set());
  const chargeId = (charge: { appId: string; key: string }) => `${charge.appId}.${charge.key}`;
  const namedCharges = chargeChoices.filter((charge) => chargeKeys.has(chargeId(charge)));
  const chargesMinor = namedCharges.reduce((sum, charge) => sum + charge.leftMinor, 0);
  // Money that names no item: staff say it is goodwill, so an item that comes back later is still owed in full.
  const [goodwill, setGoodwill] = useState(false);
  const [purposeError, setPurposeError] = useState(false);
  const mutation = useRefundOrder();
  // An earlier send got no definite answer: the refund may have gone through, so the key stays and staff check first.
  const notice = mutation.notice({ orderId: order.id });
  // The most the server said this refund can be (gift cards the order sold were spent).
  const decimalPlaces = order.currencyDecimalPlaces;
  const unread = useUnreadAmount(order.currencyCode, { exact: true });
  const refusal = giftCardRefundLimit(mutation.error, decimalPlaces);
  // The true maximum from the start (the payments read, for a refund naming no lines), then what
  // the server said for the lines named: naming gift-card units not issued yet can raise it.
  const namesItems = Object.values(lineQuantities).some((quantity) => quantity > 0);
  const namesLines = namesItems || namedCharges.length > 0;
  // A refund that names units gives back the order's own money only, as the server allocates it.
  const paid = namesLines ? ownPaid : Number((ownPaid + setAside).toFixed(6));
  const sources = namesLines ? refundSources.filter((source) => !source.setAside) : refundSources;
  const canReturnByHand = settlement === "original" && sources.some((source) => source.returnableByHand);
  const previewSources = byHand && canReturnByHand
    ? sources.map((source) => source.returnableByHand ? { ...source, settlement: "manual" as const } : source)
    : sources;
  const preview = namesLines ? null : refundLimit;
  const limit = refusal ? Math.min(paid, refusal.max) : Math.min(paid, preview ?? paid);
  const boundByGiftCards = !refusal && preview !== null && preview < paid;

  const value = amount ?? Number.NaN;
  const valid = Number.isFinite(value) && value > 0 && value <= limit;
  // What the split is previewed for: the typed amount, else everything refundable (minor units of the order's currency).
  const previewMinor = toMinor(valid ? value : limit, decimalPlaces);
  // Store credit hands over a gift card, not money: nothing to confirm. An
  // original-method refund's cash or transfer share is paid back by hand.
  const previewManualMinor = settlement === "original" ? manualRefundShareMinor(previewSources, previewMinor, decimalPlaces) : 0;
  // Every payment it can take is paid back by hand: the refund is recorded, not sent (whatever amount is typed).
  const byHandOnly = refundRecordedByHand(order.paymentMethod, previewSources);
  const recordOnly = settlement === "original" && byHandOnly;
  // What staff confirm they paid back: the share of the amount entered. No
  // amount, no claim: the dialog never says money went back before one is typed.
  const manualMinor = valid ? previewManualMinor : 0;
  const manual = manualMinor > 0;
  const manualConfirmed = manual && confirmedManualMinor === manualMinor;
  const manualAmount = money(manualMinor / 10 ** decimalPlaces);
  // What notes and coins can make of it (whole taka): the refund is recorded as it is owed.
  const manualCash = cashForDue(manualMinor / 10 ** decimalPlaces, order.currencyCode);
  const cancelsOrder = valid && toMinor(value, decimalPlaces) >= toMinor(paid, decimalPlaces) && fullRefundCancelsOrder(order);
  const unsent = valid ? unsentAfterRefund(order, lineQuantities, toMinor(value, decimalPlaces) - chargesMinor, toMinor(ownPaid, decimalPlaces) - chargesMinor) : null;
  const asksPurpose = !namesLines && asksWhatRefundIsFor(order, amount);
  // Charges alone go back exactly, and never less than what they cost.
  const chargeProblem = (): string | null => {
    if (chargesMinor === 0 || !valid) return null;
    const minor = toMinor(value, decimalPlaces);
    return minor < chargesMinor || (!namesItems && minor !== chargesMinor) ? t("refund.chargesAmount", { amount: money(chargesMinor / 10 ** decimalPlaces) }) : null;
  };
  const problem = (): string | null => (valid ? chargeProblem() : unread(amount) ?? t("refund.amountInvalid", { amount: money(limit) }));
  // The confirm button echoes the live amount, e.g. "Record ৳500 cash refund", only while it is valid.
  const confirmLabel = settlement === "store_credit"
    ? valid ? g("refundTo.issueAmount", { amount: money(value) }) : g("refundTo.issue")
    : valid
      ? t(recordOnly ? "refund.recordManualAmount" : "refund.issueAmount", { amount: money(value) })
      : t(recordOnly ? "refund.recordManual" : "refund.issue");

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (mutation.isPending || locked) return;
    const found = problem();
    setAmountError(found);
    if (found) {
      document.getElementById("refundAmount")?.focus();
      return;
    }
    if (asksPurpose && !goodwill) {
      setPurposeError(true);
      document.getElementById("refundGoodwill")?.focus();
      return;
    }
    if (manual && !manualConfirmed) {
      setManualError(true);
      document.getElementById("manualSettlementConfirmed")?.focus();
      return;
    }
    const intent = {
      // The amount typed, in the order currency's minor units: the API takes integers only.
      amountMinor: typedMinor(value, order.currencyCode),
      reason,
      lines: refundLinesBody(order.items, lineQuantities),
      // Money paid beyond the total settles no item either: one that comes back later is still owed in full.
      ...(asksPurpose || (value <= overpaid && !namesLines) ? { goodwill: true } : {}),
      ...(namedCharges.length > 0 ? { charges: namedCharges.map(({ appId, key }) => ({ appId, key })) } : {}),
      manualSettlementConfirmed: manual ? true : undefined,
      ...(byHand && canReturnByHand ? { returnLatePaymentByHand: true } : {}),
      ...refundSettlementBody(settlement),
    };
    mutation.mutate(
      { orderId: order.id, ...intent },
      {
        onSuccess: (result) => {
          // Accepted by the provider and still completing: a success, its amount on its way.
          const processingMinor = result.processingAmountMinor ?? 0;
          if (processingMinor > 0) toast.success(t("refund.onItsWay", { amount: money(processingMinor / 10 ** decimalPlaces) }));
          onOpenChange(false);
        },
      },
    );
  }

  return (
    <Dialog open={open} onOpenChange={mutation.guardClose(onOpenChange)}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{t(recordOnly ? "refund.recordManual" : "refund.issue")}</DialogTitle>
          <DialogDescription>
            {settlement === "store_credit"
              ? g("refundTo.description")
              : recordOnly
                ? t("refund.manualHelp")
                : manual
                  ? t("refund.mixedHelp", { manual: manualAmount, other: money((previewMinor - manualMinor) / 10 ** decimalPlaces) })
                  : previewManualMinor > 0
                    ? t("refund.mixedHelpAny")
                    : t("refund.help")}
          </DialogDescription>
        </DialogHeader>
        {cancelsOrder ? (
          <Alert variant="warning">
            <AlertDescription>{t("refund.cancelsOrder")}</AlertDescription>
          </Alert>
        ) : null}
        <form id="order-refund" method="post" className="space-y-4" onSubmit={submit} noValidate>
          <CommandKeyNotice notice={notice} target="order">
            <Button type="button" variant="outline" size="sm" onClick={() => void invalidateOrder(queryClient, order.id)}>
              {t("refund.checkOrder")}
            </Button>
          </CommandKeyNotice>
          {mutation.isError ? (
            <Alert variant="destructive">
              <AlertDescription>
                {refusal
                  ? [
                    refusal.spent > 0 ? why("giftCardSpent", { spent: money(refusal.spent), max: money(refusal.max) }) : null,
                    refusal.unissued > 0 ? why("giftCardUnissued", { unissued: money(refusal.unissued), max: money(refusal.max) }) : null,
                  ].filter(Boolean).join(" ") || t("refund.max", { amount: money(refusal.max) })
                  : refusedForDispute(mutation.error) ? why("paymentDisputed")
                    : lostToDisputeLimit(mutation.error, decimalPlaces) !== null ? why("paymentLostToDispute", { max: money(lostToDisputeLimit(mutation.error, decimalPlaces)!) })
                    : orderErrorMessage(mutation.error)}
              </AlertDescription>
            </Alert>
          ) : null}
          <Field
            id="refundAmount"
            label={t("refund.amount")}
            error={amountError ?? undefined}
            help={order.refundDue > 0
              ? `${overpaid > 0 ? `${t("refund.alsoOverpaid", { owed: money(overpaid) })} ` : ""}${(order.returnDeliveryShare ?? 0) > 0
                ? t("refund.maxOwedDelivery", { owed: money(order.refundDue), delivery: money(order.returnDeliveryShare!), amount: money(limit) })
                : t("refund.maxOwed", { owed: money(order.refundDue), amount: money(limit) })}`
              : overpaid > 0
                ? t("refund.maxOverpaid", { owed: money(overpaid), amount: money(limit) })
              : boundByGiftCards
                ? why("giftCardLimit", { max: money(limit) })
                : t("refund.max", { amount: money(limit) })}
          >
            <MoneyInput
              exact
              currencyCode={order.currencyCode}
              value={amount}
              disabled={locked}
              onValueChange={(next) => {
                setAmount(next);
                if (amountError) setAmountError(null);
              }}
              onBlur={() => setAmountError(amount === null ? null : problem())}
            />
          </Field>
          {/* Beside the amount that decides it: on a phone the items are below. */}
          <p role="status" className="text-body font-medium empty:hidden">
            {unsent?.unsent === "still_sent" ? t("refund.stillSent", { cost: money(unsent.costMinor / 10 ** decimalPlaces) }) : unsent?.unsent === "kept_back" && !cancelsOrder ? t("refund.keptBack") : null}
          </p>
          <Field id="refundReason" label={t("refund.reason")}>
            <SearchableSelect
              triggerClassName="w-full"
              value={reason}
              onValueChange={setReason}
              options={REFUND_REASONS.map((each) => ({ value: each, label: orderDetailLabel(t, "refund.reason.", each) }))}
            />
          </Field>
          {lineChoices.length > 0 ? (
            <div role="group" aria-labelledby="refundLines-label" className="flex min-w-0 flex-col gap-1">
              <Label id="refundLines-label">
                {t("refund.lines")}
                {asksPurpose ? null : <span className="font-normal text-muted-foreground"> {t("refund.linesOptional")}</span>}
              </Label>
              <ul className="divide-y rounded-lg border">
                {lineChoices.map((item) => {
                  const name = getOrderItemName(item);
                  const left = unitsLeftToRefund(item);
                  return (
                    <li key={item.id} className="flex items-center justify-between gap-3 px-3 py-2 text-body">
                      <div className="min-w-0">
                        <p className="font-medium">{name}</p>
                        <p className="text-muted-foreground">
                          {left === 0 ? t("refund.linesNone") : left < item.quantity ? t("refund.linesLeft", { left, count: item.quantity }) : t("refund.linesOrdered", { count: item.quantity })}
                          {left > 0 && cameBack.has(item.id) ? ` · ${t("refund.linesBack", { count: cameBack.get(item.id)! })}` : null}
                        </p>
                      </div>
                      <NumberInput
                        id={`refund-line-${item.id}`}
                        integer
                        className="w-20 shrink-0"
                        aria-label={t("refund.linesQty", { name })}
                        disabled={locked || left === 0}
                        value={lineQuantities[item.id] ?? 0}
                        onValueChange={(value) => {
                          const next = { ...lineQuantities, [item.id]: clampQuantity(value, left) };
                          setLineQuantities(next);
                          // The amount follows the items until staff type their own.
                          if (amount === null || amount === suggestedRefundAmount(order, lineQuantities, chargesMinor)) {
                            setAmount(suggestedRefundAmount(order, next, chargesMinor));
                            setAmountError(null);
                          }
                          // Naming unissued gift-card units changes the most the server allows: ask it again.
                          if (refusal) mutation.reset();
                        }}
                      />
                    </li>
                  );
                })}
              </ul>
              <p className="text-body text-muted-foreground">{t("refund.linesHelp")}</p>
              {asksPurpose ? (
                <ChoiceField
                  id="refundGoodwill"
                  label={t("refund.goodwill")}
                  help={t("refund.goodwillHelp")}
                  error={purposeError ? t("refund.goodwillRequired") : undefined}
                  control={(
                    <Checkbox
                      id="refundGoodwill"
                      checked={goodwill}
                      disabled={locked}
                      aria-invalid={purposeError || undefined}
                      aria-describedby={purposeError ? "refundGoodwill-error" : "refundGoodwill-help"}
                      onCheckedChange={(checked) => { setGoodwill(checked === true); setPurposeError(false); }}
                    />
                  )}
                />
              ) : null}
            </div>
          ) : null}
          {chargeChoices.length > 0 ? (
            <div role="group" aria-labelledby="refundCharges-label" className="flex min-w-0 flex-col gap-1">
              <Label id="refundCharges-label">{t("refund.charges")}</Label>
              {chargeChoices.map((charge) => (
                <ChoiceField
                  key={chargeId(charge)}
                  id={`refund-charge-${chargeId(charge)}`}
                  label={`${charge.title} (${money(charge.leftMinor / 10 ** decimalPlaces)})`}
                  control={(
                    <Checkbox
                      id={`refund-charge-${chargeId(charge)}`}
                      checked={chargeKeys.has(chargeId(charge))}
                      disabled={locked}
                      onCheckedChange={(checked) => {
                        const next = new Set(chargeKeys);
                        if (checked === true) next.add(chargeId(charge));
                        else next.delete(chargeId(charge));
                        setChargeKeys(next);
                        const nextMinor = chargeChoices.filter((each) => next.has(chargeId(each))).reduce((sum, each) => sum + each.leftMinor, 0);
                        if (amount === null || amount === suggestedRefundAmount(order, lineQuantities, chargesMinor)) {
                          setAmount(suggestedRefundAmount(order, lineQuantities, nextMinor));
                          setAmountError(null);
                        }
                      }}
                    />
                  )}
                />
              ))}
              <p className="text-body text-muted-foreground">{t("refund.chargesHelp")}</p>
            </div>
          ) : null}
          {order.items.some((item) => item.fulfillmentType === "gift_card") ? (
            <p className="text-body text-muted-foreground">{g("refundTo.boughtCards")}</p>
          ) : null}
          <RefundSettlementField order={order} value={settlement} onChange={setSettlement} disabled={locked} byHand={byHandOnly} />
          {canReturnByHand ? (
            <ChoiceField
              id="returnLatePaymentByHand"
              label={t("refund.returnByHand")}
              help={t("refund.returnByHandHelp")}
              control={(
                <Checkbox
                  id="returnLatePaymentByHand"
                  checked={byHand}
                  onCheckedChange={(checked) => { setByHand(checked === true); setConfirmedManualMinor(null); }}
                />
              )}
            />
          ) : null}
          {manual ? (
            <ChoiceField
              id="manualSettlementConfirmed"
              label={t("refund.manualConfirm", { amount: manualAmount })}
              help={typedMinor(manualCash, order.currencyCode) === manualMinor ? undefined : t("refund.manualCash", { cash: money(manualCash), amount: manualAmount })}
              error={manualError && !manualConfirmed ? t("refund.manualConfirmFirst") : undefined}
              control={(
                <Checkbox
                  id="manualSettlementConfirmed"
                  checked={manualConfirmed}
                  aria-invalid={(manualError && !manualConfirmed) || undefined}
                  aria-describedby={manualError && !manualConfirmed ? "manualSettlementConfirmed-error" : undefined}
                  onCheckedChange={(checked) => setConfirmedManualMinor(checked === true ? manualMinor : null)}
                />
              )}
            />
          ) : null}
        </form>
        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)} disabled={mutation.isPending}>
            {r("cancel")}
          </Button>
          <Button type="submit" form="order-refund" loading={mutation.isPending} disabled={locked}>
            {confirmLabel}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
