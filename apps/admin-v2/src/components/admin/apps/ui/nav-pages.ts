// Active apps' pages in the navigation. Every page of the dashboard loads this
// with its frame, so it holds what the frame needs and nothing more.
import { useMemo } from "react";
import { useQuery } from "@tanstack/react-query";
import { useLocale, type Locale } from "~/i18n";
import { appSurfacesQueryOptions, type AppAdminSurfaces } from "~/lib/api-query-options/apps";
import { APP_SCREEN_PATH } from "@scalius/shared/scanner-auth";
import { localizedSurfaces } from "../app-text";

/** Whether anything apps add is theirs to see: they view every app (`apps.view`), or hold a permission of one (`app:…`). */
export function opensApps({ isSuperAdmin, permissions }: { isSuperAdmin: boolean; permissions: Iterable<string> }): boolean {
  return isSuperAdmin || [...permissions].some((permission) => /^app(s\.view$|:)/.test(permission));
}

/** The dashboard path of one app page. */
export function appPagePath(pluginId: string, pageId: string): string {
  return `/admin/apps/${encodeURIComponent(pluginId)}/pages/${encodeURIComponent(pageId)}`;
}

/** The dashboard path of one of an app's full screens: its own document (`isCameraDocumentPath`). */
export function appScreenPath(pluginId: string, screenId: string): string {
  return `${APP_SCREEN_PATH}/${encodeURIComponent(pluginId)}/${encodeURIComponent(screenId)}`;
}

/** One app page or full screen as the navigation lists it. */
export interface AppNavPage {
  placement: AppAdminSurfaces["pages"][number]["placement"];
  title: string;
  to: string;
}

/** Active apps' pages and full screens in the dashboard's language, as every other app surface is. */
export function appNavPages(apps: readonly AppAdminSurfaces[], locale: Locale): AppNavPage[] {
  return apps.map((app) => localizedSurfaces(app, locale)).flatMap((app) => [
    ...app.screens.map((screen) => ({ placement: screen.placement, title: screen.title, to: appScreenPath(app.id, screen.id) })),
    ...app.pages.map((page) => ({ placement: page.placement, title: page.title, to: appPagePath(app.id, page.id) })),
  ]);
}

/** `appNavPages` for the shell, which calls it above the permission context and so decides `canView` itself (`opensApps`). */
export function useAppNavPages(canView: boolean): readonly AppNavPage[] {
  const locale = useLocale();
  const { data } = useQuery({ ...appSurfacesQueryOptions(), enabled: canView });
  return useMemo(() => (canView && data ? appNavPages(data, locale) : []), [canView, data, locale]);
}
