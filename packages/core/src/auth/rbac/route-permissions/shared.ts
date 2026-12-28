// A dashboard route's permission rule, and the rules several routes share.

import { PERMISSIONS } from "../permissions";
import { TRANSLATION_ACTION_PERMISSIONS, TRANSLATION_TYPE_PERMISSIONS } from "../translation-permissions";
import type { PermissionName } from "../types";

export type HttpMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

export interface RoutePermission {
  // Single permission required
  permission?: PermissionName;
  // Any of these permissions is sufficient
  anyOf?: PermissionName[];
  // All of these permissions are required
  allOf?: PermissionName[];
  // Any authenticated user with at least one admin permission is allowed.
  allowAnyAdmin?: boolean;
  /**
   * Also open to whoever holds a permission of this app, or of any app
   * (`true`): only as far as the handler, which asks the app's manifest what
   * that person may open (plugins/staff-in-app.ts, in the API).
   */
  orOfApp?: string | true;
}

/** Every dashboard route's rule by path (`*` is one path parameter) and method; a bare name is that one permission. */
export type RoutePermissionTable = Readonly<Record<string, { readonly [method in HttpMethod]?: PermissionName | RoutePermission }>>;

/**
 * Any staff member or agent connection with at least one permission. Unlike
 * `allowAnyAdmin` (the signed-in person's own account), agent connections with
 * a scoped grant keep these reads.
 */
export const ANY_STAFF: PermissionName[] = Object.values(PERMISSIONS);

/**
 * A fact every staff screen shows money or dates with (the store's currency,
 * its time zone and units), public on the storefront anyway: also for staff
 * whose whole access is an app's.
 */
export const STORE_FACTS_READ: RoutePermission = { anyOf: ANY_STAFF, orOfApp: true };

/** Taking or editing an order. */
const ORDER_FORM: PermissionName[] = [PERMISSIONS.ORDERS_CREATE, PERMISSIONS.ORDERS_EDIT];

/** The store's delivery methods: their settings page, and the order form, which charges one. */
export const DELIVERY_METHODS_READ: RoutePermission = { anyOf: [PERMISSIONS.SETTINGS_SHIPPING_METHODS_VIEW, ...ORDER_FORM] };

/**
 * The store's delivery places: their settings page, and every form that names
 * one (an order's or customer's address, a delivery zone, a tax region).
 */
export const DELIVERY_PLACES_READ: RoutePermission = {
  anyOf: [
    PERMISSIONS.SETTINGS_DELIVERY_LOCATIONS_VIEW,
    PERMISSIONS.SETTINGS_SHIPPING_METHODS_VIEW,
    PERMISSIONS.TAXES_VIEW,
    PERMISSIONS.CUSTOMERS_CREATE,
    PERMISSIONS.CUSTOMERS_EDIT,
    ...ORDER_FORM,
  ],
};

/**
 * Viewing any translatable resource (Translate & adapt opens for each): the
 * handler checks the resource type's own permission or `translations.view`.
 * The store's languages and markets are read with them, since translating
 * names a language and adapting a market.
 */
export const TRANSLATION_VIEW: PermissionName[] = [
  TRANSLATION_ACTION_PERMISSIONS.view,
  ...new Set(Object.values(TRANSLATION_TYPE_PERMISSIONS).map((permissions) => permissions.view)),
];

/**
 * Market writes: the narrow markets permission (an app: write_markets), or
 * settings.general.edit, which includes it.
 */
export const MARKETS_EDIT: RoutePermission = {
  anyOf: [PERMISSIONS.SETTINGS_GENERAL_EDIT, PERMISSIONS.SETTINGS_MARKETS_EDIT],
};

/** Market reads: store settings, or the markets permission (who edits markets reads them). */
export const MARKETS_VIEW: RoutePermission = {
  anyOf: [PERMISSIONS.SETTINGS_GENERAL_VIEW, PERMISSIONS.SETTINGS_MARKETS_EDIT],
};

/** Translating any translatable resource: the handler checks the type's own edit permission or `translations.edit`. */
export const TRANSLATION_EDIT: PermissionName[] = [
  TRANSLATION_ACTION_PERMISSIONS.edit,
  ...new Set(Object.values(TRANSLATION_TYPE_PERMISSIONS).map((permissions) => permissions.edit)),
];
