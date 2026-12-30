import { Suspense, useEffect, useMemo, useRef, useState } from "react";
import { keepPreviousData, useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { Loader2 } from "lucide-react";
import { cashCollectionPoint } from "@scalius/shared/order-payment-methods";
import { formatList } from "@scalius/shared/locale-words";
import { MAX_ORDER_LINES } from "@scalius/shared/order-limits";
import { MoneyInput } from "~/components/admin/shared/MoneyInput";
import { SaveBarProvider, SaveErrorBanner, SaveNotCompleted, useSaveBar, type SaveProblem } from "~/components/admin/shared/SaveBar";
import { NoPermissionState } from "~/components/admin/states/NotFound";
import { ErrorState } from "~/components/admin/states/ErrorState";
import { Page } from "~/components/admin/resource/Page";
import { PageHeader } from "~/components/admin/resource/PageHeader";
import { deliveryRatesForAddress, useDeliveryZones } from "~/components/admin/order-form/delivery-rates";
import { ProductPicker } from "~/components/admin/order-form/ProductPicker";
import { Alert, AlertDescription } from "~/components/ui/alert";
import { Button } from "~/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "~/components/ui/card";
import { Field, FieldGroup, FieldRow } from "~/components/ui/field";
import { Input } from "~/components/ui/input";
import { SearchableSelect } from "~/components/ui/searchable-select";
import { Textarea } from "~/components/ui/textarea";
import { useDebounce } from "~/hooks/use-debounce";
import { useOrderActionPermissions } from "~/hooks/use-order-action-permissions";
import { useOrderCurrency } from "~/hooks/use-order-currency";
import { getLocale, useMessages } from "~/i18n";
import { taxLabelText } from "~/i18n/order-document";
import { orderDetailMessages } from "~/i18n/order-detail";
import { orderEditMessages } from "~/i18n/order-edit";
import { orderFormMessages } from "~/i18n/order-form";
import { readAdminApiError } from "~/lib/admin-api-error";
import { useEditOrderItems, type EditOrderItemsInput } from "~/lib/api-mutations/order-forms";
import { invalidateOrder } from "~/lib/api-mutations/orders";
import { orderQueryOptions, type OrderDetailDto } from "~/lib/api-query-options/orders";
import { sameFormValue } from "~/lib/form-values";
import { InputRefusalsContext } from "~/lib/input-refusal-reporter";
import { newRequestKey } from "~/lib/intent-request-key";
import { lazyQuiet } from "~/lib/lazy";
import { clearOrderNotice, showOrderNotice } from "~/lib/order-notice";
import { formatOrderNumber } from "~/lib/order-number";
import { formatPhone } from "~/lib/phone-display";
import { INTENT_PREFETCH_MOUNT_GRACE_MS } from "~/lib/route-query-warming";
import { useToastsAboveBar } from "~/lib/toast-lift";
import { typedMinor } from "~/lib/typed-money";
import { editBody, editRows, EMPTY_DRAFT, itemName, leavesNothing, linesLeft, majorOf, unitsOf, withUnits, type EditDraft, type EditQuote } from "./edit-draft";
import { editOutcome, editWarnings, moneyRows } from "./edit-outcome";
import { editQuoteOptions } from "./edit-quote";
import { readEditRefusal, type EditRefusal } from "./edit-refusal";
import { EditLines, rowQuantityId } from "./EditLines";
import { EditReviewDialog } from "./EditReviewDialog";
import { EditWarnings, MoneyRows, OutcomeWords } from "./EditResult";
import { ItemsLocked } from "./ItemsLocked";

const OrderPresence = lazyQuiet(() => import("~/components/admin/realtime/OrderPresence"));

/** From this many rows on an order has a search of its own items. */
const FIND_FROM = 12;
const OWN_CHARGE = "own";
const DISCOUNT_ID = "order-edit-discount", CHARGE_ID = "order-edit-charge", NOTE_ID = "order-edit-note";

/**
 * Editing the items of a placed order: what changes on the left, what it means
 * beside it, worked out by the server after every change. Contact and address
 * are the order page's own small edit, so neither is half saved with the other.
 */
export function OrderItemsEditor({ orderId }: { orderId: string }) {
  const t = useMessages(orderEditMessages);
  const { canEditOrders } = useOrderActionPermissions();
  if (!canEditOrders) return <NoPermissionState />;
  return (
    <SaveBarProvider savedMessage={t("saved")}>
      <OpenOrder key={orderId} orderId={orderId} />
    </SaveBarProvider>
  );
}

/** The order and what may change of it; an order whose items are locked says why instead. */
function OpenOrder({ orderId }: { orderId: string }) {
  const t = useMessages(orderEditMessages);
  const queryClient = useQueryClient();
  const orderQuery = useQuery({ ...orderQueryOptions(orderId), staleTime: INTENT_PREFETCH_MOUNT_GRACE_MS });
  const order = orderQuery.data;
  const open = order?.editReadiness.items.allowed === true;
  const baseQuery = useQuery({ ...editQuoteOptions(orderId, order?.version ?? 0, {}), enabled: open, placeholderData: keepPreviousData });
  const [editing, setEditing] = useState(false);
  const refused = readAdminApiError(baseQuery.error);
  // The order moved between its own read and this one: read it again, once for each revision.
  const reread = useRef<number | null>(null);
  useEffect(() => {
    if (refused?.code !== "order_revision_conflict" || !order || reread.current === order.version) return;
    reread.current = order.version;
    void queryClient.invalidateQueries({ queryKey: orderQueryOptions(orderId).queryKey });
  }, [refused?.code, order, orderId, queryClient]);
  if (!order) return null;
  const number = formatOrderNumber(order.orderNumber, order.id);
  const lockedNow = refused?.code === "order_items_locked" ? String((refused.details as { reason?: unknown } | undefined)?.reason ?? "") || null : null;
  // What was changed already stays on screen when a lock arrives: the result says why it can't be saved.
  const locked = (!open || lockedNow !== null) && !editing;
  return (
    <Page width="form" data-presence-root={`order:${order.id}`}>
      <PageHeader
        title={t("title", { number })}
        backTo={`/admin/orders/${order.id}`}
        presence={<Suspense fallback={<div className="h-7 w-24" />}><OrderPresence orderId={order.id} version={order.version} /></Suspense>}
      />
      {locked ? (
        <ItemsLocked order={order} reason={open ? lockedNow : order.editReadiness.items.reason} retrying={orderQuery.isFetching || baseQuery.isFetching} onRetry={() => void invalidateOrder(queryClient, order.id)} />
      ) : baseQuery.data ? (
        <Editor order={order} base={baseQuery.data} number={number} onEditing={setEditing} />
      ) : baseQuery.isError && refused?.code !== "order_revision_conflict" ? (
        <ErrorState layout="card" error={baseQuery.error} onRetry={() => void baseQuery.refetch()} />
      ) : null}
    </Page>
  );
}

const NO_REFUSAL: EditRefusal = { page: null, rows: {}, added: {} };

function Editor({ order, base, number, onEditing }: { order: OrderDetailDto; base: EditQuote; number: string; onEditing: (editing: boolean) => void }) {
  const t = useMessages(orderEditMessages);
  const f = useMessages(orderFormMessages);
  const d = useMessages(orderDetailMessages);
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const { canRefundOrders } = useOrderActionPermissions();
  const { fmtIn, storeCurrencyCode } = useOrderCurrency();
  const { currencyCode } = order;
  const major = (minor: number) => majorOf(minor, currencyCode);
  const money = (minor: number) => fmtIn(major(minor), currencyCode);
  const words = { t, money };

  const [draft, setDraft] = useState<EditDraft>(EMPTY_DRAFT);
  const [said, setSaid] = useState("");
  const rows = useMemo(() => editRows(base, order.items), [base, order.items]);
  // A long order is searched, not scrolled.
  const [find, setFind] = useState("");
  const wanted = rows.length > FIND_FROM ? find.trim().toLowerCase().split(/\s+/) : [];
  const shownRows = rows.filter((row) => wanted.every((word) => [row, ...row.members].some((item) => itemName(item).toLowerCase().includes(word))));
  const saved = { note: order.notes, currencyCode };
  const body = editBody(draft, rows, base, saved);
  const dirty = body === null || Object.keys(body).length > 0;
  const nothingLeft = leavesNothing(draft, rows);
  useEffect(() => onEditing(dirty), [dirty, onEditing]);

  // One question at a time, of what the page shows once typing pauses.
  const asked = useDebounce(body, 300);
  const settled = sameFormValue(body, asked);
  const save = useEditOrderItems();
  const [completed, setCompleted] = useState(false);
  const askable = asked !== null && !nothingLeft && !save.isPending && !completed;
  const quoteQuery = useQuery({ ...editQuoteOptions(order.id, order.version, asked ?? {}), enabled: askable, placeholderData: keepPreviousData });
  const failure = settled && !quoteQuery.isFetching ? quoteQuery.error : null;
  const refusal = nothingLeft ? { ...NO_REFUSAL, page: t("refused.empty") } : linesLeft(draft, rows) > MAX_ORDER_LINES ? { ...NO_REFUSAL, page: t("refused.tooMany") } : body === null ? { ...NO_REFUSAL, page: t("fixFirst") } : failure ? readEditRefusal(failure, rows, draft.added, words) : NO_REFUSAL;
  const quote = quoteQuery.data ?? base;
  const current = body !== null && settled && !nothingLeft && !refusal.page && !failure && !quoteQuery.isPlaceholderData && quoteQuery.data !== undefined;
  const working = body !== null && !refusal.page && !current && !failure;

  /** The edit can't be saved as it stands. */
  const stopped = refusal.page !== null && !refusal.moved;

  // Someone changed the order: read it again, once for each revision; what was typed stays.
  const [openedAt] = useState(order.version);
  const moved = refusal.moved === true;
  const reread = useRef<number | null>(null);
  useEffect(() => {
    if (!moved || reread.current === order.version) return;
    reread.current = order.version;
    void invalidateOrder(queryClient, order.id);
  }, [moved, order.version, order.id, queryClient]);
  const { refetch: askAgain } = quoteQuery;

  const point = cashCollectionPoint(order);
  const outcome = editOutcome(quote, point, words);
  const nameOf = (orderItemId: string) => {
    const line = quote.lines.find((candidate) => candidate.orderItemId === orderItemId);
    return line ? itemName(line) : "";
  };
  const list = (names: string[]) => formatList(names, getLocale());
  const warnings = quote.changed ? editWarnings(quote, nameOf, list, words) : [];
  const figures = moneyRows(quote, quote.taxLabel ? quote.pricesIncludeTax ? d("summary.taxIncluded", { label: taxLabelText(quote.taxLabel, d) }) : taxLabelText(quote.taxLabel, d) : "", typedMinor(order.refundedAmount, currencyCode), words);

  // --- the delivery charge and the discount ---
  const ships = quote.delivery.locked !== "nothing_ships" && (order.shippingMethodKind !== "pickup" || base.delivery.beforeMinor > 0);
  const zones = useDeliveryZones();
  const rates = order.shippingMethodKind === "pickup" || currencyCode !== storeCurrencyCode ? [] : deliveryRatesForAddress(zones, {
    countryCode: order.shippingCountryCode, city: order.city ?? "", zone: order.zone ?? "", area: order.area ?? null, adminArea: order.shippingAdminArea, postalCode: order.shippingPostalCode,
  }).filter((rate) => rate.kind === "delivery");
  const methodId = draft.methodId === undefined ? base.delivery.methodId : draft.methodId;
  const savedMethod = base.delivery.methodId !== null && !rates.some((rate) => rate.id === base.delivery.methodId) ? { id: base.delivery.methodId, name: base.delivery.methodName ?? "" } : null;
  const charge = draft.charge === undefined ? major(base.delivery.beforeMinor) : draft.charge;
  const discount = draft.discount === undefined ? major(quote.staffDiscount.afterMinor) : draft.discount;
  // Why an amount field takes no such number ("Taka amounts are whole numbers."), in the field's own words.
  const [fractions, setFractions] = useState<Record<string, string | null>>({});
  const sink = useMemo(() => ({ report: (name: string, reason: string | null) => setFractions((now) => now[name] === reason ? now : { ...now, [name]: reason }) }), []);
  const invalid = (name: string, typed: number | null | undefined) => typed !== undefined && typed !== null && !(typed >= 0) ? fractions[name] ?? t("amountInvalid") : undefined;
  const discountError = invalid(DISCOUNT_ID, draft.discount) ?? refusal.discount;
  const chargeError = invalid(CHARGE_ID, draft.charge) ?? refusal.delivery;
  const note = draft.note ?? order.notes ?? "";
  const noteError = note.length > 500 ? t("noteTooLong") : undefined;

  const problems: SaveProblem[] = [
    ...rows.flatMap((row) => {
      const units = unitsOf(row, draft);
      return units !== row.units && units < row.least ? [{ target: rowQuantityId(row.key), message: `${itemName(row)}: ${t("keepsAtLeast", { count: row.least })}` }] : [];
    }),
    ...(discountError ? [{ target: DISCOUNT_ID, message: `${t("discount")}: ${discountError}` }] : []),
    ...(chargeError ? [{ target: CHARGE_ID, message: `${t("delivery")}: ${chargeError}` }] : []),
    ...(noteError ? [{ target: NOTE_ID, message: noteError }] : []),
    ...rows.flatMap((row) => refusal.rows[row.key] ? [{ target: rowQuantityId(row.key), message: `${itemName(row)}: ${refusal.rows[row.key]}` }] : []),
    ...draft.added.flatMap((item, index) => refusal.added[index] ? [{ target: rowQuantityId(item.key), message: `${item.name ?? ""}: ${refusal.added[index]}` }] : []),
  ];

  // --- the review ---
  const [reviewing, setReviewing] = useState(false);
  const [tell, setTell] = useState(true);
  /** The answer staff last saw with Save beside it; another one is asked about again. */
  const [seen, setSeen] = useState<string | null>(null);
  const waiting = useRef<{ resolve: () => void; reject: (error: unknown) => void } | null>(null);
  const shown = current ? quote.quoteFingerprint : null;
  useEffect(() => {
    if (reviewing && seen === null && shown !== null) setSeen(shown);
  }, [reviewing, seen, shown]);
  const contact = order.customerEmail || (order.customerPhone ? formatPhone(order.customerPhone) : null);
  const notice = save.notice({ orderId: order.id });
  const [refusedAsMoved, setRefusedAsMoved] = useState(false);
  // What stops the answer itself, else why the last save did not go through.
  const told = stopped ? refusal : save.error ? readEditRefusal(save.error, rows, draft.added, words) : null;
  const dialogRefusal = told ? [told.page, ...(told.list ?? [])].filter(Boolean).join(" ") || null : null;

  const close = (done: boolean) => {
    setReviewing(false);
    const pending = waiting.current;
    waiting.current = null;
    if (done) pending?.resolve();
    else pending?.reject(new SaveNotCompleted(undefined, []));
  };
  /** The save last sent, as it was sent: with its answer lost, only the same one may be sent again. */
  const [sent, setSent] = useState<{ input: EditOrderItemsInput; said: Parameters<typeof showOrderNotice> } | null>(null);
  const unsure = sent !== null && notice !== null && notice !== "landed";
  const openOrder = () => void navigate({ to: "/admin/orders/$orderId", params: { orderId: order.id } });
  const confirm = async () => {
    if (!unsure && (!current || body === null)) return;
    const courier = quote.warnings.some((warning) => warning.code === "courier_told") ? warnings[0] : null;
    const attempt = unsure ? sent : {
      input: {
        orderId: order.id, expectedRevision: order.version, ...body, quoteFingerprint: quote.quoteFingerprint, expectedTotalMinor: quote.money.total.afterMinor,
        ...(tell && contact ? { notifyCustomer: true } : {}),
      },
      said: [order.id, [t("savedLead"), `${outcome.title}${getLocale() === "bn" ? "।" : "."}`, outcome.after, courier].filter(Boolean).join(" "), {
        tone: "success",
        ...(outcome.next === "refund" && canRefundOrders ? { next: { action: "refund", label: t("refundNow", { amount: money(quote.money.giveBack.afterMinor) }) } } : {}),
        ...(outcome.next === "paymentLink" ? { next: { action: "paymentLink", label: t("sendLink") } } : {}),
      }] satisfies Parameters<typeof showOrderNotice>,
    };
    setSeen(quote.quoteFingerprint);
    setRefusedAsMoved(false);
    setSent(attempt);
    try {
      await save.mutateAsync(attempt.input);
    } catch (error) {
      // An edit looks its key up before anything else, so one refused for what moved did nothing: the next is a new
      // request. Not after a lost answer: that save may be what moved the order, and it stays the only one to send.
      const { moved: outdated } = readEditRefusal(error, rows, draft.added, words);
      if (!unsure && (outdated || readAdminApiError(error)?.code === "order_items_locked")) {
        setRefusedAsMoved(outdated === true);
        save.forget({ orderId: order.id });
      }
      // A price or the stock may have moved without the order.
      void askAgain();
      return;
    }
    setCompleted(true);
    close(true);
    showOrderNotice(...attempt.said);
    openOrder();
  };

  useSaveBar({
    dirty: dirty && !completed,
    saving: save.isPending,
    problems,
    save: () => {
      if (stopped) return Promise.reject(new SaveNotCompleted([refusal.page, ...(refusal.list ?? [])].join(" ")).as(refusal.retry ? "connection" : "validation"));
      save.reset();
      setRefusedAsMoved(false);
      setSeen(current ? quote.quoteFingerprint : null);
      setReviewing(true);
      return new Promise<void>((resolve, reject) => {
        waiting.current = { resolve, reject };
      });
    },
    discard: () => {
      setDraft(EMPTY_DRAFT);
      setSaid("");
    },
  });

  const strip = useRef<HTMLDivElement>(null);
  useToastsAboveBar(strip);

  const changes = [
    ...rows.flatMap((row) => {
      const units = unitsOf(row, draft);
      if (units === row.units) return [];
      return [units === 0 ? t("changeOut", { name: itemName(row) }) : t("changeUnits", { name: itemName(row), before: row.units, after: units })];
    }),
    ...draft.added.map((item) => t("changeNew", { name: itemName({ title: item.name ?? "", variantLabel: item.variantLabel || null }), count: item.quantity })),
    ...(body?.delivery && quote.money.delivery.beforeMinor !== quote.money.delivery.afterMinor ? [t("changeDelivery", { before: money(quote.money.delivery.beforeMinor), after: money(quote.money.delivery.afterMinor) })] : []),
    ...(body?.staffDiscountMinor !== undefined ? [t("changeDiscount", { before: money(quote.staffDiscount.beforeMinor), after: money(quote.staffDiscount.afterMinor) })] : []),
    ...(body?.note !== undefined ? [t("changeNote")] : []),
  ];

  const result = stopped ? (
    <Alert variant="destructive" role="alert">
      <AlertDescription>
        <p>{refusal.page}</p>
        {refusal.list?.length ? <ul className="list-disc space-y-1 ps-4">{refusal.list.map((line) => <li key={line}>{line}</li>)}</ul> : null}
        {refusal.retry ? <Button type="button" variant="outline" size="sm" onClick={() => void quoteQuery.refetch()}>{t("tryAgain")}</Button> : null}
      </AlertDescription>
    </Alert>
  ) : <OutcomeWords outcome={outcome} />;

  return (
    <div className="space-y-4 pb-24 lg:pb-0">
      <SaveErrorBanner />
      {order.version !== openedAt && dirty && !completed && !save.isPending ? <Alert variant="info" role="status"><AlertDescription>{t("movedOnPage")}</AlertDescription></Alert> : null}
      <div className="grid gap-4 lg:grid-cols-3 lg:items-start">
        <div className="min-w-0 space-y-4 lg:col-span-2">
          <Card>
            <CardHeader><CardTitle>{t("items")}</CardTitle></CardHeader>
            <CardContent className="space-y-4">
              {currencyCode === storeCurrencyCode ? (
                <div className="space-y-2">
                  <ProductPicker
                    staged={draft.added}
                    placeholder={t("addSearch")}
                    refuse={(variant) => order.requiresShipping === false && order.shippingMethodKind !== "pickup" && (variant.fulfillmentKind ?? "physical") === "physical" ? f("noDeliveryForGoods") : null}
                    onAdd={(line, _variant, product) => {
                      const plain = !line.properties?.length;
                      const known = plain ? rows.find((row) => !row.isKit && row.members[0]!.variantId === line.variantId && !row.item?.properties?.length) : undefined;
                      const staged = plain ? draft.added.find((item) => item.variantId === line.variantId && !item.properties?.length) : undefined;
                      const name = itemName({ title: line.name ?? "", variantLabel: line.variantLabel || null });
                      if (known) {
                        // One more of what the order has is one more on its line, at the price agreed.
                        const units = unitsOf(known, draft) + line.quantity;
                        setDraft(withUnits(draft, known, units));
                        setSaid(t("alreadyThere", { name, count: units }));
                        document.getElementById(rowQuantityId(known.key))?.scrollIntoView({ block: "nearest" });
                      } else if (staged) {
                        setDraft({ ...draft, added: draft.added.map((item) => item === staged ? { ...item, quantity: item.quantity + line.quantity } : item) });
                        setSaid(t("alreadyThere", { name, count: staged.quantity + line.quantity }));
                      } else {
                        setDraft({ ...draft, added: [{ ...line, key: newRequestKey(), image: product.primaryImage ?? null }, ...draft.added] });
                        setSaid("");
                      }
                    }}
                  />
                  <p role="status" className="text-body text-muted-foreground empty:hidden">{said}</p>
                </div>
              ) : <p className="text-body text-muted-foreground">{t("addForeign", { currency: currencyCode })}</p>}
              {rows.length > FIND_FROM ? (
                <Input type="search" aria-label={t("findItem")} placeholder={t("findItem")} value={find} onChange={(event) => setFind(event.target.value)} />
              ) : null}
              {find.trim() && shownRows.length === 0 ? <p className="text-body text-muted-foreground">{t("findNone")}</p> : null}
              <EditLines
                rows={shownRows}
                draft={draft}
                quote={quote}
                current={current}
                money={money}
                unitPrice={(price) => fmtIn(price, currencyCode)}
                refusedRows={refusal.rows}
                refusedAdded={refusal.added}
                onUnits={(row, units) => {
                  setDraft((now) => withUnits(now, row, units));
                  setSaid("");
                }}
                onAdded={(key, quantity) => setDraft((now) => ({ ...now, added: now.added.map((item) => item.key === key ? { ...item, quantity } : item) }))}
                onRemoveAdded={(key) => setDraft((now) => ({ ...now, added: now.added.filter((item) => item.key !== key) }))}
              />
            </CardContent>
          </Card>

          <Card>
            <CardHeader><CardTitle>{t("chargesTitle")}</CardTitle></CardHeader>
            <CardContent>
              <InputRefusalsContext.Provider value={sink}>
              <FieldGroup>
                {ships && base.delivery.locked === "discount" ? <p className="text-body text-muted-foreground">{t("deliveryByDiscount")}</p> : null}
                <FieldRow columns={ships && base.delivery.locked === null && rates.length > 0 ? 3 : 2}>
                  {ships && base.delivery.locked === null && rates.length > 0 ? (
                    <Field label={t("deliveryMethod")}>
                      <SearchableSelect
                        triggerClassName="w-full"
                        value={methodId ?? OWN_CHARGE}
                        onValueChange={(value) => {
                          const rate = rates.find((candidate) => candidate.id === value);
                          if (rate) setDraft((now) => ({ ...now, methodId: rate.id, charge: rate.fee }));
                          else if (value === savedMethod?.id) setDraft((now) => ({ ...now, methodId: undefined, charge: undefined }));
                          else {
                            setDraft((now) => ({ ...now, methodId: null }));
                            document.getElementById(CHARGE_ID)?.focus();
                          }
                        }}
                        options={[
                          ...rates.map((rate) => ({ value: rate.id, label: `${rate.name} · ${fmtIn(rate.fee, currencyCode)}` })),
                          ...(savedMethod ? [{ value: savedMethod.id, label: savedMethod.name }] : []),
                          { value: OWN_CHARGE, label: t("ownCharge") },
                        ]}
                      />
                    </Field>
                  ) : null}
                  {ships && base.delivery.locked === null ? (
                    <Field id={CHARGE_ID} label={t("delivery")} error={chargeError}>
                      <MoneyInput name={CHARGE_ID} currencyCode={currencyCode} placeholder="0" value={charge} onValueChange={(value) => setDraft((now) => ({ ...now, charge: value }))} />
                    </Field>
                  ) : null}
                  <Field
                    id={DISCOUNT_ID}
                    label={t("discount")}
                    help={base.staffDiscount.minMinor > 0 ? t("discountOnlyUp", { min: money(quote.staffDiscount.minMinor) }) : t("discountHelp")}
                    error={discountError}
                  >
                    <MoneyInput name={DISCOUNT_ID} currencyCode={currencyCode} placeholder="0" value={discount === 0 ? null : discount} onValueChange={(value) => setDraft((now) => ({ ...now, discount: value }))} />
                  </Field>
                </FieldRow>
                <Field id={NOTE_ID} label={t("note")} optional error={noteError}>
                  <Textarea rows={2} value={note} onChange={(event) => setDraft((now) => ({ ...now, note: event.target.value }))} />
                </Field>
              </FieldGroup>
              </InputRefusalsContext.Provider>
            </CardContent>
          </Card>
        </div>

        {/* eslint-disable-next-line no-restricted-syntax -- a side column holding one card, not a bar */}
        <aside className="min-w-0 lg:sticky lg:top-4">
          <Card>
            <CardHeader className="flex-row items-center justify-between gap-2 space-y-0">
              <CardTitle>{t("result")}</CardTitle>
              {working ? <span role="status"><Loader2 className="size-4 animate-spin text-muted-foreground" aria-hidden /><span className="sr-only">{t("working")}</span></span> : null}
            </CardHeader>
            <CardContent className="space-y-4">
              <div aria-live="polite">{result}</div>
              {/* An edit that can't be saved comes to nothing: the last figures would be another edit's. */}
              {stopped ? null : <><MoneyRows rows={figures} money={money} /><EditWarnings warnings={warnings} /></>}
            </CardContent>
          </Card>
        </aside>
      </div>

      {/* On a phone the result is below everything: its words stay in reach. */}
      {dirty && !completed ? (
        <div ref={strip} aria-hidden className="fixed inset-x-0 bottom-0 z-40 border-t bg-background p-3 text-body lg:hidden">
          <p className={stopped ? "font-medium text-destructive" : "font-medium"}>{stopped ? refusal.page : outcome.title}</p>
          {outcome.detail && !stopped ? <p className="text-muted-foreground">{outcome.detail}</p> : null}
        </div>
      ) : null}

      <EditReviewDialog
        open={reviewing}
        onClose={() => {
          close(false);
          clearOrderNotice(order.id);
        }}
        onSave={() => void confirm()}
        orderNumber={number}
        outcome={outcome}
        changes={changes}
        rows={figures}
        warnings={warnings}
        money={money}
        working={working && !save.isPending}
        saving={save.isPending}
        moved={refusedAsMoved || (seen !== null && shown !== null && seen !== shown)}
        refusal={dialogRefusal}
        contact={contact}
        tell={tell}
        onTell={setTell}
        earlier={notice}
        unsure={unsure}
        onCheckOrder={() => {
          setCompleted(true);
          close(false);
          openOrder();
        }}
      />
    </div>
  );
}
