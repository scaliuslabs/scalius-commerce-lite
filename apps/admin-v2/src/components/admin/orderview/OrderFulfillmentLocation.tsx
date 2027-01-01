// "Ships from <location>" on an order's unfulfilled physical card, with a
// Change action while units are left to send (Shopify's "Change location").
// When that location is short it says which one has them all, one click away.
// A store with one location never sees it: every order ships from there.
import { seededName } from "~/lib/seeded-names";
import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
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
import { SearchableSelect } from "~/components/ui/searchable-select";
import { useOrderActionPermissions } from "~/hooks/use-order-action-permissions";
import { useMessages } from "~/i18n";
import { orderDetailMessages } from "~/i18n/order-detail";
import { useSetOrderFulfillmentLocation } from "~/lib/api-mutations/orders";
import { hasSeveralLocations, inventoryLocationsQueryOptions } from "~/lib/api-query-options/inventory-locations";
import { orderLocationCoverQueryOptions } from "~/lib/api-query-options/orders";
import type { Order } from "./types";

export function OrderFulfillmentLocation({ order }: { order: Order }) {
  const t = useMessages(orderDetailMessages);
  const permissions = useOrderActionPermissions();
  const { data: locations } = useQuery(inventoryLocationsQueryOptions());
  const [open, setOpen] = useState(false);
  const current = order.fulfillmentLocation;
  const active = locations?.filter((location) => location.status === "active") ?? [];
  const [choice, setChoice] = useState(current?.id ?? "");
  const save = useSetOrderFulfillmentLocation();
  const { details } = order.editReadiness;
  const canChange = hasSeveralLocations(locations) && permissions.canEditOrders && (details.allowed || details.reason === "part_sent");
  const { data: cover } = useQuery({ ...orderLocationCoverQueryOptions(order.id), enabled: canChange });

  if (!current || !hasSeveralLocations(locations)) return null;
  const needed = cover?.needed ?? 0;
  const unitsAt = new Map(cover?.locations.map((location) => [location.id, location.units]));
  const here = unitsAt.get(current.id) ?? 0;
  const most = cover?.locations[0];
  const holder = most && most.units === needed ? most : null;
  // The one with most first; the store's own order until the counts are read.
  const rank = new Map(cover?.locations.map((location, index) => [location.id, index]));
  const choices = [...active].sort((left, right) => (rank.get(left.id) ?? 0) - (rank.get(right.id) ?? 0));
  const has = (units: number) => units === 0 ? t("location.hasNone") : units === needed ? t("location.hasAll") : t("location.hasSome", { units, needed });
  const change = (locationId: string) =>
    save.mutate({ orderId: order.id, locationId, expectedVersion: order.version }, { onSuccess: () => setOpen(false) });
  const label = (location: { name: string; isDefault: boolean }) =>
    location.isDefault ? t("location.default", { name: seededName(location) }) : seededName(location);

  return (
    <>
      <div className="flex flex-wrap items-center justify-between gap-2 pb-2">
        <p className="text-body text-muted-foreground">{t("location.shipsFrom", { name: seededName(current) })}</p>
        {canChange ? (
          <Button
            type="button"
            variant="link"
            size="sm"
            onClick={() => {
              setChoice(current.id);
              setOpen(true);
            }}
          >
            {t("location.change")}
          </Button>
        ) : null}
        <Dialog open={open} onOpenChange={save.guardClose(setOpen)}>
          <DialogContent>
            <DialogHeader>
              <DialogTitle>{t("location.dialogTitle")}</DialogTitle>
              <DialogDescription>{t("location.dialogHelp")}</DialogDescription>
            </DialogHeader>
            <form
              id="order-fulfillment-location-form"
              method="post"
              noValidate
              className="space-y-2"
              onSubmit={(event) => {
                event.preventDefault();
                if (save.isPending || !choice) return;
                if (choice === current.id) {
                  setOpen(false);
                  return;
                }
                change(choice);
              }}
            >
              <Field id="order-fulfillment-location" label={t("location.label")}>
                <SearchableSelect
                triggerClassName="w-full"
                value={choice}
                onValueChange={(value) => {
                  if (active.some((location) => location.id === value)) setChoice(value);
                }}
                options={choices.map((location) => ({
                  value: location.id,
                  label: label(location),
                  ...(needed > 0 ? { description: has(unitsAt.get(location.id) ?? 0) } : {}),
                }))}
                />
              </Field>
            </form>
            <DialogFooter>
              <Button type="button" variant="outline" disabled={save.isPending} onClick={() => setOpen(false)}>
                {t("location.cancel")}
              </Button>
              <Button type="submit" form="order-fulfillment-location-form" loading={save.isPending}>
                {t("location.save")}
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      </div>
      {canChange && here < needed ? (
        <div className="flex flex-wrap items-center justify-between gap-2 pb-2" data-testid="location-short">
          <p className="text-body">
            {t("location.short", { name: seededName(current), units: here, needed })}{" "}
            {holder ? t("location.holder", { name: seededName(holder) }) : t("location.noHolder")}
          </p>
          {holder ? (
            <Button type="button" variant="outline" size="sm" loading={save.isPending} onClick={() => change(holder.id)}>
              {t("location.shipFromHolder", { name: seededName(holder) })}
            </Button>
          ) : null}
        </div>
      ) : null}
    </>
  );
}
