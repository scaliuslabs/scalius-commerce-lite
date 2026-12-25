// The Bangladesh step's delivery charges: what a buyer pays at checkout,
// shown before anything is added, so a new store in Bangladesh can take a
// cash-on-delivery order as soon as setup ends. The merchant sees the
// starting charges (Inside Dhaka, Outside Dhaka: DELIVERY_ZONE_TEMPLATE_FEES),
// may change them here, and adds them with one click: the same template
// Settings → Shipping offers, through the same operation, written in the
// store's language. Inside Dhaka is the Dhaka city of the Bangladesh places,
// so the button waits until the places feature has loaded them (the first
// cities and thanas arrive within seconds of turning it on). A store that
// has zones already sees what it charges and where to change it.
import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { putApiV1AdminSettingsShippingMethodsTemplate } from "@scalius/api-client/sdk";
import { DELIVERY_ZONE_TEMPLATE_FEES } from "@scalius/shared/delivery-zone-templates";
import { Button } from "~/components/ui/button";
import { Field } from "~/components/ui/field";
import { Input } from "~/components/ui/input";
import { MoneyInput } from "~/components/admin/shared/MoneyInput";
import { useHasPermission } from "~/contexts/PermissionContext";
import { useCurrency } from "~/hooks/use-currency";
import { formatNumber, useMessages } from "~/i18n";
import { storeSetupMessages } from "~/i18n/store-setup";
import { ADMIN_PERMISSIONS } from "~/lib/admin-permissions";
import { apiData } from "~/lib/api";
import { areaCountsQuery } from "~/lib/api-query-options/settings-screens";
import { deliveryZonesQuery } from "~/lib/api-query-options/shipping";
import { queryKeys } from "~/lib/query-keys";
import { toast } from "~/lib/toast";
import { useCommand } from "~/lib/use-command";

const STARTING = DELIVERY_ZONE_TEMPLATE_FEES.dhaka_two_zone;

export function BangladeshDeliveryCharges({ placesOn }: { placesOn: boolean }) {
  const t = useMessages(storeSetupMessages);
  const queryClient = useQueryClient();
  const { code, fmtMinor } = useCurrency();
  const canView = useHasPermission(ADMIN_PERMISSIONS.SETTINGS_SHIPPING_METHODS_VIEW);
  const canEdit = useHasPermission(ADMIN_PERMISSIONS.SETTINGS_SHIPPING_METHODS_EDIT);
  const canSeePlaces = useHasPermission(ADMIN_PERMISSIONS.SETTINGS_DELIVERY_LOCATIONS_VIEW);
  const zones = useQuery({ ...deliveryZonesQuery, enabled: canView });
  const empty = zones.data?.zones.length === 0;
  // While the places load, their counts are read again every few seconds.
  const counts = useQuery({
    ...areaCountsQuery,
    enabled: canSeePlaces && placesOn && empty,
    refetchInterval: (query) => ((query.state.data?.zones ?? 0) > 0 ? false : 3_000),
  });
  // Staff who can't read places can still try: the template refuses without the Dhaka city and says so.
  const placesReady = !canSeePlaces || ((counts.data?.cities ?? 0) > 0 && (counts.data?.zones ?? 0) > 0);
  const [inside, setInside] = useState<number | null>(STARTING.inside);
  const [outside, setOutside] = useState<number | null>(STARTING.outside);
  const [times, setTimes] = useState({ inside: "", outside: "" });
  const [failure, setFailure] = useState<string | null>(null);
  const valid = [inside, outside].every((value) => value !== null && Number.isFinite(value) && value >= 0);

  const add = useCommand({
    mutationFn: () => apiData(putApiV1AdminSettingsShippingMethodsTemplate({
      // No language: the zone names are the storefront's, in the store's default language.
      body: { template: "dhaka_two_zone", fees: { inside: inside!, outside: outside! }, deliveryTimes: times },
    })),
    onSuccess: async () => {
      setFailure(null);
      toast.success(t("bdChargesAdded"));
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: queryKeys.settings.shippingMethods() }),
        queryClient.invalidateQueries({ queryKey: queryKeys.settings.checkoutReadiness() }),
        queryClient.invalidateQueries({ queryKey: queryKeys.dashboard.setupGuide() }),
      ]);
    },
    onError: async (error) => {
      setFailure(error instanceof Error && error.message ? error.message : t("bdChargesFailed"));
      await queryClient.invalidateQueries({ queryKey: queryKeys.settings.shippingMethods() });
    },
  });

  if (!canView || !zones.data) return null;

  if (!empty) {
    const rates = zones.data.zones.flatMap((zone) => zone.rates.filter((rate) => rate.isActive))
      .map((rate) => `${rate.name} ${rate.feeMinor === 0 ? t("bdChargesFree") : fmtMinor(rate.feeMinor)}`);
    return (
      <section className="flex flex-col gap-1" aria-labelledby="bd-charges-title">
        <h2 id="bd-charges-title" className="text-heading-sm font-semibold">{t("bdChargesTitle")}</h2>
        <p className="text-body">{rates.length > 0 ? t("bdChargesSet", { rates: rates.join(" · ") }) : t("bdChargesNoneActive")}</p>
        <Link className="self-start text-body text-link hover:underline" to="/admin/settings/shipping">{t("bdChargesChange")}</Link>
      </section>
    );
  }

  const waiting = !placesOn ? t("bdChargesNeedPlaces") : placesReady ? null : t("bdChargesLoadingPlaces", {
    count: formatNumber((counts.data?.cities ?? 0) + (counts.data?.zones ?? 0) + (counts.data?.areas ?? 0)),
  });
  return (
    <section className="flex flex-col gap-3" aria-labelledby="bd-charges-title">
      <div className="flex flex-col gap-1">
        <h2 id="bd-charges-title" className="text-heading-sm font-semibold">{t("bdChargesTitle")}</h2>
        <p className="text-body text-muted-foreground">{t("bdChargesBody")}</p>
      </div>
      <div className="grid gap-3 sm:grid-cols-2">
        <Field id="bd-charge-inside" label={t("bdChargesInside")} help={t("bdChargesInsideHelp")}>
          <MoneyInput id="bd-charge-inside" currencyCode={code} value={inside} disabled={!canEdit} onValueChange={setInside} />
        </Field>
        <Field id="bd-charge-outside" label={t("bdChargesOutside")} help={t("bdChargesOutsideHelp")}>
          <MoneyInput id="bd-charge-outside" currencyCode={code} value={outside} disabled={!canEdit} onValueChange={setOutside} />
        </Field>
        {(["inside", "outside"] as const).map((zone) => (
          <Field key={zone} id={`bd-time-${zone}`} label={t(zone === "inside" ? "bdTimeInside" : "bdTimeOutside")} help={t("bdTimeHelp")}>
            <Input
              id={`bd-time-${zone}`}
              value={times[zone]}
              maxLength={120}
              placeholder={t("bdTimePlaceholder")}
              disabled={!canEdit}
              onChange={(event) => { const time = event.target.value; setTimes((current) => ({ ...current, [zone]: time })); }}
            />
          </Field>
        ))}
      </div>
      {failure ? <p role="alert" className="text-body text-destructive">{failure}</p> : null}
      {waiting ? <p className="text-body text-muted-foreground" aria-live="polite">{waiting}</p> : null}
      {canEdit ? (
        <Button type="button" className="self-start" loading={add.isPending} disabled={!valid || !placesOn || !placesReady} onClick={() => add.mutate()}>
          {t("bdChargesAdd")}
        </Button>
      ) : (
        <p className="text-body text-muted-foreground">{t("bdChargesAskEditor")}</p>
      )}
    </section>
  );
}
