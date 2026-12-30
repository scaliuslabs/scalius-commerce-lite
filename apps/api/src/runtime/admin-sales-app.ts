import { ADMIN_MIDDLEWARE } from "./admin-base-app";
import { buildRouteGroupApp, type RouteGroupParts } from "./route-groups";
import { adminCustomerRoutes } from "../routes/admin/customers";
import { adminCustomerMarketingRoutes } from "../routes/admin/customer-marketing";
import { adminDiscountRoutes } from "../routes/admin/discounts";
import { adminConversationRoutes } from "../routes/admin/conversations";
import { adminOrdersRoutes } from "../routes/admin/orders";
import { adminTaxRoutes } from "../routes/admin/taxes";
import { adminGiftCardRoutes } from "../routes/admin/gift-cards";
import { adminWarrantyClaimRoutes } from "../routes/admin/warranty-claims";
import { adminResourceRoutes } from "../routes/admin/resources";
import { adminResourceOrderDetailsRoutes } from "../routes/admin/resources-order-details";
import { adminResourceOrderEditsRoutes } from "../routes/admin/resources-order-edits";
import { adminResourceBulkRoutes } from "../routes/admin/resources-bulk";
import { adminResourceGiftCardRoutes } from "../routes/admin/resources-gift-cards";
import { adminResourceProductRoutes } from "../routes/admin/resources-products";
import { adminResourceRefundRoutes } from "../routes/admin/resources-refunds";
import { adminResourcePaymentMethodRoutes } from "../routes/admin/resources-payment-methods";
import { adminResourceOrderMarginRoutes } from "../routes/admin/resources-order-margins";
import { adminResourcePayoutRoutes } from "../routes/admin/resources-payouts";
import { adminResourceConversationRoutes } from "../routes/admin/resources-conversations";
import { adminResourceWebhookRoutes } from "../routes/admin/resources-webhooks";
import { adminResourceReturnRoutes } from "../routes/admin/resources-returns";
import { adminResourceDiscountRoutes } from "../routes/admin/resources-discounts";
import { adminResourceCustomerSegmentRoutes } from "../routes/admin/resources-customer-segments";
import { adminResourceAbandonedCheckoutRoutes } from "../routes/admin/resources-abandoned-checkouts";
import { adminResourceSettingsRoutes } from "../routes/admin/resources-settings";
import { adminResourceShippingRoutes } from "../routes/admin/resources-shipping";
import { adminResourceTaxRoutes } from "../routes/admin/resources-tax";
import { adminResourceMarketRoutes } from "../routes/admin/resources-markets";
import { adminResourceDigitalRoutes } from "../routes/admin/resources-digital";
import { adminResourceWarrantyRoutes } from "../routes/admin/resources-warranties";
import { adminResourceReviewRoutes } from "../routes/admin/resources-reviews";
import { adminResourceCustomerConsentRoutes } from "../routes/admin/resources-customer-consents";
import { adminResourceStaffRoutes } from "../routes/admin/resources-staff";

export const adminSalesParts: RouteGroupParts<"admin-sales"> = {
  routers: {
    adminResourceRoutes,
    adminResourceOrderDetailsRoutes,
    adminResourceOrderEditsRoutes,
    adminResourceOrderMarginRoutes,
    adminResourceBulkRoutes,
    adminResourceGiftCardRoutes,
    adminResourceProductRoutes,
    adminResourceRefundRoutes,
    adminResourcePaymentMethodRoutes,
    adminResourcePayoutRoutes,
    adminResourceConversationRoutes,
    adminResourceWebhookRoutes,
    adminResourceReturnRoutes,
    adminResourceDiscountRoutes,
    adminResourceCustomerSegmentRoutes,
    adminResourceAbandonedCheckoutRoutes,
    adminResourceSettingsRoutes,
    adminResourceShippingRoutes,
    adminResourceTaxRoutes,
    adminResourceMarketRoutes,
    adminResourceDigitalRoutes,
    adminResourceWarrantyRoutes,
    adminResourceReviewRoutes,
    adminResourceCustomerConsentRoutes,
    adminResourceStaffRoutes,
    adminCustomerMarketingRoutes,
    adminCustomerRoutes,
    adminDiscountRoutes,
    adminOrdersRoutes,
    adminConversationRoutes,
    adminTaxRoutes,
    adminGiftCardRoutes,
    adminWarrantyClaimRoutes,
  },
  middleware: ADMIN_MIDDLEWARE,
};

export default buildRouteGroupApp("admin-sales", adminSalesParts);
