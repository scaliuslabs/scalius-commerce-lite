// Route permissions for the settings, tax, fraud-checker and cache API.
import { PERMISSIONS } from "../permissions";
import { providerPortRouteUnion } from "../provider-permissions";
import { ANY_STAFF, MARKETS_EDIT, MARKETS_VIEW, TRANSLATION_VIEW, type RoutePermissionMap } from "./shared";

/** Reading customer notifications: the store settings, or either notification permission. */
const NOTIFICATIONS_READ = [
  PERMISSIONS.SETTINGS_GENERAL_VIEW,
  PERMISSIONS.SETTINGS_NOTIFICATIONS_EDIT,
  PERMISSIONS.SETTINGS_NOTIFICATION_TEMPLATES_EDIT,
];
/** Changing the wording of customer messages: the whole notification setup, or the wording alone. */
const NOTIFICATION_TEMPLATES_EDIT = [PERMISSIONS.SETTINGS_NOTIFICATIONS_EDIT, PERMISSIONS.SETTINGS_NOTIFICATION_TEMPLATES_EDIT];

export const SETTINGS_ROUTE_PERMISSIONS: RoutePermissionMap = {
  // =============================================
  // Settings API (SENSITIVE)
  // =============================================
  "/api/v1/cache/clear": {
    POST: { permission: PERMISSIONS.SETTINGS_CACHE_MANAGE },
  },
  // Store-wide display facts (money format, store address, search listing
  // defaults) are already public on the storefront; every staff screen needs them.
  "/api/v1/admin/settings/currency": {
    GET: { anyOf: ANY_STAFF },
    POST: { permission: PERMISSIONS.SETTINGS_GENERAL_EDIT },
  },
  // Store defaults (time zone, units): every staff screen formats dates and weights with them.
  "/api/v1/admin/settings/store-defaults": {
    GET: { anyOf: ANY_STAFF },
    POST: { permission: PERMISSIONS.SETTINGS_GENERAL_EDIT },
  },
  // The new-store setup step (country, currency, language, time zone, units).
  "/api/v1/admin/settings/store-setup": {
    GET: { permission: PERMISSIONS.SETTINGS_GENERAL_VIEW },
    POST: { permission: PERMISSIONS.SETTINGS_GENERAL_EDIT },
  },
  // Store setup's sample catalog: reading it writes nothing; adding it is the
  // product import and its image import (their permissions); emptying it is a bulk trash.
  "/api/v1/admin/settings/store-setup/sample-catalog": {
    GET: { permission: PERMISSIONS.PRODUCTS_CREATE },
  },
  "/api/v1/admin/settings/store-setup/sample-catalog/products": {
    POST: { permission: PERMISSIONS.PRODUCTS_CREATE },
  },
  "/api/v1/admin/settings/store-setup/sample-catalog/photos": {
    POST: { allOf: [PERMISSIONS.PRODUCTS_EDIT, PERMISSIONS.MEDIA_UPLOAD] },
  },
  "/api/v1/admin/settings/store-setup/sample-catalog/trash": {
    POST: { permission: PERMISSIONS.PRODUCTS_BULK_OPERATIONS },
  },
  // Settings → Markets: countries, web presences and the backup market's price increment.
  // Translate & adapt reads the market list too (adapting copy per market).
  // Writes take the narrow markets permission or settings.general.edit, which
  // includes it (changing the backup market's root language, the store's
  // default language, needs settings.general.edit itself).
  "/api/v1/admin/settings/markets": {
    GET: { anyOf: [...TRANSLATION_VIEW, PERMISSIONS.SETTINGS_MARKETS_EDIT] },
    POST: MARKETS_EDIT,
  },
  // The currencies a market can sell in (MARKETS-DESIGN step 6) and every market by id.
  "/api/v1/admin/settings/markets/*": {
    GET: MARKETS_VIEW,
    PATCH: MARKETS_EDIT,
    DELETE: MARKETS_EDIT,
  },
  // Settings → Sales channels (MARKETS-DESIGN D6). Product staff read the list
  // (the product page's Publishing card) and an app's channel products.
  "/api/v1/admin/settings/sales-channels": {
    GET: { anyOf: [PERMISSIONS.SETTINGS_GENERAL_VIEW, PERMISSIONS.PRODUCTS_VIEW] },
  },
  "/api/v1/admin/settings/sales-channels/*": {
    GET: { anyOf: [PERMISSIONS.SETTINGS_GENERAL_VIEW, PERMISSIONS.PRODUCTS_VIEW] },
    PATCH: { permission: PERMISSIONS.SETTINGS_GENERAL_EDIT },
  },
  "/api/v1/admin/settings/sales-channels/*/products": {
    GET: { permission: PERMISSIONS.PRODUCTS_VIEW },
  },
  // Settings → Languages (MARKETS-DESIGN D9): the store's languages, publishing and the default language.
  // Translate & adapt reads them too: every role it opens for (TRANSLATION_VIEW).
  "/api/v1/admin/settings/languages": {
    GET: { anyOf: TRANSLATION_VIEW },
    POST: { permission: PERMISSIONS.SETTINGS_GENERAL_EDIT },
  },
  "/api/v1/admin/settings/languages/*": {
    PATCH: { permission: PERMISSIONS.SETTINGS_GENERAL_EDIT },
    DELETE: { permission: PERMISSIONS.SETTINGS_GENERAL_EDIT },
  },
  "/api/v1/admin/taxes": {
    GET: { permission: PERMISSIONS.TAXES_VIEW },
  },
  "/api/v1/admin/taxes/settings": {
    GET: { permission: PERMISSIONS.TAXES_VIEW },
    PUT: { permission: PERMISSIONS.TAXES_MANAGE },
  },
  "/api/v1/admin/taxes/classes": {
    GET: { permission: PERMISSIONS.TAXES_VIEW },
    POST: { permission: PERMISSIONS.TAXES_MANAGE },
  },
  "/api/v1/admin/taxes/classes/*": {
    PUT: { permission: PERMISSIONS.TAXES_MANAGE },
    DELETE: { permission: PERMISSIONS.TAXES_MANAGE },
  },
  "/api/v1/admin/taxes/regions": {
    GET: { permission: PERMISSIONS.TAXES_VIEW },
    POST: { permission: PERMISSIONS.TAXES_MANAGE },
  },
  "/api/v1/admin/taxes/regions/*": {
    GET: { permission: PERMISSIONS.TAXES_VIEW },
    PUT: { permission: PERMISSIONS.TAXES_MANAGE },
    DELETE: { permission: PERMISSIONS.TAXES_MANAGE },
  },
  "/api/v1/admin/taxes/rates": {
    GET: { permission: PERMISSIONS.TAXES_VIEW },
    POST: { permission: PERMISSIONS.TAXES_MANAGE },
  },
  "/api/v1/admin/taxes/rates/*": {
    PUT: { permission: PERMISSIONS.TAXES_MANAGE },
    DELETE: { permission: PERMISSIONS.TAXES_MANAGE },
  },
  "/api/v1/admin/taxes/classifications": {
    GET: { permission: PERMISSIONS.TAXES_VIEW },
  },
  "/api/v1/admin/taxes/jurisdictions": {
    GET: { permission: PERMISSIONS.TAXES_VIEW },
  },
  "/api/v1/admin/taxes/classifications/*/*": {
    PUT: { permission: PERMISSIONS.TAXES_MANAGE },
  },
  "/api/v1/admin/taxes/preview": {
    POST: { permission: PERMISSIONS.TAXES_VIEW },
  },
  // The stable app API's theme draft writes (write_themes): reading needs the
  // theme editor's permission or the settings read; every write the theme edit.
  "/api/v1/admin/resources/theme": {
    GET: { anyOf: [PERMISSIONS.SETTINGS_THEME_EDIT, PERMISSIONS.SETTINGS_GENERAL_VIEW] },
  },
  "/api/v1/admin/resources/theme/*": {
    POST: { permission: PERMISSIONS.SETTINGS_THEME_EDIT },
  },
  "/api/v1/admin/settings/theme/editor": {
    GET: { permission: PERMISSIONS.SETTINGS_GENERAL_VIEW },
  },
  "/api/v1/admin/settings/theme/workspace": {
    GET: { permission: PERMISSIONS.SETTINGS_GENERAL_VIEW },
  },
  "/api/v1/admin/settings/theme/document": {
    GET: { permission: PERMISSIONS.SETTINGS_GENERAL_VIEW },
  },
  "/api/v1/admin/settings/theme/draft": {
    POST: { permission: PERMISSIONS.SETTINGS_THEME_EDIT },
  },
  "/api/v1/admin/settings/theme/draft-patch": {
    POST: { permission: PERMISSIONS.SETTINGS_THEME_EDIT },
  },
  "/api/v1/admin/settings/theme/restore": {
    POST: { permission: PERMISSIONS.SETTINGS_THEME_EDIT },
  },
  "/api/v1/admin/settings/theme/discard": {
    POST: { permission: PERMISSIONS.SETTINGS_THEME_EDIT },
  },
  "/api/v1/admin/settings/theme/page-draft": {
    GET: { permission: PERMISSIONS.SETTINGS_GENERAL_VIEW },
    POST: { permission: PERMISSIONS.SETTINGS_THEME_EDIT },
  },
  "/api/v1/admin/settings/theme/publish": {
    POST: { permission: PERMISSIONS.SETTINGS_THEME_EDIT },
  },
  "/api/v1/admin/settings/theme/versions": {
    GET: { permission: PERMISSIONS.SETTINGS_GENERAL_VIEW },
  },
  "/api/v1/admin/settings/theme/preview-session": {
    POST: { permission: PERMISSIONS.SETTINGS_GENERAL_VIEW },
  },
  "/api/v1/admin/settings/theme/restore-points": {
    GET: { permission: PERMISSIONS.SETTINGS_GENERAL_VIEW },
  },
  "/api/v1/admin/settings/theme/restore-point": {
    POST: { permission: PERMISSIONS.SETTINGS_THEME_EDIT },
  },
  "/api/v1/admin/settings/theme/template": {
    POST: { permission: PERMISSIONS.SETTINGS_THEME_EDIT },
  },
  "/api/v1/admin/settings/theme/template-update": {
    GET: { permission: PERMISSIONS.SETTINGS_GENERAL_VIEW },
    POST: { permission: PERMISSIONS.SETTINGS_THEME_EDIT },
  },
  // Drafting changes nothing until the editor saves, but only an editor may ask (it calls the merchant's AI app).
  "/api/v1/admin/settings/theme/ai-draft": {
    POST: { permission: PERMISSIONS.SETTINGS_THEME_EDIT },
  },
  "/api/v1/admin/settings/theme/ai-providers": {
    GET: { permission: PERMISSIONS.SETTINGS_GENERAL_VIEW },
  },
  "/api/v1/admin/settings/theme/draft-sections": {
    POST: { permission: PERMISSIONS.SETTINGS_THEME_EDIT },
  },
  "/api/v1/admin/settings/media": {
    GET: { permission: PERMISSIONS.SETTINGS_GENERAL_VIEW },
    POST: { permission: PERMISSIONS.SETTINGS_GENERAL_EDIT },
  },
  "/api/v1/admin/settings/allowed-countries": {
    GET: { permission: PERMISSIONS.SETTINGS_GENERAL_VIEW },
    PUT: { permission: PERMISSIONS.SETTINGS_GENERAL_EDIT },
  },
  "/api/v1/admin/settings/business": {
    GET: { anyOf: [PERMISSIONS.SETTINGS_GENERAL_VIEW, PERMISSIONS.ORDERS_ISSUE_INVOICE] },
    POST: { permission: PERMISSIONS.SETTINGS_GENERAL_EDIT },
  },
  "/api/v1/admin/settings/payment-methods": {
    GET: { permission: PERMISSIONS.SETTINGS_GENERAL_VIEW },
    POST: { permission: PERMISSIONS.SETTINGS_GENERAL_EDIT },
  },
  "/api/v1/admin/settings/checkout-readiness": {
    GET: { permission: PERMISSIONS.SETTINGS_GENERAL_VIEW },
  },
  "/api/v1/admin/settings/checkout-flow": {
    GET: { permission: PERMISSIONS.SETTINGS_GENERAL_VIEW },
    PUT: { permission: PERMISSIONS.SETTINGS_GENERAL_EDIT },
  },
  "/api/v1/admin/settings/customer-requests": {
    GET: { permission: PERMISSIONS.SETTINGS_GENERAL_VIEW },
    PUT: { permission: PERMISSIONS.SETTINGS_GENERAL_EDIT },
  },
  "/api/v1/admin/settings/conversation-topics": {
    GET: { permission: PERMISSIONS.SETTINGS_GENERAL_VIEW },
    PUT: { permission: PERMISSIONS.SETTINGS_GENERAL_EDIT },
  },
  "/api/v1/admin/settings/policies": {
    GET: { permission: PERMISSIONS.SETTINGS_GENERAL_VIEW },
    PUT: { permission: PERMISSIONS.SETTINGS_SEO_EDIT },
  },
  "/api/v1/admin/settings/stripe": {
    GET: { permission: PERMISSIONS.SETTINGS_GENERAL_VIEW },
    POST: { permission: PERMISSIONS.SETTINGS_GENERAL_EDIT },
    DELETE: { permission: PERMISSIONS.SETTINGS_GENERAL_EDIT },
  },
  "/api/v1/admin/settings/marketing-consent": {
    GET: { permission: PERMISSIONS.SETTINGS_GENERAL_VIEW },
    PUT: { permission: PERMISSIONS.SETTINGS_GENERAL_EDIT },
  },
  "/api/v1/admin/settings/auth": {
    GET: { permission: PERMISSIONS.SETTINGS_GENERAL_VIEW },
    POST: { permission: PERMISSIONS.SETTINGS_GENERAL_EDIT },
  },
  "/api/v1/admin/settings/security": {
    GET: { permission: PERMISSIONS.SETTINGS_GENERAL_VIEW },
    POST: { permission: PERMISSIONS.SETTINGS_GENERAL_EDIT },
  },
  "/api/v1/admin/settings/security/runtime-sources": {
    GET: { permission: PERMISSIONS.SETTINGS_GENERAL_VIEW },
  },
  "/api/v1/admin/settings/security/image-hosts": {
    GET: { permission: PERMISSIONS.SETTINGS_GENERAL_VIEW },
  },
  "/api/v1/admin/settings/platform": {
    GET: { permission: PERMISSIONS.SETTINGS_GENERAL_VIEW },
    PUT: { permission: PERMISSIONS.SETTINGS_GENERAL_EDIT },
  },
  "/api/v1/admin/settings/platform/storefront-check": {
    POST: { permission: PERMISSIONS.SETTINGS_GENERAL_EDIT },
  },
  "/api/v1/admin/settings/email": {
    GET: { permission: PERMISSIONS.SETTINGS_GENERAL_VIEW },
    POST: { permission: PERMISSIONS.SETTINGS_GENERAL_EDIT },
  },
  // App providers are offered on the settings pages of their port and answer
  // to that port's built-in permissions (provider-permissions.ts): the route
  // admits any of them, the handler checks the port asked for.
  "/api/v1/admin/settings/providers": {
    GET: { anyOf: providerPortRouteUnion("view") },
  },
  "/api/v1/admin/settings/providers/*/test": {
    POST: { anyOf: providerPortRouteUnion("manage") },
  },
  "/api/v1/admin/settings/sms": {
    GET: { permission: PERMISSIONS.SETTINGS_GENERAL_VIEW },
    POST: { permission: PERMISSIONS.SETTINGS_NOTIFICATIONS_EDIT },
  },
  // Online store -> Preferences, beside the SEO settings: the same people save the page.
  "/api/v1/admin/settings/catalog": {
    GET: { anyOf: ANY_STAFF },
    POST: { permission: PERMISSIONS.SETTINGS_SEO_EDIT },
  },
  "/api/v1/admin/settings/seo": {
    GET: { anyOf: ANY_STAFF },
    PUT: { permission: PERMISSIONS.SETTINGS_SEO_EDIT },
    POST: { permission: PERMISSIONS.SETTINGS_SEO_EDIT },
  },
  // The stable app API's SEO settings (resources-seo.ts): read with the store
  // settings (read_settings) or the SEO permission (write_seo).
  "/api/v1/admin/resources/seo-settings": {
    GET: { anyOf: [PERMISSIONS.SETTINGS_GENERAL_VIEW, PERMISSIONS.SETTINGS_SEO_EDIT] },
    PATCH: { permission: PERMISSIONS.SETTINGS_SEO_EDIT },
  },
  // Each product's, category's, collection's, brand's and page's search engine
  // fields on their own (resources-seo.ts, write_seo): the SEO permission,
  // without the resources' own.
  "/api/v1/admin/resources/seo-fields": {
    GET: { permission: PERMISSIONS.SETTINGS_SEO_EDIT },
  },
  "/api/v1/admin/resources/seo-fields/*/*": {
    PATCH: { permission: PERMISSIONS.SETTINGS_SEO_EDIT },
  },
  "/api/v1/admin/settings/seo/feed-diagnostics": {
    GET: { permission: PERMISSIONS.SETTINGS_GENERAL_VIEW },
  },
  "/api/v1/admin/settings/seo/feed-files/registered": {
    POST: { permission: PERMISSIONS.SETTINGS_SEO_EDIT },
  },
  "/api/v1/admin/settings/seo/feed-row-preview/*": {
    GET: {
      allOf: [
        PERMISSIONS.SETTINGS_GENERAL_VIEW,
        PERMISSIONS.PRODUCTS_VIEW,
      ],
    },
  },
  "/api/v1/admin/settings/seo/live-probe": {
    GET: { permission: PERMISSIONS.SETTINGS_GENERAL_VIEW },
  },
  "/api/v1/admin/settings/firebase": {
    GET: { permission: PERMISSIONS.SETTINGS_NOTIFICATIONS_EDIT },
    PUT: { permission: PERMISSIONS.SETTINGS_NOTIFICATIONS_EDIT },
    POST: { permission: PERMISSIONS.SETTINGS_NOTIFICATIONS_EDIT },
  },
  "/api/v1/admin/settings/storefront-url": {
    GET: { anyOf: ANY_STAFF },
    PUT: { permission: PERMISSIONS.SETTINGS_GENERAL_EDIT },
    POST: { permission: PERMISSIONS.SETTINGS_GENERAL_EDIT },
  },
  "/api/v1/admin/settings/delivery-locations": {
    GET: { permission: PERMISSIONS.SETTINGS_DELIVERY_LOCATIONS_VIEW },
    POST: { permission: PERMISSIONS.SETTINGS_DELIVERY_LOCATIONS_EDIT },
    DELETE: { permission: PERMISSIONS.SETTINGS_DELIVERY_LOCATIONS_EDIT },
  },
  "/api/v1/admin/settings/delivery-locations/all": {
    GET: { permission: PERMISSIONS.SETTINGS_DELIVERY_LOCATIONS_VIEW },
    DELETE: { permission: PERMISSIONS.SETTINGS_DELIVERY_LOCATIONS_EDIT },
  },
  "/api/v1/admin/settings/delivery-locations/countries": {
    GET: { permission: PERMISSIONS.SETTINGS_DELIVERY_LOCATIONS_VIEW },
  },
  // The place import only adds and updates: an app loading its dataset needs nothing that deletes.
  "/api/v1/admin/settings/delivery-locations/import": {
    POST: { anyOf: [PERMISSIONS.SETTINGS_DELIVERY_LOCATIONS_EDIT, PERMISSIONS.SETTINGS_DELIVERY_LOCATIONS_IMPORT] },
  },
  "/api/v1/admin/settings/delivery-locations/*": {
    GET: { permission: PERMISSIONS.SETTINGS_DELIVERY_LOCATIONS_VIEW },
    PUT: { permission: PERMISSIONS.SETTINGS_DELIVERY_LOCATIONS_EDIT },
    DELETE: { permission: PERMISSIONS.SETTINGS_DELIVERY_LOCATIONS_EDIT },
  },
  "/api/v1/admin/settings/delivery-providers": {
    GET: {
      anyOf: [
        PERMISSIONS.SETTINGS_DELIVERY_PROVIDERS_VIEW,
        PERMISSIONS.ORDERS_MANAGE_SHIPMENTS,
      ],
    },
    POST: { permission: PERMISSIONS.SETTINGS_DELIVERY_PROVIDERS_EDIT },
    PUT: { permission: PERMISSIONS.SETTINGS_DELIVERY_PROVIDERS_EDIT },
  },
  "/api/v1/admin/settings/delivery-providers/create-test": {
    POST: { permission: PERMISSIONS.SETTINGS_DELIVERY_PROVIDERS_EDIT },
  },
  "/api/v1/admin/settings/delivery-providers/*": {
    GET: { permission: PERMISSIONS.SETTINGS_DELIVERY_PROVIDERS_VIEW },
    POST: { permission: PERMISSIONS.SETTINGS_DELIVERY_PROVIDERS_EDIT },
    PUT: { permission: PERMISSIONS.SETTINGS_DELIVERY_PROVIDERS_EDIT },
    DELETE: { permission: PERMISSIONS.SETTINGS_DELIVERY_PROVIDERS_EDIT },
  },
  "/api/v1/admin/fraud-checker": {
    GET: { permission: PERMISSIONS.SETTINGS_FRAUD_CHECKER_VIEW },
    POST: { permission: PERMISSIONS.SETTINGS_FRAUD_CHECKER_EDIT },
    PUT: { permission: PERMISSIONS.SETTINGS_FRAUD_CHECKER_EDIT },
  },
  "/api/v1/admin/fraud-checker/lookup": {
    POST: { permission: PERMISSIONS.SETTINGS_FRAUD_CHECKER_VIEW },
  },
  "/api/v1/admin/fraud-checker/*": {
    GET: { permission: PERMISSIONS.SETTINGS_FRAUD_CHECKER_VIEW },
    PUT: { permission: PERMISSIONS.SETTINGS_FRAUD_CHECKER_EDIT },
    DELETE: { permission: PERMISSIONS.SETTINGS_FRAUD_CHECKER_EDIT },
  },
  "/api/v1/admin/fraud-checker/*/test": {
    POST: { permission: PERMISSIONS.SETTINGS_FRAUD_CHECKER_VIEW },
  },
  // Admin Settings
  "/api/v1/admin/settings/shipping-methods": {
    GET: { permission: PERMISSIONS.SETTINGS_SHIPPING_METHODS_VIEW },
    POST: { permission: PERMISSIONS.SETTINGS_SHIPPING_METHODS_EDIT },
  },
  "/api/v1/admin/settings/shipping-methods/*": {
    PUT: { permission: PERMISSIONS.SETTINGS_SHIPPING_METHODS_EDIT },
    DELETE: { permission: PERMISSIONS.SETTINGS_SHIPPING_METHODS_EDIT },
  },
  "/api/v1/admin/settings/shipping-methods/*/rates/*": {
    PATCH: { permission: PERMISSIONS.SETTINGS_SHIPPING_METHODS_EDIT },
  },
  // Shipping profiles: who ships free and each profile's own rates.
  "/api/v1/admin/settings/shipping-methods/profiles": {
    GET: { permission: PERMISSIONS.SETTINGS_SHIPPING_METHODS_VIEW },
    POST: { permission: PERMISSIONS.SETTINGS_SHIPPING_METHODS_EDIT },
  },
  "/api/v1/admin/settings/shipping-methods/profiles/*": {
    PUT: { permission: PERMISSIONS.SETTINGS_SHIPPING_METHODS_EDIT },
    DELETE: { permission: PERMISSIONS.SETTINGS_SHIPPING_METHODS_EDIT },
  },
  "/api/v1/admin/settings/checkout-languages": {
    GET: { permission: PERMISSIONS.SETTINGS_GENERAL_VIEW },
    POST: { permission: PERMISSIONS.SETTINGS_GENERAL_EDIT },
  },
  "/api/v1/admin/settings/checkout-languages/*": {
    GET: { permission: PERMISSIONS.SETTINGS_GENERAL_VIEW },
    PUT: { permission: PERMISSIONS.SETTINGS_GENERAL_EDIT },
    PATCH: { permission: PERMISSIONS.SETTINGS_GENERAL_EDIT },
    DELETE: { permission: PERMISSIONS.SETTINGS_GENERAL_EDIT },
  },
  "/api/v1/admin/settings/checkout-languages/*/restore": {
    POST: { permission: PERMISSIONS.SETTINGS_GENERAL_EDIT },
  },
  "/api/v1/admin/settings/meta-conversions": {
    GET: { permission: PERMISSIONS.ANALYTICS_VIEW },
    POST: { permission: PERMISSIONS.ANALYTICS_EDIT },
    PUT: { permission: PERMISSIONS.ANALYTICS_EDIT },
  },
  "/api/v1/admin/settings/meta-conversions/logs": {
    GET: { permission: PERMISSIONS.ANALYTICS_VIEW },
    POST: { permission: PERMISSIONS.ANALYTICS_EDIT },
    DELETE: { permission: PERMISSIONS.ANALYTICS_EDIT },
  },
  // Tracking consent, GA4 Measurement Protocol and TikTok Events API (audit spec S4).
  "/api/v1/admin/settings/tracking": {
    GET: { permission: PERMISSIONS.ANALYTICS_VIEW },
    POST: { permission: PERMISSIONS.ANALYTICS_EDIT },
  },
  // Whoever may change customer notifications or their wording reads them (the Notifications page opens for each).
  "/api/v1/admin/settings/notification-channels": {
    GET: { anyOf: NOTIFICATIONS_READ },
    POST: { permission: PERMISSIONS.SETTINGS_NOTIFICATIONS_EDIT },
    PUT: { permission: PERMISSIONS.SETTINGS_NOTIFICATIONS_EDIT },
  },
  "/api/v1/admin/settings/notification-channels/admin-channels": {
    PUT: { permission: PERMISSIONS.SETTINGS_NOTIFICATIONS_EDIT },
  },
  // The wording of customer messages: either notification permission.
  "/api/v1/admin/settings/notification-channels/templates": {
    GET: { anyOf: NOTIFICATIONS_READ },
    PUT: { anyOf: NOTIFICATION_TEMPLATES_EDIT },
  },
  "/api/v1/admin/settings/notification-channels/templates/test": {
    POST: { anyOf: NOTIFICATION_TEMPLATES_EDIT },
  },
  "/api/v1/admin/settings/notification-channels/*": {
    GET: { anyOf: NOTIFICATIONS_READ },
    POST: { permission: PERMISSIONS.SETTINGS_NOTIFICATIONS_EDIT },
    PUT: { permission: PERMISSIONS.SETTINGS_NOTIFICATIONS_EDIT },
  },
  // The stable app API's notification templates (resources-notification-templates.ts):
  // read with the store settings (read_settings), written with the wording
  // permission (write_notification_templates); never the sending setup.
  "/api/v1/admin/resources/notification-templates": {
    GET: { anyOf: NOTIFICATIONS_READ },
  },
  "/api/v1/admin/resources/notification-templates/*": {
    GET: { anyOf: NOTIFICATIONS_READ },
    PATCH: { anyOf: NOTIFICATION_TEMPLATES_EDIT },
  },
  "/api/v1/admin/settings": {
    GET: { permission: PERMISSIONS.SETTINGS_GENERAL_VIEW },
    POST: { permission: PERMISSIONS.SETTINGS_GENERAL_EDIT },
    PUT: { permission: PERMISSIONS.SETTINGS_GENERAL_EDIT },
    PATCH: { permission: PERMISSIONS.SETTINGS_GENERAL_EDIT },
    DELETE: { permission: PERMISSIONS.SETTINGS_GENERAL_EDIT },
  },
};
