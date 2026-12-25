import { useQuery } from "@tanstack/react-query";
import { useHasPermission } from "~/contexts/PermissionContext";
import { useLocale } from "~/i18n";
import { ADMIN_PERMISSIONS } from "~/lib/admin-permissions";
import { appsQueryOptions } from "~/lib/api-query-options/apps";
import { localizedApp } from "../apps/app-text";

/**
 * The installed app that loads a country's delivery places, by what its
 * manifest says (`features[].deliveryPlaces`): the one doing it first. Null
 * when none does, while it is unknown, and for staff who can't see apps.
 */
export function usePlacesApp(country: string): { id: string; name: string; feature: string; on: boolean } | null {
  const locale = useLocale();
  const canSeeApps = useHasPermission(ADMIN_PERMISSIONS.APPS_VIEW);
  const { data } = useQuery({ ...appsQueryOptions(), enabled: canSeeApps });
  const found = (data?.apps ?? []).flatMap((app) => app.deliveryPlaces
    .filter((places) => places.countries.includes(country))
    .map((places) => ({ id: app.id, name: localizedApp(app, locale).name, feature: places.feature, on: places.on && app.status === "active" })));
  return found.find((app) => app.on) ?? found[0] ?? null;
}
