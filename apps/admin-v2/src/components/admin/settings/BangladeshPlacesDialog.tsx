import { useQueryClient } from "@tanstack/react-query";
import { toast } from "~/lib/toast";
import { Button } from "~/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "~/components/ui/dialog";
import { useLocale, useMessages } from "~/i18n";
import { bangladeshPlacesMessages } from "~/i18n/settings-shipping";
import { activateApp, enableAppFeature } from "~/lib/api-mutations/apps";
import type { AppDetail } from "~/lib/api-query-options/apps";
import { queryKeys } from "~/lib/query-keys";
import { useCommand } from "~/lib/use-command";
import { ActivationConsent } from "../apps/AppDialogs";
import { FeatureAccess, hasFeatureAccess } from "../apps/AppFeatures";
import { localizedAppDetail } from "../apps/app-detail-text";

/** Turns the app on when it is off, then its places feature: one consent, the places load with it. */
async function loadBangladeshPlaces(app: AppDetail, featureId: string): Promise<{ app: AppDetail; hookError: string | null }> {
  let current = app;
  if (current.status !== "active") current = (await activateApp(current)).app;
  const feature = current.features.find((entry) => entry.id === featureId);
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
  const words = localizedAppDetail(app, useLocale());
  const names = { app: words.name, feature: words.features.find((entry) => entry.id === feature.id)?.name ?? feature.name };
  const close = () => onOpenChange(false);
  const load = useCommand({
    mutationFn: () => loadBangladeshPlaces(app, feature.id),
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
      void queryClient.invalidateQueries({ queryKey: queryKeys.apps.detail(app.id) });
      toast.error(t("failed", names));
    },
  });
  return (
    <Dialog open={open} onOpenChange={load.guardClose((next) => { if (!next) close(); })}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{t("dialogTitle")}</DialogTitle>
          <DialogDescription>{t("dialogBody", names)}</DialogDescription>
        </DialogHeader>
        {app.status !== "active" ? (
          <>
            <p className="text-body text-muted-foreground">{t("dialogActivate", names)}</p>
            <ActivationConsent app={words} />
          </>
        ) : null}
        {hasFeatureAccess(feature) ? <FeatureAccess feature={feature} /> : null}
        <DialogFooter>
          <Button type="button" variant="outline" disabled={load.isPending} onClick={close}>{t("cancel")}</Button>
          <Button type="button" loading={load.isPending} onClick={() => load.mutate()}>{t("confirm")}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
