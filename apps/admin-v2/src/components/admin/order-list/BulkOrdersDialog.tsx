import { useEffect, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { formatOrderNumber } from "~/lib/order-number";
import type { OrderListItem } from "@scalius/core/modules/orders/browser";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "~/components/ui/dialog";
import { Button } from "~/components/ui/button";
import { Input } from "~/components/ui/input";
import { Textarea } from "~/components/ui/textarea";
import { SearchableSelect } from "~/components/ui/searchable-select";
import { deliveryProvidersQueryOptions, type DeliveryProviderRecord } from "~/lib/api-query-options/delivery";
import { ordersQueryOptions, type OrdersQuery } from "~/lib/api-query-options/orders";
import { getServerFnError } from "~/lib/api-helpers";
import { cn } from "@scalius/shared/utils";
import { courierServesCountry } from "~/lib/courier-countries";
import {
  getProviderReadinessMessage,
  resolveProviderReadiness,
} from "~/components/admin/delivery-providers/provider-readiness";
import { formatNumber, useMessages } from "~/i18n";
import { resourceMessages } from "~/i18n/resource";
import { orderMessages, orderStatusLabel } from "~/i18n/orders";
import { orderListMessages, pluralKey } from "~/i18n/order-list";
import { orderListDialogMessages, type OrderListDialogMessageKey } from "~/i18n/order-list-dialogs";
import { orderRunRefusalText } from "~/i18n/order-run-refusals";
import { planOrderBulkAction, type OrderBulkAction, type OrderBulkOutcome } from "./order-bulk-actions";
import { Field } from "~/components/ui/field";

export type BulkRunExtras = { courierName?: string; note?: string; providerId?: string };

interface BulkOrdersDialogProps {
  action: OrderBulkAction | null;
  /** The ticked orders the action is about; null for every order that matches. */
  orders: OrderListItem[] | null;
  /** The list's query when the action is about every order it matches: the server counts and reads them. */
  matching: OrdersQuery | null;
  /** How many orders the merchant selected, every match included. */
  selectedCount: number;
  running: boolean;
  outcome: OrderBulkOutcome | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onRun: (eligible: OrderListItem[], extras: BulkRunExtras) => void;
}

function useCouriers(enabled = true) {
  return useQuery({
    ...deliveryProvidersQueryOptions(),
    enabled,
    select: (data) => (Array.isArray(data) ? (data as DeliveryProviderRecord[]) : []),
  });
}

const dialogPluralKey = pluralKey<OrderListDialogMessageKey>;

function CourierPicker({ value, onChange, disabled }: { value: string; onChange: (id: string) => void; disabled: boolean }) {
  const t = useMessages(orderListDialogMessages);
  const { data: providers = [], isLoading } = useCouriers();
  const selected = providers.find((provider) => provider.id === value);
  const readiness = selected ? resolveProviderReadiness(selected) : null;
  const ready = providers.filter((provider) => resolveProviderReadiness(provider).canCreateShipment);
  return (
    <Field id="bulk-ship-courier" label={t("courier")}>
      <SearchableSelect
        id="bulk-ship-courier"
        value={value}
        onValueChange={onChange}
        disabled={isLoading || disabled}
        placeholder={t("chooseCourier")}
        triggerClassName="w-full"
        options={providers.map((provider) => {
          const canShip = resolveProviderReadiness(provider).canCreateShipment;
          return {
            value: provider.id,
            label: canShip ? provider.name : t("courierNotReady", { name: provider.name }),
            disabled: !canShip,
          };
        })}
      />
      {!isLoading && ready.length === 0 ? (
        <p className="text-body text-muted-foreground">
          {providers.length === 0 ? t("noCouriers") : t("noReadyCouriers")}{" "}
          <Link to="/admin/settings/shipping" className="text-link hover:underline">
            {t("courierSettingsLink")}
          </Link>
        </p>
      ) : null}
      {readiness && !readiness.canCreateShipment ? (
        <p className="text-body text-destructive">{getProviderReadinessMessage(readiness)}</p>
      ) : null}
    </Field>
  );
}

/**
 * Confirm, Mark as sent and Book courier for the ticked orders or for every
 * matching one, and Archive for every matching one: previews which orders will
 * change and which are skipped, then reports each order that failed by its number.
 */
export function BulkOrdersDialog({
  action,
  orders,
  matching,
  selectedCount,
  running,
  outcome,
  open,
  onOpenChange,
  onRun,
}: BulkOrdersDialogProps) {
  const t = useMessages(orderListDialogMessages);
  const tl = useMessages(orderListMessages);
  const tr = useMessages(resourceMessages);
  const to = useMessages(orderMessages);
  const [courierName, setCourierName] = useState("");
  const [sendNote, setSendNote] = useState("");
  const [providerId, setProviderId] = useState("");

  useEffect(() => {
    if (action === null) return;
    setCourierName("");
    setSendNote("");
  }, [action]);

  const current = action ?? "confirm";
  const basePlan = orders ? planOrderBulkAction(orders, current) : null;
  // Booking skips the orders shipping where the chosen courier doesn't deliver (it would refuse them).
  const { data: couriers = [] } = useCouriers(current === "ship");
  const courier = current === "ship" ? couriers.find((provider) => provider.id === providerId) : undefined;
  const outsideCourier = courier && basePlan
    ? basePlan.eligible.filter((order) => !courierServesCountry(courier.countries, order.shippingCountryCode))
    : [];
  const plan = basePlan && outsideCourier.length > 0
    ? { ...basePlan, eligible: basePlan.eligible.filter((order) => !outsideCourier.includes(order)) }
    : basePlan;
  // Every match: the server counts those at the action's stage, as its run will read them.
  const ready = useQuery({
    ...ordersQueryOptions({ ...matching, readyFor: current, page: 1, limit: 1 }),
    enabled: action !== null && matching !== null && !outcome,
    staleTime: 0,
  });
  const readyCount = matching ? ready.data?.pagination.total : plan?.eligible.length;
  const readyCapped = matching !== null && ready.data?.pagination.totalIsCapped === true;
  const eligibleCount = readyCount ?? 0;
  // The refused orders of a run over every match: nothing here to run again, the list has the rest.
  const report = matching !== null && outcome !== null;
  const numberOf = (failure: OrderBulkOutcome["failures"][number]) => formatOrderNumber(
    failure.orderNumber ?? orders?.find((candidate) => candidate.id === failure.orderId)?.orderNumber,
    failure.orderId,
  );
  const succeeded = outcome ? outcome.done ?? outcome.succeeded.length : 0;
  const visibleFailures = outcome?.failures.slice(0, 5) ?? [];
  const hiddenFailures = (outcome?.failures.length ?? 0) - visibleFailures.length;
  const blocked = eligibleCount === 0 || (current === "ship" && !providerId);
  // The title counts only the orders the action will change ("Confirm 3 orders", not the 5 selected).
  const titleCount = eligibleCount > 0 ? eligibleCount : selectedCount;
  const shownCount = readyCapped ? `${formatNumber(titleCount)}+` : titleCount;

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!running) onOpenChange(next);
      }}
    >
      <DialogContent>
        <DialogHeader>
          <DialogTitle>
            {report
              ? t("bulkResult", { done: succeeded, total: succeeded + outcome.failures.length })
              : t(dialogPluralKey(`bulkTitle.${current}`, titleCount), { count: shownCount })}
          </DialogTitle>
          <DialogDescription>
            {report
              ? t(dialogPluralKey("bulkFailed", outcome.failures.length), { count: outcome.failures.length })
              : readyCount === undefined
                ? ready.error ? getServerFnError(ready.error, tl("loadOrdersFailed")) : t("loadingOrders")
                : eligibleCount > 0
                  ? t(dialogPluralKey(`bulkWill.${current}`, eligibleCount), { count: shownCount })
                  : t(`bulkNone.${current}`)}
          </DialogDescription>
        </DialogHeader>

        {matching && !report && !readyCapped && eligibleCount > 0 && selectedCount > eligibleCount ? (
          <p className="text-body text-muted-foreground">
            {t(dialogPluralKey("matchingStay", selectedCount - eligibleCount), { count: selectedCount - eligibleCount })}
          </p>
        ) : null}
        {plan && plan.skipped.length > 0 ? (
          <ul className="space-y-1 text-body text-muted-foreground">
            {plan.skipped.map((group) => (
              <li key={group.kind === "status" ? group.status : group.reason}>
                {group.kind === "status"
                  ? t(dialogPluralKey("skipStatus", group.count), {
                      count: group.count,
                      status: orderStatusLabel(to, group.status).toLocaleLowerCase(),
                    })
                  : `${t(dialogPluralKey("skipBlocked", group.count), { count: group.count })} ${orderRunRefusalText(group.reason, null)}`}
              </li>
            ))}
          </ul>
        ) : null}

        {current === "send" && !report ? (
          <div className="space-y-3">
            <Field id="bulk-send-courier" label={t("courierNameOptional")}>
              <Input
                id="bulk-send-courier"
                value={courierName}
                maxLength={120}
                disabled={running}
                onChange={(event) => setCourierName(event.target.value)}
              />
            </Field>
            <Field id="bulk-send-note" label={t("noteOptional")}>
              <Textarea
                id="bulk-send-note"
                value={sendNote}
                maxLength={500}
                disabled={running}
                onChange={(event) => setSendNote(event.target.value)}
              />
            </Field>
          </div>
        ) : null}
        {current === "ship" && action !== null && !report ? (
          <CourierPicker value={providerId} onChange={setProviderId} disabled={running} />
        ) : null}
        {courier && outsideCourier.length > 0 ? (
          <p className="text-body text-muted-foreground">
            {t(outsideCourier.length === 1 ? "skipCourierCountryOne" : "skipCourierCountry", { count: outsideCourier.length, courier: courier.name })}
          </p>
        ) : null}

        {outcome && outcome.failures.length > 0 ? (
          <div className={cn("space-y-1 text-body", !report && "border-t pt-4")} role="status">
            {report ? null : (
              <>
                <p className="font-medium">{t("bulkResult", { done: succeeded, total: succeeded + outcome.failures.length })}</p>
                <p className="text-muted-foreground">{t(dialogPluralKey("bulkFailedStay", outcome.failures.length), { count: outcome.failures.length })}</p>
              </>
            )}
            <ul className="space-y-1 text-muted-foreground">
              {visibleFailures.map((failure) => (
                <li key={failure.orderId} className="break-words">
                  <span className="font-medium text-foreground">{numberOf(failure)}</span>: {failure.error}
                </li>
              ))}
            </ul>
            {hiddenFailures > 0 ? <p className="text-muted-foreground">{t("moreFailed", { count: hiddenFailures })}</p> : null}
          </div>
        ) : null}

        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)} disabled={running}>
            {tr(report ? "close" : "cancel")}
          </Button>
          {report ? null : <Button
            loading={running}
            disabled={blocked}
            onClick={() => {
              if (!blocked && !running) onRun(plan?.eligible ?? [], { courierName, note: sendNote, providerId });
            }}
          >
            {t(dialogPluralKey(`bulkRun.${current}`, titleCount))}
          </Button>}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
