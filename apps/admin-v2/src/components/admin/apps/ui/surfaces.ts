// What active apps add to the dashboard's pages (packages/plugin-sdk/docs/apps.md,
// "Admin surfaces"): cards on resource detail pages, actions on detail pages
// and bulk bars, and widgets on Home. One cached read (`GET
// /api/v1/admin/apps/surfaces`) serves them all, each person what they may
// open, and only for staff who may open an app. Their pages in the navigation,
// which every page shows, are nav-pages.ts. This module stays light (no UI
// schema, no renderer) because every list page imports it.
import { useMemo } from "react";
import { useQuery } from "@tanstack/react-query";
import { usePermissions } from "~/contexts/PermissionContext";
import { useLocale } from "~/i18n";
import { ADMIN_PERMISSIONS } from "~/lib/admin-permissions";
import { holdsAppPermission } from "@scalius/core/auth/rbac/app-rights";
import { localizedSurfaces } from "../app-text";
import { appSurfacesQueryOptions, type AppAdminSurfaces } from "~/lib/api-query-options/apps";
import type { AppRouteMethod } from "~/lib/app-route";
import type { PluginUiResource, PluginUiTarget } from "@scalius/shared/plugins/ui";
import { appPagePath, opensApps } from "./nav-pages";

export type AppSurfaces = AppAdminSurfaces;
export type AppCard = AppSurfaces["cards"][number];
export type AppAction = AppSurfaces["actions"][number];
export type AppWidget = AppSurfaces["widgets"][number];
/** A resource an app attaches cards or actions to. */
export type AppTarget = AppCard["target"];

const NONE: readonly AppSurfaces[] = [];

/** Whether the app declares this admin route with this method (anything else is never called). */
export function isAppRouteDeclared(app: Pick<AppSurfaces, "routes">, route: string, method: AppRouteMethod): boolean {
  return app.routes.some((entry) => entry.name === route && (entry.methods as readonly string[]).includes(method));
}

/**
 * A resource's detail page, for every resource a link can open
 * (`PLUGIN_UI_RESOURCES`): a variant's and a return's routes open their
 * product's and order's page.
 */
export function resourcePath(resource: PluginUiResource, id: string): string {
  const key = encodeURIComponent(id);
  switch (resource) {
    case "product":
      return `/admin/products/${key}/edit`;
    case "order":
      return `/admin/orders/${key}`;
    case "customer":
      return `/admin/customers/${key}/edit`;
    case "category":
      return `/admin/categories/${key}/edit`;
    case "collection":
      return `/admin/collections/${key}/edit`;
    case "brand":
      return `/admin/brands/${key}/edit`;
    case "page":
      return `/admin/pages/${key}/edit`;
    case "variant":
      return `/admin/variants/${key}`;
    case "return":
      return `/admin/returns/${key}`;
    case "conversation":
      return `/admin/inbox/${key}`;
  }
}

/** Where a link from an app goes: a dashboard route, an https site in a new tab, or one of the app's files, which is saved. */
export type AppTargetLocation =
  | { kind: "internal"; to: string; search?: Record<string, string> }
  | { kind: "external"; href: string }
  | { kind: "file"; file: string };

/**
 * Resolves an app's link target (already validated by the UI schema): only
 * this app's own pages and files, Scalius resource pages, or https sites.
 */
export function targetLocation(app: Pick<AppSurfaces, "id">, target: PluginUiTarget): AppTargetLocation | null {
  switch (target.kind) {
    case "app-page":
      return { kind: "internal", to: appPagePath(app.id, target.page), ...(target.query ? { search: { ...target.query } } : {}) };
    case "resource":
      return { kind: "internal", to: resourcePath(target.resource, target.id) };
    case "external":
      // The schema allows only https; checked again because a link must never run script.
      return /^https:\/\//i.test(target.href) ? { kind: "external", href: target.href } : null;
    case "file":
      return { kind: "file", file: target.file };
    default:
      return null;
  }
}

/**
 * Every active app's surfaces, titled in the dashboard's language; empty
 * for staff who open no app, while loading, or when the read failed.
 */
function useAppSurfaces(): readonly AppSurfaces[] {
  const canView = opensApps(usePermissions());
  const locale = useLocale();
  const { data } = useQuery({ ...appSurfacesQueryOptions(), enabled: canView });
  return useMemo(
    () => (canView && data ? data.map((app) => localizedSurfaces(app, locale)) : NONE),
    [canView, data, locale],
  );
}

/**
 * Whether staff may run an app's actions (buttons, forms, detail and bulk
 * actions): they use every app, or hold a permission of this one. Which of
 * them the API answers per route.
 */
export function canUseApp({ hasAllPermissions, permissions }: Pick<ReturnType<typeof usePermissions>, "hasAllPermissions" | "permissions">, pluginId: string): boolean {
  return hasAllPermissions([ADMIN_PERMISSIONS.APPS_VIEW, ADMIN_PERMISSIONS.APPS_USE]) || holdsAppPermission(permissions, pluginId);
}

/** The cards apps show on one resource's detail page, in app order. */
export function useAppCards(target: AppTarget): Array<{ app: AppSurfaces; card: AppCard }> {
  const apps = useAppSurfaces();
  return useMemo(
    () => apps.flatMap((app) => app.cards
      .filter((card) => card.target === target && isAppRouteDeclared(app, card.route, "GET"))
      .map((card) => ({ app, card }))),
    [apps, target],
  );
}

/**
 * The actions staff can run on a resource: `bulk: false` ones on its detail
 * page, `bulk: true` ones on its list's bulk bar (the manifest's "detail page
 * or bulk bar"). None of an app they may only look at.
 */
export function useAppActions(target: AppTarget, bulk: boolean): Array<{ app: AppSurfaces; action: AppAction }> {
  const apps = useAppSurfaces();
  const viewer = usePermissions();
  return useMemo(
    () => apps.filter((app) => canUseApp(viewer, app.id)).flatMap((app) => app.actions
      .filter((action) => action.target === target && action.bulk === bulk && isAppRouteDeclared(app, action.route, "POST"))
      .map((action) => ({ app, action }))),
    [apps, bulk, viewer, target],
  );
}

/** Home widgets of every active app. */
export function useAppWidgets(): Array<{ app: AppSurfaces; widget: AppWidget }> {
  const apps = useAppSurfaces();
  return useMemo(
    () => apps.flatMap((app) => app.widgets
      .filter((widget) => isAppRouteDeclared(app, widget.route, "GET"))
      .map((widget) => ({ app, widget }))),
    [apps],
  );
}
