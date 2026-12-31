import { Suspense, useEffect, useRef, useState } from "react";
import { orderRunRefusalText } from "~/i18n/order-run-refusals";
import { addressCountry } from "@scalius/shared/place-fields";
import { Link } from "@tanstack/react-router";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Button } from "~/components/ui/button";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "~/components/ui/alert-dialog";
import { Card, CardContent, CardHeader, CardTitle } from "~/components/ui/card";
import { SearchableSelect } from "~/components/ui/searchable-select";
import ShipmentStatusIndicator from "~/components/admin/ShipmentStatusIndicator";

// The courier's raw details load when "Show details" is first opened.
const ShipmentMetadataDisplay = lazy(() => import("~/components/ui/ShipmentMetadataDisplay").then((module) => ({ default: module.ShipmentMetadataDisplay })));
import {
  getProviderReadinessLabel,
  getProviderReadinessMessage,
  resolveProviderReadiness,
} from "~/components/admin/delivery-providers/provider-readiness";
import { couriersForCountry } from "~/lib/courier-countries";
import { countryName } from "~/lib/country-name";
import { useOrderActionPermissions } from "~/hooks/use-order-action-permissions";
import { useOpenedOnce } from "~/hooks/use-opened-once";
import { formatNumber, useMessages } from "~/i18n";
import { orderDetailLabel, orderDetailMessages, shipmentRecoveryCopy } from "~/i18n/order-detail";
import { resourceMessages } from "~/i18n/resource";
import {
  orderErrorMessage,
  useCreateOrderShipment,
  useLookupUnknownShipment,
  useReconcileShipment,
  useUpdateOrderCod,
} from "~/lib/api-mutations/orders";
import { orderCodQueryOptions } from "~/lib/api-query-options/orders";
import { ORDER_DETAIL_PREFETCH_STALE_MS } from "~/lib/order-detail-prefetch";
import { resolveSavedOrderMoneySummary } from "@scalius/shared/order-money-presentation";
import { formatSavedMajorAmount } from "~/lib/order-money-format";
import { queryKeys } from "~/lib/query-keys";
import { cn } from "@scalius/shared/utils";
import { getOrderItemName } from "./order-returns/shared";
import { CancelBooking, cancellableCourier, openParcels } from "./CancelBooking";
import { asksForStaff, canSendAgain, parcelsToTakeBack, silentDays } from "./parcel-asks";
import { ParcelMenuButton } from "./ParcelMenuButton";
import { useMarkDelivered } from "./MarkDelivered";
import { OperationalReadNotice } from "./OperationalReadNotice";
import { formatCurrencyAmount, formatOrderDate } from "./formatters";
import type { Order, OrderFulfillment, OrderItem, OrderShipment } from "./types";
import { isPartSent, type OrderActionRequest } from "./primary-action";
import { listedActions } from "./order-actions";
import { Field } from "~/components/ui/field";
import { saidByCourier } from "~/lib/courier-words";
import { lazy } from "~/lib/lazy";
import { courierStatusKey, isSettledShipment } from "@scalius/shared/shipment-state";

// The courier check: its form loads when the merchant first opens it.
const CourierCheckDialog = lazy(() => import("./CourierCheckDialog").then((module) => ({ default: module.CourierCheckDialog })));
// What a parcel asks, with its words: only for one that does.
const ParcelBack = lazy(() => import("./parcel-parts").then((module) => ({ default: module.ParcelBack })));
const ParcelWaits = lazy(() => import("./parcel-parts").then((module) => ({ default: module.ParcelWaits })));
const CourierReportDecision = lazy(() => import("./parcel-parts").then((module) => ({ default: module.CourierReportDecision })));

/** The room of a question and its buttons while they load, so what stands below stays where it is. */
const AskRoom = () => <div aria-hidden="true" className="h-40 sm:h-20" />;

/** The courier's name for a shipment's provider type, from the store's couriers. */
export function courierName(order: Order, providerType: string | null | undefined): string {
  return order.deliveryProviders?.find((provider) => provider.type === providerType)?.courierName ?? "courier";
}

/** The courier's page saved with the shipment (the API fills it for parcels booked before their courier moved into an app). */
function trackingUrlFor(shipment: OrderShipment): string | null {
  return shipment.trackingId && shipment.trackingUrl ? shipment.trackingUrl : null;
}

/**
 * What one parcel holds, e.g. "2 × Kurta": the lines of the ledger
 * fulfilment recorded with it. A parcel no fulfilment names lists nothing.
 */
function shipmentLines(
  shipmentId: string,
  fulfillments: readonly OrderFulfillment[],
  items: readonly OrderItem[],
): Array<{ id: string; name: string; quantity: number }> {
  // A parcel cancelled and carried after all was handed over twice: what it carries is the one that stands.
  const handOvers = fulfillments.filter((candidate) => candidate.tracking?.shipmentId === shipmentId);
  const fulfilment = handOvers.find((candidate) => candidate.status === "active") ?? handOvers.at(-1);
  if (!fulfilment) return [];
  const byId = new Map(items.map((item) => [item.id, item]));
  return fulfilment.lines.map((line) => ({
    id: line.orderItemId,
    name: getOrderItemName(byId.get(line.orderItemId)),
    quantity: line.quantity,
  }));
}

/** States whose `rawStatus` is the store's own reason, not the courier's words. */
const STORE_WORDED_STATES = new Set(["creating", "reconcile_required"]);
const plain = (words: string) => words.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();

/** What the courier said beside the state it reported ("Customer did not answer the phone"), or null when it said no more. */
export function courierWords(shipment: Pick<OrderShipment, "providerType" | "status" | "rawStatus" | "metadata">, couriers?: Order["deliveryProviders"]): string | null {
  if (shipment.providerType === "manual" || STORE_WORDED_STATES.has(shipment.status)) return null;
  if (shipment.status === "failed" || shipment.status === "unknown") {
    const { metadata } = shipment;
    let details: unknown = metadata;
    try {
      if (typeof metadata === "string") details = JSON.parse(metadata);
    } catch { /* Unreadable details say nothing. */ }
    const refusal = (details as { error?: unknown } | null | undefined)?.error;
    if (typeof refusal === "string" && refusal) return refusal;
  }
  const raw = shipment.rawStatus?.trim();
  return raw && plain(raw) !== plain(shipment.status) ? saidByCourier(raw, shipment.providerType, couriers) : null;
}

function toIsoTimestamp(value: OrderShipment["lastChecked"]): string | undefined {
  if (value instanceof Date) return value.toISOString();
  if (typeof value === "string") return value;
  if (typeof value === "number") return new Date(value).toISOString();
  return undefined;
}

/** What staff can press for the one parcel the order waits for: all of it stands in the notice over the parcels. */
function recoveryPresses(order: Order, canManage: boolean) {
  const recovery = order.shipmentRecovery;
  const blocking = canManage && recovery?.state === "needs_attention" && recovery.activeLock && Boolean(recovery.shipmentId);
  const needsCourierCheck = blocking && recovery.status === "reconcile_required" && !recovery.canRepair && recovery.unknownOutcome === true;
  const courier = order.deliveryProviders?.find((provider) => provider.type === recovery?.providerType);
  return {
    shipmentId: blocking ? recovery.shipmentId : null,
    canRepair: blocking && recovery.canRepair,
    needsCourierCheck,
    // A courier that finds a booking by the order number can confirm a lost answer itself.
    lookUpAt: needsCourierCheck && courier?.canFindShipment ? courier.courierName : null,
    asksReport: blocking && recovery.reason === "courier_report" ? recovery.courierReport ?? null : null,
  };
}

function ShipmentRecoveryNotice({ order, canManage, onCourierCheck }: {
  order: Order;
  canManage: boolean;
  onCourierCheck: () => void;
}) {
  const t = useMessages(orderDetailMessages);
  const recovery = order.shipmentRecovery;
  const repairMutation = useReconcileShipment();
  const lookupMutation = useLookupUnknownShipment();
  const copy = recovery ? shipmentRecoveryCopy(t, recovery.reason) : null;
  if (!recovery || recovery.state === "none" || !copy) return null;

  const { canRepair, needsCourierCheck, lookUpAt, asksReport } = recoveryPresses(order, canManage);
  const shipmentId = recovery.shipmentId ?? "";
  const closed = order.shipments?.find((shipment) => shipment.id === shipmentId)?.closedOrder;

  const lookup = () => lookupMutation.mutate({ orderId: order.id, shipmentId, expectedOrderVersion: order.version });

  return (
    <div role="status" className="space-y-2">
      <p className={cn("font-medium", recovery.severity === "danger" && "text-destructive")}>{copy.label}</p>
      {/* Of an order that was over staff say who has the parcel: this sentence is about the other buttons. */}
      {asksReport && closed ? null : <p className="text-muted-foreground">{copy.help}</p>}
      {needsCourierCheck || canRepair ? (
        <div className="flex flex-wrap gap-2">
          {lookUpAt ? (
            <Button type="button" size="sm" variant="outline" loading={lookupMutation.isPending} onClick={lookup}>
              {t("courier.checkWith", { courier: lookUpAt })}
            </Button>
          ) : null}
          {needsCourierCheck ? (
            <Button type="button" size="sm" variant="outline" onClick={onCourierCheck}>
              {t("courier.checkTitle")}
            </Button>
          ) : null}
          {canRepair ? (
            <Button
              type="button"
              size="sm"
              variant="outline"
              loading={repairMutation.isPending}
              onClick={() => repairMutation.mutate({ orderId: order.id, shipmentId })}
            >
              {t("shipments.repair")}
            </Button>
          ) : null}
        </div>
      ) : null}
      {asksReport ? (
        <Suspense fallback={<AskRoom />}>
          <CourierReportDecision
            order={order}
            items={shipmentLines(shipmentId, order.fulfillments ?? [], order.items).map((line) => `${formatNumber(line.quantity)} × ${line.name}`)}
            words={saidByCourier(asksReport.rawStatus, recovery.providerType, order.deliveryProviders)}
            report={asksReport}
            closed={closed}
            pending={repairMutation.isPending}
            decide={(courierReport) => repairMutation.mutate({
              orderId: order.id,
              shipmentId,
              courierReport,
              report: { status: asksReport.reportedStatus, rawStatus: asksReport.rawStatus },
            })}
          />
        </Suspense>
      ) : null}
    </div>
  );
}

function ShipmentRow({
  order,
  shipment,
  canManage,
  refreshBlockedReason,
  statusLabel,
  failureNote,
  cancel,
  back,
  press,
  asked,
  money,
  onUpdated,
}: {
  order: Order;
  shipment: OrderShipment;
  canManage: boolean;
  refreshBlockedReason?: string;
  /** Overrides the courier status, e.g. "Delivery failed · attempt 1 · No cash". */
  statusLabel?: string;
  /** What the rider wrote about a failed delivery. */
  failureNote?: string | null;
  /** The courier that can still be asked to cancel this parcel, and the cash its rider would collect. */
  cancel: { courier: string; cash: string | null } | null;
  /** Staff can say that this parcel is in the shop, and whether its items can be sent again. */
  back: { again: boolean } | null;
  /** The button over the parcels that ends this one's wait, by its words ("" for a question's own); null without one. */
  press: string | null;
  /** The press elsewhere on the page that asks for this parcel's answer. */
  asked: OrderActionRequest | null;
  money: (amount: number) => string;
  onUpdated: () => void;
}) {
  const t = useMessages(orderDetailMessages);
  const [expanded, setExpanded] = useState(false);
  const { waiting } = shipment;
  const refreshable = Boolean(shipment.providerId);
  const trackingUrl = trackingUrlFor(shipment);
  const words = courierWords(shipment, order.deliveryProviders);
  const lines = shipmentLines(shipment.id, order.fulfillments ?? [], order.items);
  // A parcel simply on its way says one thing: since when there was no news.
  const quietDays = !isSettledShipment(shipment.status) && !asksForStaff(shipment) ? silentDays(shipment) : null;
  // A code its app has no words for: staff hear that the courier said something new, and what.
  const newWord = !words && shipment.status === "unknown" && shipment.rawStatus && shipment.rawStatus !== "error" && shipment.rawStatus !== "unknown"
    ? courierStatusKey(shipment.rawStatus).replaceAll("_", " ") : null;
  const provider = shipment.providerType === "manual"
    ? shipment.courierName || t("fulfill.defaultCourier")
    : shipment.providerName ?? shipment.courierName ?? shipment.providerType;
  // Your own rider says nothing here: staff do.
  const speaker = shipment.providerType === "manual" ? null : provider ?? t("fulfill.defaultCourier");

  return (
    <li className="space-y-1 py-3 first:pt-0 last:pb-0">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <ShipmentStatusIndicator
          shipment={{ id: shipment.id, status: shipment.status, orderId: shipment.orderId, lastChecked: toIsoTimestamp(shipment.lastChecked) }}
          label={statusLabel}
          onStatusUpdated={onUpdated}
          canRefresh={canManage && refreshable && !refreshBlockedReason}
          showLastChecked={refreshable}
          refreshDisabledReason={canManage && refreshable ? refreshBlockedReason : undefined}
        />
        <span className="flex flex-wrap items-center justify-end gap-1 text-muted-foreground">
          {formatOrderDate(shipment.createdAt)}
          {back && !asksForStaff(shipment) ? <ParcelMenuButton order={order} shipmentId={shipment.id} lines={lines} again={back.again} courier={speaker} askedFor={asked?.action === "parcelBack" ? asked.id : undefined} /> : null}
        </span>
      </div>
      {waiting ? (
        <Suspense fallback={<div aria-hidden="true" className="h-10 sm:h-5" />}>
          <ParcelWaits waiting={waiting} press={press} />
        </Suspense>
      ) : null}
      {failureNote ? <p className="whitespace-pre-wrap text-muted-foreground">{failureNote}</p> : null}
      {words ? <p className="break-words text-muted-foreground">{t("shipments.courierSays", { courier: provider ?? t("fulfill.defaultCourier"), words })}</p> : null}
      {newWord ? <p className="break-words text-muted-foreground">{t("shipments.courierNewWord", { courier: provider ?? t("fulfill.defaultCourier"), words: newWord })}</p> : null}
      <p>
        {provider}
        {quietDays === null ? null : <span className="text-muted-foreground"> · {t("shipments.lastNews", { count: quietDays })}</span>}
        {shipment.providerType !== "manual" && shipment.courierName && shipment.courierName !== shipment.providerName ? ` · ${shipment.courierName}` : ""}
      </p>
      <ul className="text-muted-foreground">
        {lines.map((line) => (
          <li key={line.id} className="break-words tabular-nums">{formatNumber(line.quantity)} × {line.name}</li>
        ))}
      </ul>
      {shipment.trackingId ? (
        <p className="text-muted-foreground">
          {t("shipments.trackingId")}: <code>{shipment.trackingId}</code>
          {trackingUrl ? (
            <>
              {" · "}
              <a href={trackingUrl} target="_blank" rel="noopener noreferrer" className="text-link hover:underline">
                {t("shipments.track")}
              </a>
            </>
          ) : null}
        </p>
      ) : null}
      {shipment.shipmentAmount != null ? (
        <p className="text-muted-foreground tabular-nums">
          {t("shipments.cost", { amount: money(shipment.shipmentAmount) })}
        </p>
      ) : null}
      {shipment.courierCharge != null ? (
        <p className="text-muted-foreground tabular-nums">{t("shipments.courierCharge", { amount: money(shipment.courierCharge) })}</p>
      ) : null}
      {shipment.labelUrl ? (
        <a href={shipment.labelUrl} target="_blank" rel="noopener noreferrer" className="text-link hover:underline">{t("shipments.label")}</a>
      ) : null}
      {shipment.note ? <p className="whitespace-pre-wrap text-muted-foreground">{shipment.note}</p> : null}
      {shipment.metadata && shipment.providerType !== "manual" ? (
        <>
          <Button type="button" variant="link" size="sm" onClick={() => setExpanded((value) => !value)} aria-expanded={expanded}>
            {expanded ? t("shipments.hideDetails") : t("shipments.showDetails")}
          </Button>
          {expanded ? <Suspense fallback={null}><ShipmentMetadataDisplay metadata={shipment.metadata} /></Suspense> : null}
        </>
      ) : null}
      {cancel ? <CancelBooking orderId={shipment.orderId} shipmentId={shipment.id} {...cancel} askedFor={asked?.action === "cancelBooking" ? asked.id : undefined} /> : null}
      {back && asksForStaff(shipment) ? (
        <Suspense fallback={<AskRoom />}>
          <ParcelBack order={order} shipment={shipment} again={back.again} courier={speaker} lines={lines} askedFor={asked && asked.action !== "cancelBooking" ? asked.id : undefined} />
        </Suspense>
      ) : null}
    </li>
  );
}

/** The online payment never came and the buyer agrees to pay at the door: the order becomes cash on delivery, as the server lists it. */
function useCashInstead(order: Order) {
  const { canEditOrders } = useOrderActionPermissions();
  const mutation = useUpdateOrderCod();
  const { start } = listedActions(order).cod;
  return {
    offered: canEditOrders && start.available,
    /** A download or a gift card is sent once paid: no cash at the door pays for it. */
    impossible: start.reason === "not_cash_on_delivery",
    isPending: mutation.isPending,
    start: (then?: () => void) => mutation.mutate({ orderId: order.id, action: "start" }, { onSuccess: then }),
    error: mutation.isError ? <p role="alert" className="text-destructive">{orderErrorMessage(mutation.error)}</p> : null,
  };
}

/** The same choice before your own rider takes an order nobody paid. */
export function CashInstead({ order }: { order: Order }) {
  const t = useMessages(orderDetailMessages);
  const cash = useCashInstead(order);
  if (!cash.offered && !cash.impossible) return null;
  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-muted-foreground">
          {t("shipments.notPaid", { amount: formatCurrencyAmount(Number(order.balanceDue ?? 0), order.currencyCode) })}
          {cash.impossible ? ` ${t("shipments.cashImpossible")}` : null}
        </p>
        {cash.offered ? <Button type="button" variant="outline" loading={cash.isPending} onClick={() => cash.start()}>{t("shipments.takeCash")}</Button> : null}
      </div>
      {cash.error}
    </div>
  );
}

/** Book one of the connected couriers for every ship line (the Unfulfilled · Ship card). */
export function BookCourier({ order, focusRequest, guard }: {
  order: Order;
  focusRequest?: number;
  guard: (run: () => void) => void;
}) {
  const t = useMessages(orderDetailMessages);
  const r = useMessages(resourceMessages);
  const queryClient = useQueryClient();
  const triggerRef = useRef<HTMLButtonElement>(null);
  const [providerId, setProviderId] = useState("");
  const [askUnpaid, setAskUnpaid] = useState(false);
  const mutation = useCreateOrderShipment();
  const cash = useCashInstead(order);
  // Money the courier will not collect: the store could not record that cash (the server lists why).
  const due = Number(order.balanceDue ?? 0);
  const noCash = listedActions(order).cod.collect.reason;
  const unpaid = due > 0 && !order.paymentTerms && (noCash === "not_cash_on_delivery" || noCash === "deposit_not_paid");
  // Couriers that don't deliver to the order's country are left out, with the reason.
  const { served: providers, elsewhere } = couriersForCountry(order.deliveryProviders ?? [], order.shippingCountryCode);
  const selected = providers.find((provider) => provider.id === providerId);
  const readiness = selected ? resolveProviderReadiness(selected) : null;
  const noneReady = providers.length > 0 && providers.every((provider) => !resolveProviderReadiness(provider).canCreateShipment);
  const blocker = readiness && !readiness.canCreateShipment
    ? getProviderReadinessMessage(readiness)
    : noneReady ? getProviderReadinessMessage(resolveProviderReadiness(providers[0]!)) : "";
  const read = order.operationalReads?.deliveryProviders ?? { status: "ready" as const, refreshing: false };
  // Courier actions wait for a refund that locks the order, not one its provider is completing.
  const locked = (Boolean(order.activeRefundOperation?.active) && order.activeRefundOperation?.locksOrder !== false) || order.shipmentRecovery?.activeLock === true;
  // A courier that books by its own place ids (Pathao: City → Zone) needs them on the address.
  const required = selected?.requiredLocations ?? [];
  const missingArea = (required.includes("city") && !order.city) || (required.includes("zone") && !order.zone) || (required.includes("area") && !order.area);
  const notice = (
    <OperationalReadNotice
      read={read}
      label={t("shipments.couriersFailed")}
      onRetry={() => void queryClient.refetchQueries({ queryKey: queryKeys.settings.deliveryProviders(), type: "active" })}
    />
  );

  useEffect(() => {
    if (focusRequest) triggerRef.current?.focus();
  }, [focusRequest]);

  if (read.status === "loading" || read.status === "unavailable") return notice;
  const leftOut = elsewhere.length > 0 ? (
    <p className="text-muted-foreground">
      {t("shipments.couriersElsewhere", {
        country: countryName(addressCountry(order.shippingCountryCode)),
        couriers: elsewhere.map((provider) => provider.name).join(", "),
      })}
    </p>
  ) : null;
  if (providers.length === 0) {
    return leftOut ?? (
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-muted-foreground">{t("shipments.noCouriers")}</p>
        <Button asChild variant="link" size="sm">
          <Link to="/admin/settings/shipping">{t("shipments.connectCourier")}</Link>
        </Button>
      </div>
    );
  }

  return (
    <div className="space-y-2">
      {notice}
      <Field id="book-courier" label={t("shipments.courier")}>
        <div className="flex flex-col gap-2 sm:flex-row">
          <SearchableSelect
          triggerRef={triggerRef}
          value={providerId}
          onValueChange={(value) => { setProviderId(value); mutation.reset(); }}
          disabled={read.status !== "ready" || mutation.isPending || locked}
          placeholder={t("shipments.chooseCourier")}
          triggerClassName="w-full"
          options={providers.map((provider) => {
            const providerReadiness = resolveProviderReadiness(provider);
            return {
              value: provider.id,
              label: provider.name,
              description: getProviderReadinessLabel(providerReadiness),
              disabled: !providerReadiness.canCreateShipment,
            };
          })}
        />
        <Button
          variant="outline"
          className="shrink-0"
          loading={mutation.isPending || cash.isPending}
          onClick={() => guard(() => unpaid ? setAskUnpaid(true) : mutation.mutate({ orderId: order.id, providerId, options: {} }))}
          disabled={!providerId || readiness?.canCreateShipment === false || read.status !== "ready" || locked || missingArea}
        >
          {t("shipments.book")}
          </Button>
        </div>
      </Field>
      <AlertDialog open={askUnpaid} onOpenChange={setAskUnpaid}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{t("shipments.unpaidTitle")}</AlertDialogTitle>
            <AlertDialogDescription>
              {t("shipments.unpaid", { amount: formatCurrencyAmount(due, order.currencyCode) })}
              {cash.offered ? ` ${t("shipments.cashPossible")}` : cash.impossible ? ` ${t("shipments.cashImpossible")}` : null}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{r("cancel")}</AlertDialogCancel>
            <Button variant="outline" onClick={() => { setAskUnpaid(false); mutation.mutate({ orderId: order.id, providerId, options: { sendUnpaid: true } }); }}>
              {t("shipments.sendUnpaid")}
            </Button>
            {cash.offered ? (
              <AlertDialogAction onClick={() => cash.start(() => mutation.mutate({ orderId: order.id, providerId, options: {} }))}>
                {t("shipments.payCourierInCash")}
              </AlertDialogAction>
            ) : null}
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
      {blocker ? <p className="text-muted-foreground">{blocker}</p> : null}
      {leftOut}
      {missingArea ? <p className="text-muted-foreground">{t("shipments.needsArea")}</p> : null}
      {mutation.isError ? <p role="alert" className="text-destructive">{orderErrorMessage(mutation.error)}</p> : null}
      {cash.error}
    </div>
  );
}

/**
 * The courier side of an order that ships: each parcel's live status and
 * tracking, a courier booking that needs checking, and Mark delivered. What
 * is sent and what is left live on the fulfilment cards above it.
 */
export function ShipmentCard({ order, request }: { order: Order; request?: OrderActionRequest | null }) {
  const t = useMessages(orderDetailMessages);
  const queryClient = useQueryClient();
  const [courierCheckOpen, setCourierCheckOpen] = useState(false);
  const courierCheckShown = courierCheckOpen && Boolean(order.shipmentRecovery?.shipmentId);
  const courierCheckMounted = useOpenedOnce(courierCheckShown);
  const permissions = useOrderActionPermissions();
  const canManage = permissions.canManageOrderShipments;
  const delivered = useMarkDelivered(order);
  const read = order.operationalReads?.shipments ?? { status: "ready" as const, refreshing: false };
  const shipments = order.shipments ?? [];
  const toTakeBack = parcelsToTakeBack(order);
  // "Say what came back" in the header: to the first parcel that asks for numbers. The status card asks only where one parcel can answer.
  const askedId = request?.action === "countReturned" ? shipments.find((shipment) => shipment.status === "partial_delivered" && asksForStaff(shipment))?.id
    : request?.action === "parcelBack" ? toTakeBack[0]?.id
      : request?.action === "cancelBooking" ? openParcels(order)[0]?.id : undefined;
  const presses = recoveryPresses(order, canManage);
  const pressOver = presses.canRepair ? t("shipments.repair") : presses.lookUpAt ? t("courier.checkWith", { courier: presses.lookUpAt }) : presses.needsCourierCheck ? t("courier.checkTitle") : presses.asksReport ? "" : null;
  const status = order.status.toLowerCase();
  const saved = resolveSavedOrderMoneySummary(order);
  const money = (amount: number) => (saved ? formatSavedMajorAmount(amount, saved) : formatCurrencyAmount(amount, order.currencyCode));
  const refreshBlockedReason = order.activeRefundOperation?.active && order.activeRefundOperation.locksOrder !== false
    ? orderRunRefusalText("refund_in_progress", null)
    : order.shipmentRecovery?.activeLock ? orderRunRefusalText("courier_check", null) : undefined;
  const partSent = isPartSent(order);
  const canDeliver = permissions.canChangeOrderStatus && listedActions(order).deliver.available;
  // A recorded failed delivery replaces "In transit" on the shipment still out, once:
  // "Delivery failed · attempt 1 · No cash" (R3-ORD-05).
  const outForDelivery = status === "shipped" || partSent;
  const codQuery = useQuery({
    ...orderCodQueryOptions(order.id),
    enabled: order.paymentMethod === "cod" && outForDelivery,
    staleTime: ORDER_DETAIL_PREFETCH_STALE_MS,
  });
  const cod = outForDelivery ? codQuery.data?.tracking ?? null : null;
  const failure = cod?.codStatus === "failed" ? cod : null;
  const openShipmentId = shipments.find((shipment) => !isSettledShipment(shipment.status))?.id;
  const openLabel = status === "returned"
    ? t("cod.status.returned")
    : failure
      ? t("shipments.failedAttempt", {
        count: failure.deliveryAttempts,
        reason: orderDetailLabel(t, "cod.reason.", failure.failureReason ?? "other"),
      })
      : undefined;
  const refresh = () => {
    void queryClient.invalidateQueries({ queryKey: queryKeys.orders.detail(order.id) });
    void queryClient.invalidateQueries({ queryKey: queryKeys.orders.shipments(order.id) });
  };

  return (
    <Card id="order-shipments" className="scroll-mt-4">
      {/* The fulfilment status is the page title's badge and each fulfilment card's: not repeated here. */}
      <CardHeader>
        <CardTitle>{t("shipments.title")}</CardTitle>
      </CardHeader>
      <CardContent className="space-y-4">
        <ShipmentRecoveryNotice order={order} canManage={canManage} onCourierCheck={() => setCourierCheckOpen(true)} />
        <OperationalReadNotice
          read={read}
          label={t("shipments.loadFailed")}
          onRetry={() => void queryClient.refetchQueries({ queryKey: queryKeys.orders.shipments(order.id), type: "active" })}
        />
        {read.status === "ready" || read.status === "stale" ? (
          shipments.length > 0 ? (
            <ul className="divide-y">
              {shipments.map((shipment) => {
                const courier = canManage && !refreshBlockedReason && ["confirmed", "shipped"].includes(status) ? cancellableCourier(order, shipment) : null;
                return (
                  <ShipmentRow
                  key={shipment.id}
                  order={order}
                  shipment={shipment}
                  canManage={canManage}
                  refreshBlockedReason={refreshBlockedReason}
                  statusLabel={shipment.id === openShipmentId ? openLabel : undefined}
                  failureNote={shipment.id === openShipmentId ? failure?.failureNote : null}
                  cancel={courier ? { courier, cash: order.paymentMethod === "cod" && Number(order.balanceDue ?? 0) > 0 ? money(Number(order.balanceDue)) : null } : null}
                  back={canManage && !refreshBlockedReason && toTakeBack.includes(shipment) ? { again: canSendAgain(order, shipment) } : null}
                  press={shipment.id === presses.shipmentId ? pressOver : null}
                  asked={shipment.id === askedId ? request ?? null : null}
                  money={money}
                  onUpdated={refresh}
                />
                );
              })}
            </ul>
          ) : (
            <p className="text-muted-foreground">{t("shipments.empty")}</p>
          )
        ) : null}
        {canDeliver ? (
          <div className="space-y-1">
            <Button type="button" variant="outline" loading={delivered.isPending} onClick={delivered.ask}>
              {t("primary.markDelivered")}
            </Button>
            {/* A parcel delivered before the rider or courier hands over the cash. */}
            {order.paymentMethod === "cod" && Number(order.balanceDue ?? 0) > 0 ? (
              <p className="text-body text-muted-foreground">{t("shipments.deliveredCashLater")}</p>
            ) : null}
          </div>
        ) : null}
      </CardContent>
      {delivered.dialog}
      {courierCheckMounted ? (
        <Suspense fallback={null}>
          <CourierCheckDialog
            order={order}
            shipmentId={order.shipmentRecovery?.shipmentId ?? ""}
            open={courierCheckShown}
            onOpenChange={setCourierCheckOpen}
          />
        </Suspense>
      ) : null}
    </Card>
  );
}
