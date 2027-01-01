import { Suspense, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { cashCollectionPoint } from "@scalius/shared/order-payment-methods";
import { RecordLink } from "~/components/admin/shared/RecordLink";
import { useQuery } from "@tanstack/react-query";
import { MoreHorizontal, Package } from "lucide-react";
import { toast } from "~/lib/toast";
import type { FulfillmentType } from "@scalius/shared/fulfilment";
import { handOverBadge, isClosedOrder } from "./status-badges";
import { mediaImageUrl } from "@scalius/shared/media-variants";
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
import { Badge, type BadgeVariant } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import { Card, CardContent, CardDescription, CardFooter, CardHeader, CardTitle } from "~/components/ui/card";
import { cn } from "@scalius/shared/utils";
import { LINE_MENU_BUTTON, LINE_NAME_LINK } from "~/components/admin/shared/LineTable";
import { LazyMenu } from "~/components/ui/lazy-menu";
import { useOrderMoney as useOrderFmt } from "~/hooks/use-order-currency";
import { useOrderActionPermissions } from "~/hooks/use-order-action-permissions";
import { useOpenedOnce } from "~/hooks/use-opened-once";
import { formatNumber, useMessages } from "~/i18n";
import { orderDetailMessages } from "~/i18n/order-detail";
import { resourceMessages } from "~/i18n/resource";
import { orderErrorMessage, useMarkPickupReady, useVoidFulfillment } from "~/lib/api-mutations/orders";
import { resolveOrderPrimaryAction } from "./primary-action";
import { listedActions } from "./order-actions";
import { orderReturnsQueryOptions } from "~/lib/api-query-options/orders";
import { ORDER_DETAIL_PREFETCH_STALE_MS } from "~/lib/order-detail-prefetch";
import { resolveDeliveryMethodPresentation } from "~/lib/delivery-method-presentation";
import {
  isFreeOrderLine,
  resolveSavedOrderLineMoney,
  resolveSavedOrderMoneySummary,
} from "@scalius/shared/order-money-presentation";
import { formatSavedMajorAmount, formatSavedMinorAmount } from "~/lib/order-money-format";
import { lazy } from "~/lib/lazy";
import { useCancelRequestGuard } from "./CancelRequestGuard";
import { useMarkDelivered } from "./MarkDelivered";
import { LineProperties } from "./LineProperties";
import { returnedQuantities } from "./order-returns/shared";
import { BookCourier, CashInstead } from "./ShipmentCard";
import { DeliveryMessagesCard } from "./DeliveryMessagesCard";
import { DigitalLinesCard } from "./DigitalLinesCard";
import { formatOrderTimestamp } from "./formatters";
import {
  fulfilledGroups,
  isManualGroup,
  returnedByGroup,
  isReadyForPickup,
  refundedUnsentLines,
  unfulfilledGroups,
  type FulfilledGroup,
  type GroupLine,
  type ManualFulfillmentKind,
  type UnfulfilledGroup,
} from "./fulfilment-groups";
import type { OrderActionRequest } from "./primary-action";
import type { Order, OrderFulfillment } from "./types";
import { CommandKeyNotice } from "~/components/admin/shared/CommandKeyNotice";

// The hand-over dialog loads the first time a card opens it.
const ManualFulfillmentDialog = lazy(() => import("./ManualFulfillmentDialog").then((module) => ({ default: module.ManualFulfillmentDialog })));

// A hand-over's actions menu: its code loads after the page.
const FulfilledActionsMenu = lazy(() => import("./FulfilledActionsMenu").then((module) => ({ default: module.FulfilledActionsMenu })));

// Loaded only for orders with warranty records to show.
const WarrantyLinesCard = lazy(() => import("./WarrantyLinesCard").then((module) => ({ default: module.WarrantyLinesCard })));
const GiftCardLinesCard = lazy(() => import("./GiftCardLinesCard").then((module) => ({ default: module.GiftCardLinesCard })));
// "Ships from" and its Change dialog: only an unfulfilled physical card shows it, and only in a store with several locations.
const OrderFulfillmentLocation = lazy(() => import("./OrderFulfillmentLocation").then((module) => ({ default: module.OrderFulfillmentLocation })));

function hasWarranties(order: Order): boolean {
  return order.items.some((item) => Array.isArray(item.extras?.warranty) && item.extras.warranty.length > 0);
}

function hasIssuedGiftCards(order: Order): boolean {
  return order.items.some((item) => Array.isArray(item.extras?.giftCards) && item.extras.giftCards.length > 0);
}


type Money = { major: (amount: number) => string; minor: (amount: number) => string };

function useOrderMoney(order: Order): Money & { saved: ReturnType<typeof resolveSavedOrderMoneySummary> } {
  const { fmt } = useOrderFmt(order);
  const saved = resolveSavedOrderMoneySummary(order);
  const decimals = order.currencyDecimalPlaces;
  return {
    saved,
    major: (amount) => (saved ? formatSavedMajorAmount(amount, saved) : fmt(amount)),
    minor: (amount) => (saved ? formatSavedMinorAmount(amount, saved) : fmt(amount / 10 ** decimals)),
  };
}

/** "Mark as ready for pickup", from the Pickup card or the page's next step. */
export function usePickupReadyAction(orderId: string) {
  const mutation = useMarkPickupReady();
  return { run: () => mutation.mutate({ orderId }), isPending: mutation.isPending };
}

/**
 * Shopify's order page: one card per group of lines, by what still has to
 * happen and how it reaches the buyer (Unfulfilled · Shipping, Pickup,
 * Service, automatic), then one card per hand-over already recorded, each
 * with its own actions.
 */
export function OrderFulfilmentCards({ order, request, onRecordPayment }: {
  order: Order;
  request?: OrderActionRequest | null;
  /** Opens the payment card's "record the cash" flow (the order's next step). */
  onRecordPayment?: () => void;
}) {
  const t = useMessages(orderDetailMessages);
  const money = useOrderMoney(order);
  // The Returns card reads the same query; this only reuses it.
  const returnsQuery = useQuery({ ...orderReturnsQueryOptions(order.id), staleTime: ORDER_DETAIL_PREFETCH_STALE_MS });
  const returned = useMemo(() => returnedQuantities(returnsQuery.data?.returns ?? []), [returnsQuery.data]);
  const open = unfulfilledGroups(order);
  const done = fulfilledGroups(order);
  const refundedUnsent = refundedUnsentLines(order);
  // Each returned unit is shown once, on the hand-over it most likely came from (oldest first).
  const returnedPerCard = returnedByGroup(done, returned);
  // Handed over, money still due: say so and offer the next step (a toast with an action stays 10 s).
  const awaitingPayment = () => toast.info(t("handover.awaitingPayment"), {
    duration: 10_000,
    ...(onRecordPayment ? { action: { label: t("handover.recordPayment"), onClick: onRecordPayment } } : {}),
  });
  return (
    <>
      {open.map((group) => (
        <UnfulfilledCard key={`open-${group.type}`} order={order} group={group} money={money} request={request} onAwaitingPayment={awaitingPayment} />
      ))}
      {refundedUnsent.length > 0 ? (
        <Card data-testid="refunded-unsent">
          <GroupHeader
            badge={null}
            badgeVariant="secondary"
            title={t("group.refundedUnsent", { count: refundedUnsent.reduce((sum, line) => sum + line.quantity, 0) })}
            description={t("group.refundedUnsentHelp")}
          />
          <CardContent>
            <ul className="divide-y">
              {refundedUnsent.map((line) => <LineRow key={line.item.id} line={line} money={money} order={order} />)}
            </ul>
          </CardContent>
        </Card>
      ) : null}
      {done.map((group, index) => (
        <FulfilledCard
          request={request}
          key={group.fulfillment?.id ?? `done-${group.type}`}
          order={order}
          group={group}
          number={index + 1}
          money={money}
          returned={returnedPerCard[index]!}
        />
      ))}
      <DigitalLinesCard order={order} />
      <DeliveryMessagesCard order={order} />
      {hasIssuedGiftCards(order) && (
        <Suspense fallback={null}>
          <GiftCardLinesCard order={order} />
        </Suspense>
      )}
      {hasWarranties(order) && (
        <Suspense fallback={null}>
          <WarrantyLinesCard order={order} />
        </Suspense>
      )}
    </>
  );
}

function LineRow({ line, money, order, returned }: {
  line: GroupLine;
  money: Money;
  order: Order;
  returned?: number;
}) {
  const t = useMessages(orderDetailMessages);
  const { item, quantity } = line;
  const saved = resolveSavedOrderMoneySummary(order);
  const lineMoney = resolveSavedOrderLineMoney(item, saved);
  const unit = lineMoney?.unitPriceMinor != null ? money.minor(lineMoney.unitPriceMinor) : money.major(item.price);
  const total = lineMoney?.unitPriceMinor != null ? money.minor(lineMoney.unitPriceMinor * quantity) : money.major(item.price * quantity);
  // A free gift reads free, its price struck, as the payment counts it.
  const free = isFreeOrderLine(lineMoney);
  return (
    <li className="flex items-start gap-3 py-3 text-body first:pt-0 last:pb-0">
      <div className="flex size-12 shrink-0 items-center justify-center overflow-hidden rounded-md border bg-muted">
        {item.productImage ? (
          <img src={mediaImageUrl(item.productImage, 128)} alt="" className="size-full object-contain" loading="lazy" decoding="async" />
        ) : (
          <Package className="size-5 text-muted-foreground" />
        )}
      </div>
      <div className="min-w-0 flex-1 break-words">
        <RecordLink record="product" id={item.productId} className={cn(LINE_NAME_LINK, "font-medium wrap-anywhere")} plainClassName="font-medium wrap-anywhere">
          {item.productName || t("items.unnamed")}
        </RecordLink>
        {item.variantLabel ? <p className="text-muted-foreground">{item.variantLabel}</p> : null}
        {item.buyerName ? <p className="text-muted-foreground">{t("items.buyerName", { name: item.buyerName })}</p> : null}
        <LineProperties item={item} money={money.major} />
        <p className="text-muted-foreground tabular-nums">
          {free ? <><s>{unit}</s> {money.minor(0)}</> : unit} × {formatNumber(quantity)}
        </p>
        {returned ? <p className="text-muted-foreground">{t("items.returned", { count: returned })}</p> : null}
      </div>
      <p className="shrink-0 font-medium tabular-nums" data-line-total>
        {free ? <><s className="font-normal text-muted-foreground">{total}</s> {money.minor(0)}</> : total}
      </p>
    </li>
  );
}

function GroupHeader({ badge, badgeVariant, title, description, actions }: {
  badge: string | null;
  badgeVariant: BadgeVariant;
  title: string;
  description?: ReactNode;
  actions?: ReactNode;
}) {
  return (
    <CardHeader>
      <div className="flex items-start justify-between gap-2">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          {badge ? <Badge variant={badgeVariant}>{badge}</Badge> : null}
          <CardTitle>{title}</CardTitle>
        </div>
        {actions}
      </div>
      {description ? <CardDescription>{description}</CardDescription> : null}
    </CardHeader>
  );
}

const GROUP_TITLES: Record<FulfillmentType, "group.ship" | "group.pickup" | "group.service" | "group.digital" | "group.gift_card"> = {
  ship: "group.ship",
  pickup: "group.pickup",
  service: "group.service",
  digital: "group.digital",
  gift_card: "group.gift_card",
};

/** What still has to reach the buyer, by how it gets there, with the one next action. */
function UnfulfilledCard({ order, group, money, request, onAwaitingPayment }: {
  order: Order;
  group: UnfulfilledGroup;
  money: Money & { saved: ReturnType<typeof resolveSavedOrderMoneySummary> };
  request?: OrderActionRequest | null;
  onAwaitingPayment: () => void;
}) {
  const t = useMessages(orderDetailMessages);
  const permissions = useOrderActionPermissions();
  const cardRef = useRef<HTMLDivElement>(null);
  const [dialog, setDialog] = useState<ManualFulfillmentKind | null>(null);
  const dialogLoaded = useOpenedOnce(dialog !== null);
  const cancelRequest = useCancelRequestGuard(order);
  const pickupReady = usePickupReadyAction(order.id);
  const status = order.status.toLowerCase();
  // A closed order's lines keep their cards, without status badges or actions.
  const closed = isClosedOrder(order);
  const canAct = permissions.canManageOrderShipments && listedActions(order).handOver.available && isManualGroup(group.type);
  const ready = group.type === "pickup" && isReadyForPickup(order);
  // Telling the buyer to come is its own action: the server lists when it can be taken.
  const canMarkReady = permissions.canManageOrderShipments && group.type === "pickup" && listedActions(order).pickupReady.available;
  const providers = order.deliveryProviders ?? [];
  const couriersKnown = (order.operationalReads?.deliveryProviders.status ?? "ready") !== "unavailable";
  const canBook = canAct && group.type === "ship" && status === "confirmed"
    && order.fulfillmentStatus !== "complete";

  useEffect(() => {
    if (!request) return;
    const mine = (group.type === "ship" && (request.action === "bookCourier" || request.action === "sendOwnCourier"))
      || (group.type === "pickup" && request.action === "markPickedUp")
      || (group.type === "service" && request.action === "markServiceDone");
    if (!mine) return;
    cardRef.current?.scrollIntoView({ behavior: "smooth", block: "start" });
    if (!canAct) return;
    if (request.action === "sendOwnCourier") setDialog("ship");
    if (request.action === "markPickedUp") setDialog("pickup");
    if (request.action === "markServiceDone") setDialog("service");
    // Only a new request should act.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [request?.id]);

  const delivery = resolveDeliveryMethodPresentation({ ...order, shippingFeeWaived: false }, money.saved, undefined, cashCollectionPoint(order));
  const description = group.type === "ship"
    ? (order.shippingMethodName ? delivery.label : null)
    : group.type === "pickup"
      ? <PickupDetails order={order} />
      : t(group.type === "service" ? "group.serviceHelp" : "group.automaticHelp");
  const badge = closed ? null : ready ? t("badge.readyForPickup") : t(group.type === "service" ? "badge.notDone" : "badge.unfulfilled");

  let footer: ReactNode = null;
  const showBook = canBook && couriersKnown && providers.length > 0;
  // When Mark as sent is the page's next step (header, phone bar), it has that one place.
  const showSend = resolveOrderPrimaryAction(order, permissions) !== "sendOwnCourier";
  if (canAct && group.type === "ship" && (showBook || showSend)) {
    footer = (
      <div className="w-full space-y-3">
        <CashInstead order={order} />
        {showBook ? (
          <BookCourier order={order} guard={(run) => cancelRequest.guard("send", run)} focusRequest={request?.action === "bookCourier" ? request.id : undefined} />
        ) : null}
        {showSend ? (
          <div className="flex justify-end">
            <Button type="button" variant="outline" onClick={() => cancelRequest.guard("send", () => setDialog("ship"))}>
              {t("fulfill.submit")}
            </Button>
          </div>
        ) : null}
      </div>
    );
  } else if (group.type === "pickup" && (canAct || canMarkReady)) {
    footer = (
      <div className="flex w-full flex-wrap justify-end gap-2">
        {canAct ? <Button type="button" variant="outline" onClick={() => setDialog("pickup")}>{t("pickup.submit")}</Button> : null}
        {canMarkReady ? (
          <Button type="button" variant="outline" loading={pickupReady.isPending} onClick={pickupReady.run}>{t("primary.markReadyForPickup")}</Button>
        ) : null}
      </div>
    );
  } else if (canAct && group.type === "service") {
    footer = (
      <div className="flex w-full justify-end">
        <Button type="button" variant="outline" onClick={() => setDialog("service")}>{t("service.submit")}</Button>
      </div>
    );
  }

  return (
    <Card ref={cardRef} id={`order-unfulfilled-${group.type}`} className="scroll-mt-4" data-testid={`unfulfilled-${group.type}`}>
      <GroupHeader
        badge={badge}
        badgeVariant={ready ? "info" : "attention"}
        title={t("group.title", { name: t(GROUP_TITLES[group.type]), count: group.units })}
        description={description}
      />
      <CardContent>
        {!closed && (group.type === "ship" || group.type === "pickup") ? <Suspense fallback={null}><OrderFulfillmentLocation order={order} /></Suspense> : null}
        <ul className="divide-y">
          {group.lines.map((line) => <LineRow key={line.item.id} line={line} money={money} order={order} />)}
        </ul>
      </CardContent>
      {footer ? <CardFooter>{footer}</CardFooter> : null}
      {isManualGroup(group.type) && dialogLoaded ? (
        <Suspense fallback={null}>
          <ManualFulfillmentDialog
            order={order}
            kind={group.type}
            open={dialog === group.type}
            onOpenChange={(open) => setDialog(open ? group.type as ManualFulfillmentKind : null)}
            onAwaitingPayment={onAwaitingPayment}
          />
        </Suspense>
      ) : null}
      {cancelRequest.dialog}
    </Card>
  );
}

function PickupDetails({ order }: { order: Order }) {
  const t = useMessages(orderDetailMessages);
  const readyAt = order.pickupReadyAt ?? order.pickup?.readyAt ?? null;
  return (
    <span className="block space-y-1">
      {order.pickup?.address ? <span className="block whitespace-pre-wrap">{t("pickup.at", { address: order.pickup.address })}</span> : null}
      {order.pickup?.hours ? <span className="block whitespace-pre-wrap">{order.pickup.hours}</span> : null}
      {readyAt ? <span className="block">{t("pickup.readySince", { date: formatOrderTimestamp(readyAt) ?? "" })}</span> : null}
    </span>
  );
}

/** One recorded hand-over: what went, when, how, and its actions menu. */
function FulfilledCard({ order, group, number, money, returned, request }: {
  order: Order;
  request?: OrderActionRequest | null;
  group: FulfilledGroup;
  number: number;
  money: Money;
  returned: Map<string, number>;
}) {
  const t = useMessages(orderDetailMessages);
  const [voiding, setVoiding] = useState(false);
  const fulfillment = group.fulfillment;
  const permissions = useOrderActionPermissions();
  const canManage = permissions.canManageOrderShipments;
  const canVoid = canManage && fulfillment?.canVoid === true && !order.archivedAt;
  // Your own rider handed every parcel over: mark the order delivered from the parcel itself.
  const canDeliver = group.type === "ship" && fulfillment?.status !== "voided"
    && permissions.canChangeOrderStatus && listedActions(order).deliver.available;
  const badge = handOverBadge(group.type, fulfillment, order);
  // The server says whether and why not; an archived order is restored first.
  const blockedReason = canManage && fulfillment && typeof fulfillment.canVoid === "boolean" && !canVoid
    ? t(order.archivedAt ? "void.blocked.archived" : `void.blocked.${fulfillment.voidBlockedReason ?? "voided"}`)
    : null;
  const when = fulfillment ? formatOrderTimestamp(fulfillment.createdAt) : null;
  const description = [
    when ? t(fulfillment?.actorType === "system" && !fulfillment.tracking?.shipmentId ? "fulfilled.automaticAt" : "fulfilled.at", { date: when }) : null,
    fulfillment?.cashCollected != null ? t("fulfilled.cash", { amount: money.major(fulfillment.cashCollected) }) : null,
  ].filter(Boolean).join(" · ");
  const voidLabel = t(group.type === "ship" ? "shipments.cameBack" : "void.menu");
  const cameBack = canVoid && group.type === "ship";
  // The status card asks only where one parcel can answer.
  const askedFor = cameBack && request?.action === "cameBack" ? request.id : undefined;
  useEffect(() => { if (askedFor !== undefined) setVoiding(true); }, [askedFor]);
  const delivered = useMarkDelivered(order);
  const actions = (canVoid && !cameBack) || blockedReason || canDeliver ? (
    <LazyMenu
      menu={FulfilledActionsMenu}
      trigger={(
        <Button variant="ghost" size="icon-sm" className={LINE_MENU_BUTTON} aria-label={t("fulfilled.actions")} title={t("fulfilled.actions")}>
          <MoreHorizontal className="size-4" />
        </Button>
      )}
      props={{
        onDeliver: delivered.ask,
        canDeliver,
        // A parcel that can come back has its own button below; the menu keeps the reason when it can't.
        voidLabel: (canVoid && !cameBack) || blockedReason ? voidLabel : null,
        blockedReason,
        onVoid: () => setVoiding(true),
      }}
    />
  ) : null;

  return (
    <Card data-testid={`fulfilled-${group.type}`}>
      <GroupHeader
        badge={t(badge)}
        badgeVariant="secondary"
        title={t("group.fulfilledTitle", { name: t(GROUP_TITLES[group.type]), number })}
        description={description || undefined}
        actions={actions}
      />
      <CardContent className="space-y-3">
        <ul className="divide-y">
          {group.lines.map((line) => (
            <LineRow key={line.item.id} line={line} money={money} order={order} returned={returned.get(line.item.id)} />
          ))}
        </ul>
        {fulfillment?.tracking ? <TrackingLine tracking={fulfillment.tracking} /> : null}
        {cameBack ? (
          <Button type="button" variant="outline" size="sm" onClick={() => setVoiding(true)}>{voidLabel}</Button>
        ) : null}
      </CardContent>
      {delivered.dialog}
      {fulfillment ? (
        <VoidFulfillmentDialog order={order} fulfillment={fulfillment} units={group.units} open={voiding} onOpenChange={setVoiding} />
      ) : null}
    </Card>
  );
}

function TrackingLine({ tracking }: { tracking: NonNullable<OrderFulfillment["tracking"]> }) {
  const t = useMessages(orderDetailMessages);
  return (
    <p className="border-t pt-3 text-body text-muted-foreground">
      {tracking.courierName || t("fulfill.defaultCourier")}
      {tracking.trackingId ? <>{" · "}{t("shipments.trackingId")}: <code>{tracking.trackingId}</code></> : null}
      {tracking.trackingUrl ? (
        <>
          {" · "}
          <a href={tracking.trackingUrl} target="_blank" rel="noopener noreferrer" className="text-link hover:underline">{t("shipments.track")}</a>
        </>
      ) : null}
    </p>
  );
}

/** Void a hand-over: its units go back on the unfulfilled list. One key per opened dialog. */
function VoidFulfillmentDialog({ order, fulfillment, units, open, onOpenChange }: {
  order: Pick<Order, "id">;
  fulfillment: Pick<OrderFulfillment, "id" | "kind">;
  units: number;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const t = useMessages(orderDetailMessages);
  const r = useMessages(resourceMessages);
  const mutation = useVoidFulfillment();
  useEffect(() => {
    if (open) mutation.reset();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);
  const ship = fulfillment.kind === "ship";
  return (
    <AlertDialog open={open} onOpenChange={mutation.guardClose(onOpenChange)}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>{t(ship ? "shipments.cameBackTitle" : "void.title")}</AlertDialogTitle>
          <AlertDialogDescription>
            {ship
              ? units === 1 ? t("shipments.cameBackOne") : t("shipments.cameBackMany", { count: units })
              : units === 1 ? t("void.bodyOne") : t("void.body", { count: units })}
          </AlertDialogDescription>
        </AlertDialogHeader>
        <CommandKeyNotice notice={mutation.notice({ fulfillmentId: fulfillment.id })} target="order" />
        {mutation.isError ? <p role="alert" className="text-body text-destructive">{orderErrorMessage(mutation.error)}</p> : null}
        <AlertDialogFooter>
          <AlertDialogCancel disabled={mutation.isPending}>{r("cancel")}</AlertDialogCancel>
          <AlertDialogAction
            variant={ship ? "default" : "destructive"}
            disabled={mutation.isPending}
            onClick={(event) => {
              event.preventDefault();
              mutation.mutate(
                { orderId: order.id, fulfillmentId: fulfillment.id },
                { onSuccess: () => onOpenChange(false) },
              );
            }}
          >
            {t(ship ? "shipments.cameBack" : "void.confirm")}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
