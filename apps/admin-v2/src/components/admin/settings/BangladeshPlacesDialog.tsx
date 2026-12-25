import { useQueryClient } from "@tanstack/react-query";
import { toast } from "~/lib/toast";
import { Button } from "~/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "~/components/ui/dialog";
import { useMessages } from "~/i18n";
import { bangladeshPlacesMessages } from "~/i18n/settings-shipping";
import { activateApp, enableAppFeature } from "~/lib/api-mutations/apps";
import type { AppDetail } from "~/lib/api-query-options/apps";
import { BANGLADESH_PACK_ID, BANGLADESH_PLACES_FEATURE } from "~/lib/bangladesh-pack";
import { queryKeys } from "~/lib/query-keys";
import { useCommand } from "~/lib/use-command";
import { FeatureAccess, hasFeatureAccess } from "../apps/AppFeatures";

/** Turns the pack on when it is off, then its places feature: one consent, the places load with it. */
async function loadBangladeshPlaces(app: AppDetail): Promise<{ app: AppDetail; hookError: string | null }> {
  let current = app;
  if (current.status !== "active") current = (await activateApp(current)).app;
  const feature = current.features.find((entry) => entry.id === BANGLADESH_PLACES_FEATURE);
  if (!feature) throw new Error("places feature missing");
  if (feature.enabled) return { app: current, hookError: null };
  const enabled = await enableAppFeature(current, feature);
  return { app: enabled.app, hookError: enabled.hookError ?? null };
}

/** What turning the places on means, and the one press that does it. */
export function BangladeshPlacesDialog({ app, feature, open, onOpenChange }: {
  app: AppDetail;
  feature: AppDetail["features"][number];
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const t = useMessages(bangladeshPlacesMessages);
  const queryClient = useQueryClient();
  const close = () => onOpenChange(false);
  const load = useCommand({
    mutationFn: () => loadBangladeshPlaces(app),
    onSuccess: ({ app: loaded, hookError }) => {
      queryClient.setQueryData(queryKeys.apps.detail(loaded.id), loaded);
      void queryClient.invalidateQueries({ queryKey: queryKeys.apps.list() });
      void queryClient.invalidateQueries({ queryKey: queryKeys.apps.surfaces() });
      void queryClient.invalidateQueries({ queryKey: queryKeys.settings.deliveryLocations() });
      void queryClient.invalidateQueries({ queryKey: queryKeys.dashboard.setupGuide() });
      void queryClient.invalidateQueries({ queryKey: queryKeys.settings.checkoutReadiness() });
      close();
      if (hookError) toast.warning(t("partly"), { description: hookError, duration: 10_000 });
      else toast.success(t("started"));
    },
    onError: () => {
      void queryClient.invalidateQueries({ queryKey: queryKeys.apps.detail(BANGLADESH_PACK_ID) });
      toast.error(t("failed"));
    },
  });
  return (
    <Dialog open={open} onOpenChange={load.guardClose((next) => { if (!next) close(); })}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{t("dialogTitle")}</DialogTitle>
          <DialogDescription>{t("dialogBody")}</DialogDescription>
        </DialogHeader>
        {app.status !== "active" ? <p className="text-body text-muted-foreground">{t("dialogActivate")}</p> : null}
        {hasFeatureAccess(feature) ? <FeatureAccess feature={feature} /> : null}
        <DialogFooter>
          <Button type="button" variant="outline" disabled={load.isPending} onClick={close}>{t("cancel")}</Button>
          <Button type="button" loading={load.isPending} onClick={() => load.mutate()}>{t("confirm")}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
