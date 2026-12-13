import { ADMIN_MIDDLEWARE } from "./admin-base-app";
import { buildRouteGroupApp, type RouteGroupParts } from "./route-groups";
import { checkoutLanguageRoutes } from "../routes/checkout-languages";
import { adminNavigationRoutes } from "../routes/admin/navigation";
import { adminUrlRedirectRoutes } from "../routes/admin/url-redirects";
import { adminResourceMenuRoutes } from "../routes/admin/resources-menus";
import { adminResourceCatalogContentRoutes } from "../routes/admin/resources-catalog-content";
import { adminResourceThemeRoutes } from "../routes/admin/resources-theme";
import { adminPageRoutes } from "../routes/admin/pages";
import { adminTranslationRoutes } from "../routes/admin/translations";
import { adminResourceTranslationRoutes } from "../routes/admin/resources-translations";
import { adminResourceSeoRoutes } from "../routes/admin/resources-seo";
import { adminResourceNotificationTemplateRoutes } from "../routes/admin/resources-notification-templates";
import { customFieldDefinitionRoutes, customFieldValueRoutes } from "../routes/admin/custom-fields";
import { adminObjectRoutes } from "../routes/admin/objects";
import { adminSettingsRoutes } from "../routes/admin/settings";
import { adminLocationRoutes } from "../routes/admin/settings/delivery-locations";

export const adminContentParts: RouteGroupParts<"admin-content"> = {
  routers: {
    adminObjectRoutes,
    adminPageRoutes,
    adminNavigationRoutes,
    adminUrlRedirectRoutes,
    adminResourceThemeRoutes,
    adminResourceMenuRoutes,
    adminResourceCatalogContentRoutes,
    adminTranslationRoutes,
    adminResourceTranslationRoutes,
    adminResourceSeoRoutes,
    adminResourceNotificationTemplateRoutes,
    adminSettingsRoutes,
    customFieldDefinitionRoutes,
    customFieldValueRoutes,
    adminLocationRoutes,
    checkoutLanguageRoutes,
  },
  middleware: ADMIN_MIDDLEWARE,
};

export default buildRouteGroupApp("admin-content", adminContentParts);
