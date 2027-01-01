// Settings › Sales channels (docs/MARKETS-DESIGN.md D6), Shopify's "Apps and
// sales channels": the online store, Google, Facebook and Instagram, AI
// agents and each app's channel, with its status and the products published
// to it. Manage opens one channel: switch it on or off (not the online store;
// an app's follows the app) and, in a store with more than one location,
// choose the locations whose stock it sells.
import { seededName } from "~/lib/seeded-names";
import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { toast } from "~/lib/toast";
import { StatusBadge } from "~/components/admin/resource/StatusBadge";
import { Alert, AlertDescription } from "~/components/ui/alert";
import { Button } from "~/components/ui/button";
import { Checkbox } from "~/components/ui/checkbox";
import { ChoiceField } from "~/components/ui/field";
import { standaloneLinkTarget } from "~/components/ui/link";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "~/components/ui/dialog";
import { useHasPermission } from "~/contexts/PermissionContext";
import { formatNumber, hasMessage, translate, useMessages } from "~/i18n";
import { salesChannelsMessages, type SalesChannelsMessageKey } from "~/i18n/sales-channels";
import { ADMIN_PERMISSIONS } from "~/lib/admin-permissions";
import { readAdminApiError } from "~/lib/admin-api-error";
import { getServerFnError } from "~/lib/api-helpers";
import { inventoryLocationsQueryOptions, type InventoryLocation } from "~/lib/api-query-options/inventory-locations";
import {
  salesChannelName,
  salesChannelsQueryOptions,
  useUpdateSalesChannel,
  type SalesChannel,
} from "~/lib/api-query-options/sales-channels";
import { SettingsCard, SettingsCardLoading } from "../SettingsPage";
import { SettingsLoadFailure } from "../SettingsLoadFailure";

const ONLINE_STORE = "sc_online_store";
/** Sold through a product feed the merchant registers there: the store can't tell whether they did, so it never says the channel itself is on. */
const isFeed = (channel: Pick<SalesChannel, "kind">) => channel.kind === "catalog_feed";

/** One line about a channel: what it is, or the app that added it. */
function salesChannelAbout(channel: Pick<SalesChannel, "id" | "pluginId">): string {
  const key = `about.${channel.id}` as SalesChannelsMessageKey;
  if (hasMessage(salesChannelsMessages, key)) return translate(salesChannelsMessages, key);
  return translate(salesChannelsMessages, "about.app", { app: channel.pluginId ?? "" });
}

export function SalesChannelsSettings() {
  const t = useMessages(salesChannelsMessages);
  const canEdit = useHasPermission(ADMIN_PERMISSIONS.SETTINGS_GENERAL_EDIT);
  const channels = useQuery(salesChannelsQueryOptions());
  // Archived locations too: a channel may still name one.
  const locations = useQuery(inventoryLocationsQueryOptions(true));
  const [managing, setManaging] = useState<SalesChannel | null>(null);

  if (channels.isError) return <SettingsLoadFailure title={t("loadFailed")} onRetry={channels.refetch} />;
  if (!channels.data) return <SettingsCardLoading />;
  const allLocations = locations.data ?? [];
  const activeLocations = allLocations.filter((location) => location.status === "active");

  // One location means no choice to make: the locations stay out of sight,
  // unless a channel sells from no active location (a store whose only linked
  // location was archived before archiving refused it): then its repair shows.
  const choosesLocations = activeLocations.length > 1;
  const sellsFromNowhere = (channel: SalesChannel) => locations.data !== undefined
    && !channel.locationIds.some((id) => activeLocations.some((location) => location.id === id));
  const locationSummary = (channel: SalesChannel) => {
    if (!locations.data || !choosesLocations || sellsFromNowhere(channel)) return null;
    const linked = activeLocations.filter((location) => channel.locationIds.includes(location.id)).length;
    return linked === activeLocations.length
      ? t("allLocations")
      : t("someLocations", { count: linked, total: formatNumber(activeLocations.length) });
  };

  return (
    <>
      <SettingsCard
        id="salesChannels"
        title={t("title")}
        description={t("description")}
        rows={
          <>
          {locations.isError ? (
            // Without the locations, neither the summary nor a repair can be shown: say so.
            <Alert variant="warning" className="m-4">
              <AlertDescription>
                <span className="flex flex-wrap items-center gap-3">
                  <span className="min-w-0 flex-1">{t("locationsLoadFailed")}</span>
                  <Button type="button" variant="outline" size="sm" onClick={() => void locations.refetch()}>{t("retry")}</Button>
                </span>
              </AlertDescription>
            </Alert>
          ) : null}
          <ul>
            {channels.data.map((channel) => (
              <li key={channel.id} className="flex flex-wrap items-start gap-3 border-b border-border px-4 py-3 last:border-b-0">
                <div className="min-w-0 flex-1 space-y-0.5">
                  <p className="flex flex-wrap items-center gap-2">
                    <span className="break-words text-body font-medium">{salesChannelName(channel)}</span>
                    <StatusBadge status={channel.status === "active" ? "active" : "inactive"}>
                      {channel.status === "active" ? t(isFeed(channel) ? "feedOn" : "on") : t("off")}
                    </StatusBadge>
                  </p>
                  <p className="break-words text-body text-muted-foreground">
                    {salesChannelAbout(channel)}
                    {isFeed(channel) && channel.status === "active" ? (
                      <> <Link to="/admin/online-store/preferences" className="text-link hover:underline">{t("feedLink")}</Link></>
                    ) : null}
                  </p>
                  <p className="text-body text-muted-foreground tabular-nums">
                    <Link
                      to="/admin/products"
                      search={{ channel: channel.id } as never}
                      className={`${standaloneLinkTarget} text-foreground hover:underline`}
                    >
                      {t("products", { count: channel.publishedProducts })}
                    </Link>
                    {locationSummary(channel) ? <> · {locationSummary(channel)}</> : null}
                  </p>
                  {sellsFromNowhere(channel) ? (
                    <p className="text-body text-destructive">{t("noActiveLocation")}</p>
                  ) : null}
                </div>
                {canEdit && (choosesLocations || sellsFromNowhere(channel) || channel.id !== ONLINE_STORE) ? (
                  <Button type="button" variant="outline" size="sm" onClick={() => setManaging(channel)}>
                    {t("manage")}
                  </Button>
                ) : null}
              </li>
            ))}
          </ul>
          </>
        }
      />
      {managing ? (
        <ManageChannelDialog
          key={managing.id}
          channel={managing}
          locations={allLocations}
          choosesLocations={choosesLocations || sellsFromNowhere(managing)}
          onClose={() => setManaging(null)}
        />
      ) : null}
    </>
  );
}

function ManageChannelDialog({ channel, locations, choosesLocations: storeChooses, onClose }: {
  channel: SalesChannel;
  locations: InventoryLocation[];
  choosesLocations: boolean;
  onClose: () => void;
}) {
  const t = useMessages(salesChannelsMessages);
  const update = useUpdateSalesChannel();
  const queryClient = useQueryClient();
  const [active, setActive] = useState(channel.status === "active");
  const [locationIds, setLocationIds] = useState<string[]>(channel.locationIds);
  const [error, setError] = useState<string | null>(null);
  const statusLocked = channel.id === ONLINE_STORE
    ? t("statusLockedStore")
    : channel.kind === "app" ? t("statusLockedApp") : null;
  // Archived locations show only while the channel or this draft still names one.
  const shown = locations.filter((location) => location.status === "active" || channel.locationIds.includes(location.id) || locationIds.includes(location.id));
  const name = salesChannelName(channel);
  // A choice archived since it was ticked keeps the locations on screen, so it can be unticked.
  const choosesLocations = storeChooses || shown.some((location) => location.status !== "active" && locationIds.includes(location.id));

  const save = () => {
    if (choosesLocations && !locationIds.some((id) => shown.find((location) => location.id === id)?.status === "active")) {
      setError(t("locationsRequired"));
      return;
    }
    const statusChanged = (channel.status === "active") !== active;
    const sameLocations = [...locationIds].sort().join() === [...channel.locationIds].sort().join();
    if (!statusChanged && sameLocations) {
      onClose();
      return;
    }
    update.mutate({
      id: channel.id,
      body: {
        ...(statusChanged && !statusLocked ? { status: active ? "active" as const : "inactive" as const } : {}),
        ...(sameLocations ? {} : { locationIds }),
      },
    }, {
      onSuccess: () => {
        toast.success(t("saved"));
        onClose();
      },
      onError: (failure) => {
        // A chosen location was archived while the dialog was open: show it as archived and say so.
        if ((readAdminApiError(failure)?.details as { reason?: unknown } | undefined)?.reason === "location_archived") {
          void queryClient.invalidateQueries({ queryKey: inventoryLocationsQueryOptions(true).queryKey });
          setError(t("locationArchivedMeanwhile"));
          return;
        }
        setError(getServerFnError(failure, t("saveFailed")));
      },
    });
  };

  return (
    <Dialog open onOpenChange={update.guardClose((open) => { if (!open) onClose(); })}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{t("manageTitle", { name })}</DialogTitle>
          <DialogDescription>{salesChannelAbout(channel)}</DialogDescription>
        </DialogHeader>
        <div className="space-y-5">
          <section className="space-y-2">
            <h3 className="text-body font-medium">{t("status")}</h3>
            <ChoiceField
              id="sales-channel-active"
              label={t("statusOn")}
              help={statusLocked ?? t("statusOnHelp")}
              control={
                <Checkbox
                  id="sales-channel-active"
                  checked={active}
                  disabled={statusLocked !== null || update.isPending}
                  aria-describedby="sales-channel-active-help"
                  onCheckedChange={(checked) => setActive(checked === true)}
                />
              }
            />
          </section>
          {choosesLocations ? (
          <section className="space-y-2">
            <h3 className="text-body font-medium">{t("locations")}</h3>
            <p className="text-body text-muted-foreground">{t("locationsHelp")}</p>
            {shown.length === 0 ? <p className="text-body text-muted-foreground">{t("noLocations")}</p> : (
              <ul className="space-y-2">
                {shown.map((location) => (
                  <li key={location.id}>
                    <label className="flex items-start gap-3 text-body">
                      <Checkbox
                        checked={locationIds.includes(location.id)}
                        disabled={update.isPending}
                        onCheckedChange={(checked) => {
                          setError(null);
                          setLocationIds((current) => checked === true
                            ? [...new Set([...current, location.id])]
                            : current.filter((entry) => entry !== location.id));
                        }}
                        firstLine
                      />
                      <span className="min-w-0 break-words">
                        {seededName(location)}
                        {location.status === "archived" ? <span className="text-muted-foreground"> · {t("locationArchived")}</span> : null}
                      </span>
                    </label>
                  </li>
                ))}
              </ul>
            )}
            {error ? <p role="alert" className="text-body text-destructive">{error}</p> : null}
          </section>
          ) : error ? <p role="alert" className="text-body text-destructive">{error}</p> : null}
        </div>
        <DialogFooter>
          <Button type="button" variant="outline" disabled={update.isPending} onClick={onClose}>{t("cancel")}</Button>
          <Button type="button" loading={update.isPending} onClick={save}>{t("save")}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
