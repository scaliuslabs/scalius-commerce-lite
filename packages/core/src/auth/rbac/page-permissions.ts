// Who may open which dashboard page: the admin shell's guard and its menu ask
// this before the first page is drawn, so it is in every first download. It is
// written by permission, one line of pages each, for that reason.
import { PERMISSIONS } from "./permissions";
import { holdsAppPermission } from "./app-rights";
import { isScannerOnlyRole } from "./scanner-access";
import type { PermissionName } from "./types";

export interface PagePermissionConfig {
  // Single permission required to view this page
  permission?: string;
  // Any of these permissions is sufficient
  anyOf?: string[];
  // All of these permissions are required
  allOf?: string[];
  // Authenticated users with any admin access may open this page.
  allowAnyAdmin?: boolean;
}

const P = PERMISSIONS;
const TEAM: PermissionName[] = [P.TEAM_VIEW, P.TEAM_MANAGE, P.TEAM_MANAGE_ROLES];
const SHIPPING: PermissionName[] = [P.SETTINGS_SHIPPING_METHODS_VIEW, P.SETTINGS_DELIVERY_LOCATIONS_VIEW, P.SETTINGS_DELIVERY_PROVIDERS_VIEW];
const INTEGRATIONS: PermissionName[] = [P.ANALYTICS_VIEW, P.SETTINGS_FRAUD_CHECKER_VIEW, P.AGENT_ACCESS_VIEW, P.SETTINGS_GENERAL_VIEW];

/**
 * Pages by the permission that opens them (a list: any one of these does).
 * A path is below `/admin/` unless it begins with a slash; `*` stands for one
 * part, or the rest of one, that is not empty. A page named in full comes
 * before one a `*` takes in, and an earlier line before a later one. What a
 * page may change is gated inside it and by the API: a page opens to who may
 * read it, and to who may write only where it is nothing but a form for that.
 * A page that is not here is closed to everyone but the owner.
 */
const PAGES: ReadonlyArray<readonly [PermissionName | PermissionName[], string]> = [
  [P.DASHBOARD_VIEW, "/admin"],
  // Customer reports also need customers.view, checked by the API.
  [P.DASHBOARD_ANALYTICS, "analytics analytics/reports analytics/reports/*"],

  [P.INVENTORY_MANAGE, "inventory/transfers/new inventory/purchase-orders/*/receive inventory/transfers/*/receive"],
  [P.INVENTORY_VIEW, "inventory/purchase-orders inventory/purchase-orders/* inventory/transfers inventory/transfers/* inventory/suppliers"],
  // A variant opens its product's page (an app's link, a deep link by variant id).
  [P.PRODUCTS_VIEW, "products products/*/edit variants/* price-lists price-lists/* inventory inventory/labels"],
  [P.PRODUCTS_CREATE, "products/new"],
  // Warranty policies are opened from Settings → Policies.
  [P.PRODUCTS_EDIT, "products/bulk-edit settings/policies/warranty"],
  [P.REVIEWS_VIEW, "reviews"],
  [P.GIFT_CARDS_VIEW, "gift-cards gift-cards/*"],
  // Brands are catalogue taxonomy beside categories.
  [P.CATEGORIES_VIEW, "categories categories/*/edit brands brands/*/edit"],
  [P.CATEGORIES_CREATE, "categories/new brands/new"],
  [P.ATTRIBUTES_VIEW, "attributes"],
  [P.COLLECTIONS_VIEW, "collections collections/*/edit"],
  [P.COLLECTIONS_CREATE, "collections/new"],

  [P.MEDIA_VIEW, "media"],
  [P.PAGES_VIEW, "pages pages/*/edit articles articles/*/edit"],
  [P.PAGES_CREATE, "pages/new articles/new"],
  [P.OBJECTS_EDIT, "objects/new objects/*/records/new"],
  [P.OBJECTS_VIEW, "objects objects/* objects/*/settings objects/*/records/*"],

  // A return opens its order's page (an app's link, a deep link by return id).
  [P.ORDERS_VIEW, "orders orders/* orders/abandoned orders/abandoned/* returns/*"],
  [P.ORDERS_CREATE, "orders/new"],
  [P.ORDERS_EDIT, "orders/*/edit"],
  [P.CONVERSATIONS_VIEW, "inbox inbox/*"],
  [P.DISCOUNTS_VIEW, "discounts discounts/*"],
  [P.DISCOUNTS_CREATE, "discounts/new"],
  [P.CUSTOMERS_VIEW, "customers customers/*/edit customers/segments customers/segments/seg_*"],
  [P.CUSTOMERS_CREATE, "customers/new"],
  [P.CUSTOMERS_EDIT, "customers/segments/new"],

  // One app, a section of its page, one of its own pages, and its full screen outside the shell.
  [P.APPS_VIEW, "apps apps/* apps/*/* apps/*/pages/* /app-screen/*/*"],
  // Consent to an AI connection, approval of its change and the browser handoff can exercise authority.
  [P.AGENT_ACCESS_MANAGE, "settings/agent-access/authorize/* settings/agent-access/approve/* settings/agent-access/continue/*"],

  [P.SETTINGS_HEADER_EDIT, "online-store/navigation online-store/navigation/*"],
  // The new-store setup step writes store settings.
  [P.SETTINGS_GENERAL_EDIT, "welcome"],
  [P.SETTINGS_GENERAL_VIEW, "online-store/theme online-store/theme/editor online-store/preferences settings/store settings/payments settings/checkout settings/languages settings/policies settings/sales-channels settings/custom-data settings/customer-accounts settings/advanced"],
  [P.SETTINGS_DELIVERY_LOCATIONS_VIEW, "settings/shipping/areas"],
  [P.TAXES_VIEW, "settings/taxes"],
  [P.WEBHOOKS_VIEW, "settings/webhooks"],
  [P.TEAM_MANAGE_ROLES, "settings/users/roles/*"],
  [[P.TEAM_MANAGE, P.TEAM_MANAGE_ROLES], "settings/users/*"],
  [TEAM, "settings/users"],
  [SHIPPING, "settings/shipping"],
  [INTEGRATIONS, "settings/integrations"],
  // Locations (their addresses): inventory operations or store settings.
  [[P.INVENTORY_VIEW, P.SETTINGS_GENERAL_VIEW], "settings/locations"],
  // Who edits markets reads them.
  [[P.SETTINGS_GENERAL_VIEW, P.SETTINGS_MARKETS_EDIT], "settings/markets settings/markets/*"],
  [[P.SETTINGS_NOTIFICATIONS_EDIT, P.SETTINGS_NOTIFICATION_TEMPLATES_EDIT, P.SETTINGS_GENERAL_VIEW], "settings/notifications settings/notifications/*"],
  // The cookie banner (tracking settings) and what customers allow.
  [[P.ANALYTICS_VIEW, P.SETTINGS_GENERAL_VIEW], "settings/privacy"],
  [[P.PRODUCTS_VIEW, P.CUSTOMERS_CREATE, P.CUSTOMERS_EDIT, P.CUSTOMERS_EXPORT, P.ORDERS_EXPORT], "settings/import-export"],
  // The settings list opens with any page of it; each card reads by its own.
  [[P.SETTINGS_GENERAL_VIEW, P.WEBHOOKS_VIEW, P.SETTINGS_NOTIFICATIONS_EDIT, P.SETTINGS_NOTIFICATION_TEMPLATES_EDIT, P.TAXES_VIEW, P.SETTINGS_MARKETS_EDIT, P.INVENTORY_VIEW, ...TEAM, ...SHIPPING, ...INTEGRATIONS], "settings"],
  // Any resource a staff member may translate, each type by its own: TRANSLATION_VIEW (route-permissions/shared.ts), which a test compares.
  [[P.TRANSLATIONS_VIEW, P.PRODUCTS_VIEW, P.COLLECTIONS_VIEW, P.CATEGORIES_VIEW, P.PAGES_VIEW, P.SETTINGS_HEADER_EDIT, P.SETTINGS_SHIPPING_METHODS_VIEW, P.SETTINGS_GENERAL_VIEW], "translations"],
];

/** Pages that need every one of these. */
const PAGES_NEEDING_ALL: ReadonlyArray<readonly [PermissionName[], string]> = [
  // Drafting a purchase order writes its unit costs.
  [[P.INVENTORY_MANAGE, P.PRODUCTS_VIEW_COSTS], "inventory/purchase-orders/new"],
  // The stock scanner (a full-screen page outside the shell): who may pair one (the scanner-link route).
  [[P.PRODUCTS_VIEW, P.PRODUCTS_ADJUST_STOCK], "/scanner"],
];

/** For everyone on the staff: their own account, and sections that only send on to a page of theirs. */
const PAGES_OF_ANYONE = "access-denied account settings/account online-store";

const EXACT = new Map<string, PagePermissionConfig>();
const PATTERNS: Array<readonly [RegExp, PagePermissionConfig]> = [];
function open(paths: string, config: PagePermissionConfig): void {
  for (const path of paths.split(" ")) {
    const full = path.startsWith("/") ? path : `/admin/${path}`;
    if (full.includes("*")) PATTERNS.push([new RegExp(`^${full.replaceAll("*", "[^/]+")}$`), config]);
    else EXACT.set(full, config);
  }
}
for (const [needs, paths] of PAGES) open(paths, typeof needs === "string" ? { permission: needs } : { anyOf: needs });
for (const [allOf, paths] of PAGES_NEEDING_ALL) open(paths, { allOf });
open(PAGES_OF_ANYONE, { allowAnyAdmin: true });

/** A page or a full screen of one app: a permission of that app opens it as well. Which of them it is, the API says. */
const PAGE_OF_APP = /^\/(?:admin\/apps\/([^/]+)\/pages|app-screen\/([^/]+))\/[^/]+$/;

const DEFAULT_ADMIN_PAGE_CANDIDATES = [
  "/admin",
  "/admin/products",
  "/admin/orders",
  "/admin/customers",
  "/admin/categories",
  "/admin/collections",
  "/admin/pages",
  "/admin/articles",
  "/admin/media",
  "/admin/account",
] as const;

/**
 * Get the permission config for a given admin page route.
 * Returns undefined if no specific permission is required (e.g., /admin/account).
 */
export function getPagePermission(
  pathname: string,
): PagePermissionConfig | undefined {
  // Strip trailing slash for consistent matching
  const normalizedPath =
    pathname.endsWith("/") && pathname !== "/"
      ? pathname.slice(0, -1)
      : pathname;

  return EXACT.get(normalizedPath) ?? PATTERNS.find(([pattern]) => pattern.test(normalizedPath))?.[1];
}

/**
 * Check if a user has the required permission for a page.
 * Super admins always have access.
 */
export function hasPageAccess(
  permissions: Set<string>,
  isSuperAdmin: boolean,
  pathname: string,
): boolean {
  if (isSuperAdmin) return true;

  const config = getPagePermission(pathname);
  if (!config) return false;
  if (config.allowAnyAdmin) return true;
  const app = PAGE_OF_APP.exec(pathname);
  if (app && holdsAppPermission(permissions, (app[1] ?? app[2])!)) return true;

  if (config.permission) {
    return permissions.has(config.permission);
  }

  if (config.anyOf) {
    return config.anyOf.some((p) => permissions.has(p));
  }

  if (config.allOf) {
    return config.allOf.every((p) => permissions.has(p));
  }

  return true;
}

export function getDefaultAdminPage(
  permissions: Set<string>,
  isSuperAdmin: boolean,
): string | null {
  // Staff whose role is only the scanner start on it.
  if (isScannerOnlyRole(permissions, isSuperAdmin)) return "/scanner";
  return (
    DEFAULT_ADMIN_PAGE_CANDIDATES.find((path) =>
      hasPageAccess(permissions, isSuperAdmin, path),
    ) ?? null
  );
}
