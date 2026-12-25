// src/lib/rbac/page-permissions.ts
// Maps admin page routes to their required permissions for UI filtering and middleware enforcement.
import { PERMISSIONS } from "./permissions";
import { holdsAppPermission } from "./app-rights";
import { isScannerOnlyRole } from "./scanner-access";
import { TRANSLATION_VIEW } from "./route-permissions/shared";

export interface PagePermissionConfig {
  // Single permission required to view this page
  permission?: string;
  // Any of these permissions is sufficient
  anyOf?: string[];
  // All of these permissions are required
  allOf?: string[];
  // Authenticated users with any admin access may open this page.
  allowAnyAdmin?: boolean;
  /** Also open to whoever holds a permission of the app the address names; the API says which of its pages. */
  orOfApp?: true;
}

/** The app whose page or full screen an address is. */
const APP_OF_PAGE = /^\/(?:admin\/apps|app-screen)\/([^/]+)\//;

const TEAM_PAGE_PERMISSIONS = [
  PERMISSIONS.TEAM_VIEW,
  PERMISSIONS.TEAM_MANAGE,
  PERMISSIONS.TEAM_MANAGE_ROLES,
] as const;
const SHIPPING_PAGE_PERMISSIONS = [
  PERMISSIONS.SETTINGS_SHIPPING_METHODS_VIEW,
  PERMISSIONS.SETTINGS_DELIVERY_LOCATIONS_VIEW,
  PERMISSIONS.SETTINGS_DELIVERY_PROVIDERS_VIEW,
] as const;
const INTEGRATIONS_PAGE_PERMISSIONS = [
  PERMISSIONS.ANALYTICS_VIEW,
  PERMISSIONS.SETTINGS_FRAUD_CHECKER_VIEW,
  PERMISSIONS.AGENT_ACCESS_VIEW,
  PERMISSIONS.SETTINGS_GENERAL_VIEW,
] as const;
const SETTINGS_PAGE_PERMISSIONS = [
  PERMISSIONS.SETTINGS_GENERAL_VIEW,
  PERMISSIONS.WEBHOOKS_VIEW,
  PERMISSIONS.SETTINGS_NOTIFICATIONS_EDIT,
  PERMISSIONS.SETTINGS_NOTIFICATION_TEMPLATES_EDIT,
  PERMISSIONS.TAXES_VIEW,
  // Markets: who edits them reads them.
  PERMISSIONS.SETTINGS_MARKETS_EDIT,
  // Locations (their addresses): inventory operations or store settings.
  PERMISSIONS.INVENTORY_VIEW,
  ...TEAM_PAGE_PERMISSIONS,
  ...SHIPPING_PAGE_PERMISSIONS,
  ...INTEGRATIONS_PAGE_PERMISSIONS,
] as const;

// Admin page route to permission mapping.
// Routes are matched from most specific to least specific.
// Routes not listed here should be treated as unmapped and denied by the admin shell.
const PAGE_PERMISSION_MAP: Record<string, PagePermissionConfig> = {
  // Explicit permissionless admin utility pages
  "/admin/access-denied": { allowAnyAdmin: true },
  // Own profile, password, two-step verification and sessions.
  "/admin/account": { allowAnyAdmin: true },

  // Dashboard
  "/admin": { permission: PERMISSIONS.DASHBOARD_VIEW },

  // Analytics: the overview and reports (sales numbers)
  "/admin/analytics": { permission: PERMISSIONS.DASHBOARD_ANALYTICS },
  "/admin/analytics/reports": { permission: PERMISSIONS.DASHBOARD_ANALYTICS },

  // Inventory
  "/admin/inventory": { permission: PERMISSIONS.PRODUCTS_VIEW },
  "/admin/inventory/labels": { permission: PERMISSIONS.PRODUCTS_VIEW },
  // Purchasing: viewing needs inventory.view; receiving and every other write
  // inventory.manage, and drafting a purchase order (its unit costs) also
  // products.view_costs (the API route map; actions are gated inside).
  "/admin/inventory/purchase-orders": { permission: PERMISSIONS.INVENTORY_VIEW },
  "/admin/inventory/purchase-orders/new": {
    allOf: [PERMISSIONS.INVENTORY_MANAGE, PERMISSIONS.PRODUCTS_VIEW_COSTS],
  },
  "/admin/inventory/transfers": { permission: PERMISSIONS.INVENTORY_VIEW },
  "/admin/inventory/transfers/new": { permission: PERMISSIONS.INVENTORY_MANAGE },
  "/admin/inventory/suppliers": { permission: PERMISSIONS.INVENTORY_VIEW },
  // The stock scanner (a full-screen page outside the shell): who may pair one (the scanner-link route).
  "/scanner": { allOf: [PERMISSIONS.PRODUCTS_VIEW, PERMISSIONS.PRODUCTS_ADJUST_STOCK] },

  // Products
  "/admin/products": { permission: PERMISSIONS.PRODUCTS_VIEW },
  "/admin/products/new": { permission: PERMISSIONS.PRODUCTS_CREATE },
  "/admin/products/bulk-edit": { permission: PERMISSIONS.PRODUCTS_EDIT },

  "/admin/price-lists": { permission: PERMISSIONS.PRODUCTS_VIEW },
  // Reviews and gift cards (Products menu)
  "/admin/reviews": { permission: PERMISSIONS.REVIEWS_VIEW },
  "/admin/gift-cards": { permission: PERMISSIONS.GIFT_CARDS_VIEW },

  // Categories
  "/admin/categories": { permission: PERMISSIONS.CATEGORIES_VIEW },
  "/admin/categories/new": { permission: PERMISSIONS.CATEGORIES_CREATE },

  // Brands (catalogue taxonomy beside categories: the category permissions)
  "/admin/brands": { permission: PERMISSIONS.CATEGORIES_VIEW },
  "/admin/brands/new": { permission: PERMISSIONS.CATEGORIES_CREATE },

  // Attributes
  "/admin/attributes": { permission: PERMISSIONS.ATTRIBUTES_VIEW },

  // Collections
  "/admin/collections": { permission: PERMISSIONS.COLLECTIONS_VIEW },
  "/admin/collections/new": { permission: PERMISSIONS.COLLECTIONS_CREATE },

  // Media
  "/admin/media": { permission: PERMISSIONS.MEDIA_VIEW },

  // Pages
  "/admin/pages": { permission: PERMISSIONS.PAGES_VIEW },
  "/admin/objects": { permission: PERMISSIONS.OBJECTS_VIEW },
  "/admin/objects/new": { permission: PERMISSIONS.OBJECTS_EDIT },
  "/admin/pages/new": { permission: PERMISSIONS.PAGES_CREATE },
  "/admin/articles": { permission: PERMISSIONS.PAGES_VIEW },
  "/admin/articles/new": { permission: PERMISSIONS.PAGES_CREATE },

  // Online store: the section itself only sends on to the first of its pages the viewer may open.
  "/admin/online-store": { allowAnyAdmin: true },
  "/admin/online-store/theme": { permission: PERMISSIONS.SETTINGS_GENERAL_VIEW },
  "/admin/online-store/theme/editor": { permission: PERMISSIONS.SETTINGS_GENERAL_VIEW },
  "/admin/online-store/navigation": {
    permission: PERMISSIONS.SETTINGS_HEADER_EDIT,
  },
  "/admin/online-store/preferences": {
    permission: PERMISSIONS.SETTINGS_GENERAL_VIEW,
  },

  // Orders
  "/admin/orders": { permission: PERMISSIONS.ORDERS_VIEW },
  "/admin/orders/new": { permission: PERMISSIONS.ORDERS_CREATE },

  // Abandoned checkouts live under Orders (requires orders.view)
  "/admin/orders/abandoned": { permission: PERMISSIONS.ORDERS_VIEW },

  // Inbox: customer conversations (replying is gated inside the page)
  "/admin/inbox": { permission: PERMISSIONS.CONVERSATIONS_VIEW },

  // Apps: installed plugins (managing them is gated inside the pages)
  "/admin/apps": { permission: PERMISSIONS.APPS_VIEW },

  // Discounts
  "/admin/discounts": { permission: PERMISSIONS.DISCOUNTS_VIEW },
  "/admin/discounts/new": { permission: PERMISSIONS.DISCOUNTS_CREATE },


  // Customers
  "/admin/customers": { permission: PERMISSIONS.CUSTOMERS_VIEW },
  "/admin/customers/new": { permission: PERMISSIONS.CUSTOMERS_CREATE },
  // Customers & marketing: saved segments (editing is gated inside the page).
  "/admin/customers/segments": { permission: PERMISSIONS.CUSTOMERS_VIEW },
  "/admin/customers/segments/new": { permission: PERMISSIONS.CUSTOMERS_EDIT },

  // Settings - Account is always accessible (own account management)
  "/admin/settings/account": { allowAnyAdmin: true },

  // Settings list: each page is gated by the permission its cards read with.
  "/admin/settings": { anyOf: [...SETTINGS_PAGE_PERMISSIONS] },
  "/admin/settings/store": { permission: PERMISSIONS.SETTINGS_GENERAL_VIEW },
  // The new-store setup step writes store settings.
  "/admin/welcome": { permission: PERMISSIONS.SETTINGS_GENERAL_EDIT },
  "/admin/settings/users": { anyOf: [...TEAM_PAGE_PERMISSIONS] },
  "/admin/settings/payments": { permission: PERMISSIONS.SETTINGS_GENERAL_VIEW },
  "/admin/settings/checkout": { permission: PERMISSIONS.SETTINGS_GENERAL_VIEW },
  "/admin/settings/shipping": { anyOf: [...SHIPPING_PAGE_PERMISSIONS] },
  "/admin/settings/shipping/areas": {
    permission: PERMISSIONS.SETTINGS_DELIVERY_LOCATIONS_VIEW,
  },
  "/admin/settings/taxes": { permission: PERMISSIONS.TAXES_VIEW },
  "/admin/settings/locations": {
    anyOf: [PERMISSIONS.INVENTORY_VIEW, PERMISSIONS.SETTINGS_GENERAL_VIEW],
  },
  // Markets: countries, web presences and the price increment (store settings).
  "/admin/settings/markets": { anyOf: [PERMISSIONS.SETTINGS_GENERAL_VIEW, PERMISSIONS.SETTINGS_MARKETS_EDIT] },
  // Languages: the store's languages and the default one (MARKETS-DESIGN D9).
  "/admin/settings/languages": { permission: PERMISSIONS.SETTINGS_GENERAL_VIEW },
  // Translate & adapt: any translatable resource a staff member may see (each type checks its own).
  "/admin/translations": { anyOf: TRANSLATION_VIEW },
  "/admin/settings/notifications": {
    anyOf: [
      PERMISSIONS.SETTINGS_NOTIFICATIONS_EDIT,
      PERMISSIONS.SETTINGS_NOTIFICATION_TEMPLATES_EDIT,
      PERMISSIONS.SETTINGS_GENERAL_VIEW,
    ],
  },
  "/admin/settings/policies": { permission: PERMISSIONS.SETTINGS_GENERAL_VIEW },
  // Customer privacy: the cookie banner (tracking settings) and what customers allow.
  "/admin/settings/privacy": { anyOf: [PERMISSIONS.ANALYTICS_VIEW, PERMISSIONS.SETTINGS_GENERAL_VIEW] },
  // Sales channels: where products are published (store settings).
  "/admin/settings/sales-channels": { permission: PERMISSIONS.SETTINGS_GENERAL_VIEW },
  "/admin/settings/custom-data": { permission: PERMISSIONS.SETTINGS_GENERAL_VIEW },
  "/admin/settings/integrations": { anyOf: [...INTEGRATIONS_PAGE_PERMISSIONS] },
  // Warranty policies, opened from Settings → Policies.
  "/admin/settings/policies/warranty": { permission: PERMISSIONS.PRODUCTS_EDIT },
  "/admin/settings/webhooks": { permission: PERMISSIONS.WEBHOOKS_VIEW },
  "/admin/settings/customer-accounts": {
    permission: PERMISSIONS.SETTINGS_GENERAL_VIEW,
  },
  "/admin/settings/advanced": { permission: PERMISSIONS.SETTINGS_GENERAL_VIEW },
  // Imports and exports of products, customers, inventory and orders.
  "/admin/settings/import-export": {
    anyOf: [PERMISSIONS.PRODUCTS_VIEW, PERMISSIONS.CUSTOMERS_CREATE, PERMISSIONS.CUSTOMERS_EDIT, PERMISSIONS.CUSTOMERS_EXPORT, PERMISSIONS.ORDERS_EXPORT],
  },
};

// Dynamic route patterns for pages with parameters (e.g., /admin/products/[id]/edit)
// These match routes like /admin/products/abc123/edit
const DYNAMIC_PAGE_PERMISSIONS: Array<{
  pattern: RegExp;
  config: PagePermissionConfig;
}> = [
  // AI connection consent, change approval and browser handoff can exercise authority.
  {
    pattern: /^\/admin\/settings\/agent-access\/(?:authorize|approve|continue)\/[^/]+$/,
    config: { permission: PERMISSIONS.AGENT_ACCESS_MANAGE },
  },

  // One analytics report (customer reports also need customers.view, checked by the API)
  {
    pattern: /^\/admin\/analytics\/reports\/[^/]+$/,
    config: { permission: PERMISSIONS.DASHBOARD_ANALYTICS },
  },

  // Online store menu editor
  {
    pattern: /^\/admin\/online-store\/navigation\/[^/]+$/,
    config: { permission: PERMISSIONS.SETTINGS_HEADER_EDIT },
  },

  // Purchase orders and transfers: one page each (actions gated inside); receiving writes stock.
  {
    pattern: /^\/admin\/inventory\/(?:purchase-orders|transfers)\/[^/]+\/receive$/,
    config: { permission: PERMISSIONS.INVENTORY_MANAGE },
  },
  {
    pattern: /^\/admin\/inventory\/(?:purchase-orders|transfers)\/[^/]+$/,
    config: { permission: PERMISSIONS.INVENTORY_VIEW },
  },

  // Products and price lists: one detail page each; saving still requires products.edit.
  {
    pattern: /^\/admin\/(?:products\/[^/]+\/edit|price-lists\/[^/]+)$/,
    config: { permission: PERMISSIONS.PRODUCTS_VIEW },
  },
  // A variant opens its product's page (an app's link, a deep link by variant id).
  {
    pattern: /^\/admin\/variants\/[^/]+$/,
    config: { permission: PERMISSIONS.PRODUCTS_VIEW },
  },

  // Catalog and content records open read-only for view roles; saving still
  // needs the edit permission.
  {
    pattern: /^\/admin\/categories\/[^/]+\/edit$/,
    config: { permission: PERMISSIONS.CATEGORIES_VIEW },
  },
  {
    pattern: /^\/admin\/brands\/[^/]+\/edit$/,
    config: { permission: PERMISSIONS.CATEGORIES_VIEW },
  },
  {
    pattern: /^\/admin\/collections\/[^/]+\/edit$/,
    config: { permission: PERMISSIONS.COLLECTIONS_VIEW },
  },

  // Orders
  {
    pattern: /^\/admin\/orders\/abandoned\/[^/]+$/,
    config: { permission: PERMISSIONS.ORDERS_VIEW },
  },
  {
    pattern: /^\/admin\/orders\/[^/]+\/edit$/,
    config: { permission: PERMISSIONS.ORDERS_EDIT },
  },
  {
    pattern: /^\/admin\/orders\/[^/]+$/,
    config: { permission: PERMISSIONS.ORDERS_VIEW },
  },
  // A return opens its order's page (an app's link, a deep link by return id).
  {
    pattern: /^\/admin\/returns\/[^/]+$/,
    config: { permission: PERMISSIONS.ORDERS_VIEW },
  },

  // Gift cards: one card (changes are gated inside the page)
  {
    pattern: /^\/admin\/gift-cards\/[^/]+$/,
    config: { permission: PERMISSIONS.GIFT_CARDS_VIEW },
  },

  // Inbox: one thread
  {
    pattern: /^\/admin\/inbox\/[^/]+$/,
    config: { permission: PERMISSIONS.CONVERSATIONS_VIEW },
  },

  // Apps: one of its own pages (its actions need apps.use, checked by the
  // API), then one app (activation, settings and removal are gated inside)
  // and one section of its page.
  {
    pattern: /^\/admin\/apps\/[^/]+\/pages\/[^/]+$/,
    config: { permission: PERMISSIONS.APPS_VIEW, orOfApp: true },
  },
  {
    pattern: /^\/admin\/apps\/[^/]+(?:\/pages)?(?:\/[^/]+)?$/,
    config: { permission: PERMISSIONS.APPS_VIEW },
  },

  // Customers: one customer page; saving and order history are gated inside it.
  {
    pattern: /^\/admin\/customers\/[^/]+\/edit$/,
    config: { permission: PERMISSIONS.CUSTOMERS_VIEW },
  },
  {
    pattern: /^\/admin\/customers\/segments\/seg_[^/]+$/,
    config: { permission: PERMISSIONS.CUSTOMERS_VIEW },
  },

  // Content types: one type's entries, its fields and one entry open read-only
  // for view roles (saving needs objects.edit, checked inside and by the API);
  // adding an entry is a write.
  {
    pattern: /^\/admin\/objects\/[^/]+\/records\/new$/,
    config: { permission: PERMISSIONS.OBJECTS_EDIT },
  },
  {
    pattern: /^\/admin\/objects\/[^/]+(?:\/settings|\/records\/[^/]+)?$/,
    config: { permission: PERMISSIONS.OBJECTS_VIEW },
  },

  // Discounts (one editor; saving still needs discounts.edit)
  {
    pattern: /^\/admin\/discounts\/[^/]+$/,
    config: { permission: PERMISSIONS.DISCOUNTS_VIEW },
  },

  {
    pattern: /^\/admin\/pages\/[^/]+\/edit$/,
    config: { permission: PERMISSIONS.PAGES_VIEW },
  },
  {
    pattern: /^\/admin\/articles\/[^/]+\/edit$/,
    config: { permission: PERMISSIONS.PAGES_VIEW },
  },

  // An app's full screen (outside the shell): as the app's pages. The API also asks for the screen's own scope.
  { pattern: /^\/app-screen\/[^/]+\/[^/]+$/, config: { permission: PERMISSIONS.APPS_VIEW, orOfApp: true } },

  // One market (saving needs settings.markets.edit, which settings.general.edit includes).
  {
    pattern: /^\/admin\/settings\/markets\/[^/]+$/,
    config: { anyOf: [PERMISSIONS.SETTINGS_GENERAL_VIEW, PERMISSIONS.SETTINGS_MARKETS_EDIT] },
  },

  // One customer message, opened from Settings → Notifications: as the page.
  {
    pattern: /^\/admin\/settings\/notifications\/[^/]+$/,
    config: { anyOf: [PERMISSIONS.SETTINGS_NOTIFICATIONS_EDIT, PERMISSIONS.SETTINGS_NOTIFICATION_TEMPLATES_EDIT, PERMISSIONS.SETTINGS_GENERAL_VIEW] },
  },

  // Staff and roles: one page each, opened from Settings → Users.
  {
    pattern: /^\/admin\/settings\/users\/roles\/[^/]+$/,
    config: { permission: PERMISSIONS.TEAM_MANAGE_ROLES },
  },
  {
    pattern: /^\/admin\/settings\/users\/[^/]+$/,
    config: { anyOf: [PERMISSIONS.TEAM_MANAGE, PERMISSIONS.TEAM_MANAGE_ROLES] },
  },
];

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

  // Check exact match first (static routes)
  const exactMatch = PAGE_PERMISSION_MAP[normalizedPath];
  if (exactMatch) {
    return exactMatch;
  }

  // Check dynamic route patterns
  for (const { pattern, config } of DYNAMIC_PAGE_PERMISSIONS) {
    if (pattern.test(normalizedPath)) {
      return config;
    }
  }

  return undefined;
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
  const ofApp = config.orOfApp && APP_OF_PAGE.exec(pathname)?.[1];
  if (ofApp && holdsAppPermission(permissions, ofApp)) return true;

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

/** Whether anything apps add to the dashboard is theirs to see: they view every app, or hold a permission of one. */
export function opensApps(permissions: Set<string>, isSuperAdmin: boolean): boolean {
  return isSuperAdmin || permissions.has(PERMISSIONS.APPS_VIEW) || holdsAppPermission(permissions, true);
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
