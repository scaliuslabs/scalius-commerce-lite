
import { siteSettingsRoutes } from "./settings/site";
import { themeBuilderRoutes } from "./settings/theme-builder";
import { themeLayoutRoutes } from "./settings/theme-layouts";
import { paymentSettingsRoutes } from "./settings/payments";
import { systemSettingsRoutes } from "./settings/system";
import { shippingMethodsSettingsRoutes } from "./settings/shipping";
import { deliveryProvidersRoutes } from "./settings/delivery-providers";
import { metaConversionsAdminRoutes } from "./settings/meta-conversions-admin";
import { trackingSettingsRoutes } from "./settings/tracking";
import { notificationChannelsRoutes } from "./settings/notification-channels";
import { notificationTemplatesRoutes } from "./settings/notification-templates";
import { emailSettingsRoutes } from "./settings/email";
import { smsSettingsRoutes } from "./settings/sms";
import { searchSettingsRoutes } from "./settings/search";
import { businessSettingsRoutes } from "./settings/business";
import { customerRequestPolicyRoutes } from "./settings/customer-requests";
import { conversationTopicRoutes } from "./settings/conversation-topics";
import { storePoliciesRoutes } from "./settings/policies";
import { platformSettingsRoutes } from "./settings/platform";
import { feedRowPreviewRoutes } from "./settings/feed-row-preview";
import { emiSettingsRoutes } from "./settings/emi";
import { marketingConsentSettingsRoutes } from "./settings/marketing-consent";
import { appProviderSettingsRoutes } from "./settings/providers";
import { marketsSettingsRoutes } from "./settings/markets";
import { salesChannelsSettingsRoutes } from "./settings/sales-channels";
import { languagesSettingsRoutes } from "./settings/languages";
import { storeDefaultsSettingsRoutes } from "./settings/store-defaults";
import { adminRouter } from "./admin-router";

const app = adminRouter();

// Mount the modular settings routes on the root so they match frontend expectations
// (Frontend expects /api/v1/admin/settings/stripe, not /api/v1/admin/settings/payments/stripe)
app.route("/", siteSettingsRoutes);
app.route("/", themeBuilderRoutes);
app.route("/", themeLayoutRoutes);
app.route("/", feedRowPreviewRoutes);
app.route("/", businessSettingsRoutes);
app.route("/", paymentSettingsRoutes);
app.route("/", systemSettingsRoutes);
app.route("/", platformSettingsRoutes);
app.route("/", storeDefaultsSettingsRoutes);
app.route("/shipping-methods", shippingMethodsSettingsRoutes);
app.route("/markets", marketsSettingsRoutes);
app.route("/sales-channels", salesChannelsSettingsRoutes);
app.route("/languages", languagesSettingsRoutes);
app.route("/delivery-providers", deliveryProvidersRoutes);
app.route("/meta-conversions", metaConversionsAdminRoutes);
app.route("/tracking", trackingSettingsRoutes);
app.route("/notification-channels/templates", notificationTemplatesRoutes);
app.route("/notification-channels", notificationChannelsRoutes);
app.route("/email", emailSettingsRoutes);
app.route("/", smsSettingsRoutes);
app.route("/", searchSettingsRoutes);
app.route("/", customerRequestPolicyRoutes);
app.route("/", conversationTopicRoutes);
app.route("/", storePoliciesRoutes);
app.route("/", emiSettingsRoutes);
app.route("/", marketingConsentSettingsRoutes);
app.route("/", appProviderSettingsRoutes);

export { app as adminSettingsRoutes };
