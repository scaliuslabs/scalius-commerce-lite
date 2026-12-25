// What a store delivering in Bangladesh still needs when its zone is set but
// buyers can't order: Bangladesh's City/Thana/Area places, which a buyer
// there picks at checkout (no thana, no address, no order: the storefront
// says "This store isn't delivering yet"). The one-click fix turns on the
// Bangladesh pack (it asks for nothing by itself) and its Bangladesh places
// feature, whose turning on starts the pack's background load, in one
// consent. While it loads, the notice counts the places so far and links the
// pack's places page (the load's progress bar); once a thana exists it
// refreshes the setup guide and readiness, and every host drops it. Shown on
// the shipping zones card, in the zone editor and in Home's setup guide.
import { lazy, Suspense, useEffect, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { MapPin } from "lucide-react";
import { Alert, AlertDescription, AlertTitle } from "~/components/ui/alert";
import { Button } from "~/components/ui/button";
import { usePermissions } from "~/contexts/PermissionContext";
import { useMessages } from "~/i18n";
import { bangladeshPlacesMessages } from "~/i18n/settings-shipping";
import { ADMIN_PERMISSIONS } from "~/lib/admin-permissions";
import { appQueryOptions } from "~/lib/api-query-options/apps";
import { areaCountsQuery } from "~/lib/api-query-options/settings-screens";
import { BANGLADESH_PACK_ID, BANGLADESH_PLACES_FEATURE } from "~/lib/bangladesh-pack";
import { queryKeys } from "~/lib/query-keys";

// The consent brings the app screens' code (what the feature may use): it loads with the press.
const BangladeshPlacesDialog = lazy(() => import("./BangladeshPlacesDialog").then((module) => ({ default: module.BangladeshPlacesDialog })));

/** The pack's page that shows the places and their load's progress. */
const BANGLADESH_PLACES_PAGE = "places";

/**
 * Whether buyers in Bangladesh can choose an address: some thana exists.
 * Null while unknown (no permission to read places, or still loading).
 */
export function useBangladeshPlacesMissing(): boolean | null {
  const { hasPermission } = usePermissions();
  const canView = hasPermission(ADMIN_PERMISSIONS.SETTINGS_DELIVERY_LOCATIONS_VIEW);
  const counts = useQuery({ ...areaCountsQuery, enabled: canView });
  if (!counts.data) return null;
  return counts.data.zones === 0;
}

export function BangladeshPlacesNotice({ className }: { className?: string }) {
  const t = useMessages(bangladeshPlacesMessages);
  const queryClient = useQueryClient();
  const { hasPermission, isSuperAdmin } = usePermissions();
  const canSeeApps = hasPermission(ADMIN_PERMISSIONS.APPS_VIEW);
  const canEditPlaces = hasPermission(ADMIN_PERMISSIONS.SETTINGS_DELIVERY_LOCATIONS_EDIT);
  const pack = useQuery({ ...appQueryOptions(BANGLADESH_PACK_ID), enabled: canSeeApps, retry: false });
  const [confirming, setConfirming] = useState(false);
  const [asked, setAsked] = useState(false);
  const places = pack.data?.features.find((feature) => feature.id === BANGLADESH_PLACES_FEATURE) ?? null;
  // Turned on already: the pack's load job is under way (its hourly job restarts one that stopped).
  const loading = pack.data?.status === "active" && places?.enabled === true;
  const counts = useQuery({ ...areaCountsQuery, enabled: loading, refetchInterval: loading ? 5_000 : false });
  const loaded = counts.data ? counts.data.cities + counts.data.zones + counts.data.areas : 0;
  const addressable = loading && (counts.data?.zones ?? 0) > 0;
  useEffect(() => {
    // Buyers can choose a thana: the facts that showed this notice are stale.
    if (!addressable) return;
    void queryClient.invalidateQueries({ queryKey: queryKeys.dashboard.setupGuide() });
    void queryClient.invalidateQueries({ queryKey: queryKeys.settings.checkoutReadiness() });
  }, [addressable, queryClient]);
  const canLoad = isSuperAdmin && Boolean(pack.data?.runtimeAvailable) && places !== null && !loading;

  return (
    <Alert variant="warning" className={className} data-bangladesh-places-notice>
      <MapPin aria-hidden="true" />
      <AlertTitle>{t("title")}</AlertTitle>
      <AlertDescription>
        <p>{loading ? (loaded > 0 ? t("loadingCount", { count: loaded }) : t("loading")) : t("body")}</p>
        <div className="flex flex-wrap items-center gap-x-3 gap-y-2 pt-2">
          {canLoad ? (
            <Button type="button" size="sm" onClick={() => { setAsked(true); setConfirming(true); }}>{t("load")}</Button>
          ) : pack.data && !isSuperAdmin && !loading ? (
            <span>{t("askOwner")}</span>
          ) : null}
          {loading && canSeeApps ? (
            <Link to="/admin/apps/$pluginId/pages/$pageId" params={{ pluginId: BANGLADESH_PACK_ID, pageId: BANGLADESH_PLACES_PAGE }} className="text-link hover:underline">{t("progress")}</Link>
          ) : pack.data && !canLoad && isSuperAdmin ? (
            <Link to="/admin/apps/$pluginId" params={{ pluginId: BANGLADESH_PACK_ID }} className="text-link hover:underline">{t("openPack")}</Link>
          ) : null}
          {canEditPlaces && !loading ? (
            <Link to="/admin/settings/shipping/areas" className="text-link hover:underline">{t("importOwn")}</Link>
          ) : null}
        </div>
      </AlertDescription>
      {asked && pack.data && places ? (
        <Suspense fallback={null}><BangladeshPlacesDialog app={pack.data} feature={places} open={confirming} onOpenChange={setConfirming} /></Suspense>
      ) : null}
    </Alert>
  );
}
