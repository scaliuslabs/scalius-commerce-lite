// The services installed apps offer for one settings page while their switch is
// off (bKash on Payments, the Bangladesh SMS gateways on SMS): named where the
// merchant looks for them and turned on right there, through the app's own
// consent dialog. Without this a page reads "none" beside a pack that has them.
import { lazy, Suspense, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { toast } from "~/lib/toast";
import { AppIcon } from "~/components/admin/apps/AppIcon";
import { localizedAppDetail } from "~/components/admin/apps/app-detail-text";
import { appProviderSetupPath } from "~/components/admin/apps/app-sections";
import { Button } from "~/components/ui/button";
import { usePermissions } from "~/contexts/PermissionContext";
import { useLocale, useMessages } from "~/i18n";
import { providerLabel } from "~/i18n/provider-copy";
import { appProvidersMessages } from "~/i18n/settings-app-providers";
import { ADMIN_PERMISSIONS } from "~/lib/admin-permissions";
import { appQueryOptions, type AppDetail } from "~/lib/api-query-options/apps";
import { switchedOffServicesQuery, type AppProviderKind, type SwitchedOffService } from "~/lib/api-query-options/settings-screens";
import { useProviderPortAccess } from "~/lib/provider-port-access";
import { queryKeys } from "~/lib/query-keys";

const EnableFeatureDialog = lazy(() => import("~/components/admin/apps/AppFeatures").then((module) => ({ default: module.EnableFeatureDialog })));

export function useSwitchedOffServices(kind: AppProviderKind | "payment"): SwitchedOffService[] {
  const { canView } = useProviderPortAccess(kind);
  return useQuery({ ...switchedOffServicesQuery(kind), enabled: canView }).data ?? [];
}

export function SwitchedOffServices({ kind, onTurnedOn }: {
  kind: AppProviderKind | "payment";
  /** The service the merchant just turned on, for a field that chooses one. */
  onTurnedOn?: (serviceId: string) => void;
}) {
  const t = useMessages(appProvidersMessages);
  const locale = useLocale();
  const queryClient = useQueryClient();
  const services = useSwitchedOffServices(kind);
  const { hasPermission, isSuperAdmin } = usePermissions();
  const canSeeApps = hasPermission(ADMIN_PERMISSIONS.APPS_VIEW);
  const [opening, setOpening] = useState<string | null>(null);
  const [consent, setConsent] = useState<{ app: AppDetail; service: SwitchedOffService } | null>(null);
  const [open, setOpen] = useState(false);
  const feature = consent?.app.features.find((entry) => entry.id === consent.service.featureId);
  const turnOn = async (service: SwitchedOffService) => {
    setOpening(service.id);
    try {
      setConsent({ app: localizedAppDetail(await queryClient.fetchQuery(appQueryOptions(service.pluginId)), locale), service });
      setOpen(true);
    } catch {
      toast.error(t("turnOnFailed", { name: providerLabel(service.name) }));
    } finally {
      setOpening(null);
    }
  };
  if (services.length === 0 && !consent) return null;
  return (
    <>
      {services.length > 0 ? (
        <ul className="divide-y divide-border rounded-lg border" aria-label={t("switchedOffTitle")}>
          {services.map((service) => {
            const name = providerLabel(service.name);
            return (
              <li key={service.id} data-switched-off={service.id} className="flex flex-wrap items-center gap-x-3 gap-y-2 px-3 py-2">
                <AppIcon src={service.icon} size="sm" />
                <div className="min-w-0 flex-1">
                  <p className="text-body font-medium">{name}</p>
                  <p className="text-body text-muted-foreground">{t("switchedOff", { app: providerLabel(service.appName) })}</p>
                </div>
                {isSuperAdmin && service.appActive ? (
                  <Button type="button" variant="outline" size="sm" loading={opening === service.id} aria-label={t("turnOnNamed", { name })} onClick={() => void turnOn(service)}>
                    {t("turnOn")}
                  </Button>
                ) : canSeeApps && isSuperAdmin ? (
                  <Button asChild variant="outline" size="sm"><Link to={appProviderSetupPath(service.id)}>{t("setUp", { name })}</Link></Button>
                ) : (
                  <p className="text-body text-muted-foreground">{t("askOwnerToTurnOn")}</p>
                )}
              </li>
            );
          })}
        </ul>
      ) : null}
      {consent && feature ? (
        <Suspense fallback={null}>
          <EnableFeatureDialog
            app={consent.app}
            feature={feature}
            open={open}
            onOpenChange={setOpen}
            onEnabled={() => {
              // A payment or SMS service is used as soon as it is on (provider-adoption.ts).
              for (const queryKey of [queryKeys.settings.appProviders(kind), queryKeys.settings.paymentMethods(), queryKeys.settings.sms()]) {
                void queryClient.invalidateQueries({ queryKey });
              }
              onTurnedOn?.(consent.service.id);
            }}
          />
        </Suspense>
      ) : null}
    </>
  );
}
