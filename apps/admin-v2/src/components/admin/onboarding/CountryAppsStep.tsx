// After store setup chose a country: the apps made for it (`countries` in
// their manifest, whoever made them) in one step, as Shopify offers a
// region's apps during setup.
// - Installed: Activate, through the same consent dialog as the Apps page.
// - Active: its features to choose from, those the app recommends ticked, one
//   review of what the ticked ones may do, then where to enter their keys.
// - Not in this store's code yet: the operator's command, as the Apps page
//   shows it.
// A Bangladesh store also sees its starting delivery charges
// (BangladeshDeliveryCharges: Inside and Outside Dhaka) once an app is on.
import { Suspense, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import { usePermissions } from "~/contexts/PermissionContext";
import { useLocale, useMessages } from "~/i18n";
import { storeSetupMessages } from "~/i18n/store-setup";
import { ADMIN_PERMISSIONS } from "~/lib/admin-permissions";
import { appQueryOptions, appsQueryOptions, type AppListing, type AppSummary } from "~/lib/api-query-options/apps";
import { countryName } from "~/lib/country-name";
import { PLACE_ADDRESS_COUNTRY } from "@scalius/shared/places";
import { lazy } from "~/lib/lazy";
import { useOpenedOnce } from "~/hooks/use-opened-once";
import { localizedAppDetail } from "../apps/app-detail-text";
import { localizedApp } from "../apps/app-text";
import { FeatureChecklist } from "../apps/FeatureChecklist";
import { AppIcon } from "../apps/AppIcon";
import { BangladeshDeliveryCharges } from "./BangladeshDeliveryCharges";

/** What the app may do, asked before it is turned on: loads with the first Activate. */
const ActivateAppDialog = lazy(() => import("../apps/AppDialogs").then((module) => ({ default: module.ActivateAppDialog })));

const isOn = (app: AppSummary) => app.status === "active" && !app.needsApproval;

/** The apps made for a country: installed ones and those a deploy adds. An app for every country is none country's own. */
export function appsOfCountry(list: { apps: AppSummary[]; available: AppListing[] } | undefined, country: string) {
  return {
    installed: list?.apps.filter((app) => app.countries?.includes(country)) ?? [],
    available: list?.available.filter((app) => app.countries?.includes(country)) ?? [],
  };
}

function AppHeading({ app }: { app: AppSummary | AppListing }) {
  const text = localizedApp(app, useLocale());
  return (
    <header className="flex items-center gap-3">
      <AppIcon src={app.icon} size="lg" />
      <div className="flex min-w-0 flex-col gap-0.5">
        <h2 className="text-heading-md font-semibold">{text.name}</h2>
        <p className="text-body text-muted-foreground">{text.description}</p>
      </div>
    </header>
  );
}

function InstalledApp({ app }: { app: AppSummary }) {
  const t = useMessages(storeSetupMessages);
  const locale = useLocale();
  const { hasPermission, isSuperAdmin } = usePermissions();
  const detail = useQuery({ ...appQueryOptions(app.id), enabled: isSuperAdmin || hasPermission(ADMIN_PERMISSIONS.APPS_MANAGE) });
  const [activating, setActivating] = useState(false);
  const dialogUsed = useOpenedOnce(activating);
  const name = localizedApp(app, locale).name;
  return (
    <section className="flex flex-col gap-3" aria-label={name}>
      <AppHeading app={app} />
      {isOn(app) ? (
        <>
          <Badge variant="success" className="self-start">{t("countryAppActive")}</Badge>
          {app.featureCount.total > 0 ? <p className="text-body">{t(isSuperAdmin ? "countryAppChoose" : "countryAppAskFeatures")}</p> : null}
          {detail.data ? <FeatureChecklist app={localizedAppDetail(detail.data, locale)} canTurnOn={isSuperAdmin && detail.data.runtimeAvailable} /> : null}
          <Link className="self-start text-link hover:underline" to="/admin/apps/$pluginId" params={{ pluginId: app.id }}>{t("countryAppKeys", { app: name })}</Link>
        </>
      ) : (
        <>
          <p className="text-body">{t("countryAppActivateBody")}</p>
          {isSuperAdmin ? (
            <Button type="button" className="self-start" loading={detail.isPending} disabled={!detail.data} onClick={() => setActivating(true)}>
              {t("countryAppActivate", { app: name })}
            </Button>
          ) : (
            <p className="text-body text-muted-foreground">{t("countryAppAsk", { app: name })}</p>
          )}
          {dialogUsed && detail.data ? <Suspense fallback={null}><ActivateAppDialog app={detail.data} open={activating} onOpenChange={setActivating} /></Suspense> : null}
        </>
      )}
    </section>
  );
}

export function CountryAppsStep({ country, last, onDone }: { country: string; /** Home comes next, not one more question. */ last: boolean; onDone: () => void }) {
  const t = useMessages(storeSetupMessages);
  const { data } = useQuery(appsQueryOptions());
  const { installed, available } = appsOfCountry(data, country);
  const on = installed.some(isOn);
  const placesOn = installed.some((app) => isOn(app) && app.deliveryPlaces.some((places) => places.on && places.countries.includes(country)));
  return (
    <section className="flex flex-col gap-6" aria-labelledby="country-apps-title">
      <header className="flex flex-col gap-0.5">
        <h1 id="country-apps-title" className="text-heading-lg font-semibold">{t("countryAppsTitle", { country: countryName(country) })}</h1>
        <p className="text-body text-muted-foreground">{t("countryAppsDescription")}</p>
      </header>
      {installed.map((app) => <InstalledApp key={app.id} app={app} />)}
      {available.map((app) => (
        <section key={app.id} className="flex flex-col gap-3" aria-label={app.name}>
          <AppHeading app={app} />
          <p className="text-body">{t("countryAppInstallBody")}</p>
          <pre className="overflow-x-auto rounded-lg bg-muted px-3 py-2"><code>{app.installCommand}</code></pre>
        </section>
      ))}
      {country === PLACE_ADDRESS_COUNTRY && on ? <BangladeshDeliveryCharges placesOn={placesOn} /> : null}
      <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
        <Button type="button" variant={on ? "default" : "ghost"} onClick={onDone}>
          {on ? t(last ? "countryAppsDone" : "submit") : t("skip")}
        </Button>
      </div>
    </section>
  );
}
