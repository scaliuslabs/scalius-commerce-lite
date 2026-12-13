// The stable app API's resources (/api/v1/admin/resources): each read needs
// the permission its dashboard area reads with; the order writes need the
// shipment permission the dashboard's hand-over and courier booking need.
// Gift cards and webhook subscriptions keep their own sensitive permissions;
// markets and tax are written with the permissions their settings pages write with.
import { PERMISSIONS } from "../permissions";
import { MARKETS_EDIT, MARKETS_VIEW, type RoutePermissionMap } from "./shared";

const orders = { permission: PERMISSIONS.ORDERS_VIEW };
const shipments = { permission: PERMISSIONS.ORDERS_MANAGE_SHIPMENTS };
const digitalAccess = { permission: PERMISSIONS.ORDERS_MANAGE_DIGITAL_ACCESS };
const warranties = { permission: PERMISSIONS.ORDERS_MANAGE_WARRANTIES };
const products = { permission: PERMISSIONS.PRODUCTS_VIEW };
const productsEdit = { permission: PERMISSIONS.PRODUCTS_EDIT };
const customers = { permission: PERMISSIONS.CUSTOMERS_VIEW };
const customersEdit = { permission: PERMISSIONS.CUSTOMERS_EDIT };
const returns = { permission: PERMISSIONS.ORDERS_CHANGE_STATUS };
const giftCards = { permission: PERMISSIONS.GIFT_CARDS_VIEW };
const giftCardsManage = { permission: PERMISSIONS.GIFT_CARDS_MANAGE };
const webhooks = { permission: PERMISSIONS.WEBHOOKS_VIEW };
const webhooksManage = { permission: PERMISSIONS.WEBHOOKS_MANAGE };
const shippingMethods = { permission: PERMISSIONS.SETTINGS_SHIPPING_METHODS_VIEW };
const shippingMethodsEdit = { permission: PERMISSIONS.SETTINGS_SHIPPING_METHODS_EDIT };
const taxes = { permission: PERMISSIONS.TAXES_VIEW };
const taxesManage = { permission: PERMISSIONS.TAXES_MANAGE };
const analytics = { permission: PERMISSIONS.DASHBOARD_ANALYTICS };
const reviews = { permission: PERMISSIONS.REVIEWS_VIEW };
const reviewsModerate = { permission: PERMISSIONS.REVIEWS_MODERATE };
const staff = { permission: PERMISSIONS.STAFF_VIEW };

export const RESOURCE_ROUTE_PERMISSIONS: RoutePermissionMap = {
  "/api/v1/admin/resources/orders": { GET: orders, POST: { permission: PERMISSIONS.ORDERS_CREATE } },
  // An app corrects an order's contact and addresses: what the order page's Edit needs.
  "/api/v1/admin/resources/orders/*": { GET: orders, PATCH: { permission: PERMISSIONS.ORDERS_EDIT } },
  // A quote previews the create: the same permission, nothing written.
  "/api/v1/admin/resources/orders/quote": { POST: { permission: PERMISSIONS.ORDERS_CREATE } },
  // An app releases the hold it placed: what releasing any hold needs on the order page.
  "/api/v1/admin/resources/orders/*/release-hold": { POST: { permission: PERMISSIONS.ORDERS_CHANGE_STATUS } },
  // Recording money received against an invoice settles it (a paid order hands
  // over its gift cards and downloads): its own sensitive permission.
  "/api/v1/admin/resources/orders/*/payments": { GET: orders, POST: { permission: PERMISSIONS.ORDERS_RECORD_PAYMENT } },
  // Payments without the buyer (a saved method charged, an authorization
  // captured or voided) take a card's money without its owner: their own
  // sensitive permission, separate from recording a payment (an app:
  // write_payment_methods; security audit N3). Reading a customer's
  // saved methods belongs to the same permission: whoever may charge them
  // lists them, and no other scope sees them.
  "/api/v1/admin/resources/orders/*/payments/charge": { POST: { permission: PERMISSIONS.ORDERS_CHARGE_SAVED_METHODS } },
  "/api/v1/admin/resources/payments/*/capture": { POST: { permission: PERMISSIONS.ORDERS_CHARGE_SAVED_METHODS } },
  "/api/v1/admin/resources/payments/*/void": { POST: { permission: PERMISSIONS.ORDERS_CHARGE_SAVED_METHODS } },
  "/api/v1/admin/resources/payment-methods": { GET: { permission: PERMISSIONS.ORDERS_CHARGE_SAVED_METHODS } },
  "/api/v1/admin/resources/payment-methods/*": { DELETE: { permission: PERMISSIONS.ORDERS_CHARGE_SAVED_METHODS } },
  // A refund gives money back: the dashboard refund permission (an app: Sensitive write_refunds).
  "/api/v1/admin/resources/orders/*/refunds": { GET: orders, POST: { permission: PERMISSIONS.ORDERS_REFUND } },
  "/api/v1/admin/resources/orders/*/fulfillments": { GET: orders, POST: shipments },
  "/api/v1/admin/resources/orders/*/shipments": { GET: orders, POST: shipments },
  "/api/v1/admin/resources/shipments/*": { GET: orders },
  // Return writes need what the dashboard's return commands need.
  "/api/v1/admin/resources/orders/*/returns": { GET: orders, POST: returns },
  "/api/v1/admin/resources/returns/*": { GET: orders },
  "/api/v1/admin/resources/returns/*/approve": { POST: returns },
  "/api/v1/admin/resources/returns/*/receive": { POST: returns },
  "/api/v1/admin/resources/returns/*/cancel": { POST: returns },
  "/api/v1/admin/resources/discounts": { GET: { permission: PERMISSIONS.DISCOUNTS_VIEW } },
  // Abandoned checkouts read as the dashboard's list does (orders.view).
  "/api/v1/admin/resources/abandoned-checkouts": { GET: orders },
  "/api/v1/admin/resources/abandoned-checkouts/*": { GET: orders },
  // Store settings an app reads: each with the permission its settings page reads with (an app: read_settings).
  // Markets and tax are written as the dashboard writes them: markets with
  // their own permission (an app: write_markets, which also reads them), tax
  // with taxes.manage (an app: write_taxes, which includes taxes.view).
  "/api/v1/admin/resources/markets": { GET: MARKETS_VIEW, POST: MARKETS_EDIT },
  "/api/v1/admin/resources/markets/*": { GET: MARKETS_VIEW, PATCH: MARKETS_EDIT, DELETE: MARKETS_EDIT },
  // Shipping setup an app writes as the dashboard's shipping page does (an app: Sensitive write_shipping).
  "/api/v1/admin/resources/shipping-zones": { GET: shippingMethods, POST: shippingMethodsEdit },
  "/api/v1/admin/resources/shipping-zones/*": { GET: shippingMethods, PATCH: shippingMethodsEdit, DELETE: shippingMethodsEdit },
  "/api/v1/admin/resources/shipping-profiles": { GET: shippingMethods, POST: shippingMethodsEdit },
  "/api/v1/admin/resources/shipping-profiles/*": { GET: shippingMethods, PATCH: shippingMethodsEdit, DELETE: shippingMethodsEdit },
  // Which shipping profile each product ships under: what the shipping page
  // sets for products, as the product editor does (an app: write_shipping,
  // or a products scope).
  "/api/v1/admin/resources/product-shipping-profiles": {
    GET: { anyOf: [PERMISSIONS.SETTINGS_SHIPPING_METHODS_VIEW, PERMISSIONS.PRODUCTS_VIEW] },
    POST: { anyOf: [PERMISSIONS.SETTINGS_SHIPPING_METHODS_EDIT, PERMISSIONS.PRODUCTS_EDIT] },
  },
  // The delivery places a zone or tax region names: whoever edits zones picks them, as whoever manages places reads them.
  "/api/v1/admin/resources/delivery-locations": { GET: { anyOf: [PERMISSIONS.SETTINGS_SHIPPING_METHODS_VIEW, PERMISSIONS.SETTINGS_DELIVERY_LOCATIONS_VIEW] } },
  "/api/v1/admin/resources/tax-regions": { GET: taxes, POST: taxesManage },
  "/api/v1/admin/resources/tax-regions/*": { GET: taxes, PATCH: taxesManage, DELETE: taxesManage },
  "/api/v1/admin/resources/tax-rates": { POST: taxesManage },
  "/api/v1/admin/resources/tax-rates/*": { GET: taxes, PATCH: taxesManage, DELETE: taxesManage },
  "/api/v1/admin/resources/tax-classes": { GET: taxes, POST: taxesManage },
  "/api/v1/admin/resources/tax-classes/*": { GET: taxes, PATCH: taxesManage, DELETE: taxesManage },
  "/api/v1/admin/resources/tax-classifications": { GET: taxes, PUT: taxesManage },
  "/api/v1/admin/resources/tax-settings": { GET: taxes, PATCH: taxesManage },
  // The sales summary (an app: read_analytics).
  "/api/v1/admin/resources/analytics/summary": { GET: analytics },
  // Stock screens read locations by name; their addresses need inventory.view
  // or settings.general.view (the handler nulls them otherwise), as on
  // /admin/inventory/locations.
  "/api/v1/admin/resources/inventory-locations": {
    GET: { anyOf: [PERMISSIONS.PRODUCTS_VIEW, PERMISSIONS.INVENTORY_VIEW, PERMISSIONS.SETTINGS_GENERAL_VIEW] },
  },
  // PIM sync creates and edits products as the editor does; stock stays with inventory.
  "/api/v1/admin/resources/products": { GET: products, POST: { permission: PERMISSIONS.PRODUCTS_CREATE } },
  // An importer creates many products in one call, under the same permission as one.
  "/api/v1/admin/resources/products/batch": { POST: { permission: PERMISSIONS.PRODUCTS_CREATE } },
  "/api/v1/admin/resources/products/*": { GET: products, PATCH: productsEdit },
  // A product's SKUs, one at a time, as the editor's option and SKU edits.
  "/api/v1/admin/resources/products/*/variants": { POST: productsEdit },
  "/api/v1/admin/resources/products/*/variants/*": { PATCH: productsEdit },
  "/api/v1/admin/resources/products/*/variants/*/restore": { POST: productsEdit },
  // A product's attribute values, read and set as the editor's specifications section.
  "/api/v1/admin/resources/product-specs": { GET: products },
  "/api/v1/admin/resources/product-specs/*": { PUT: productsEdit },
  // An app's own trashed content; each item re-checks its type's delete permission.
  "/api/v1/admin/resources/app-content/delete": {
    POST: { anyOf: [PERMISSIONS.PRODUCTS_DELETE, PERMISSIONS.CATEGORIES_DELETE, PERMISSIONS.COLLECTIONS_DELETE, PERMISSIONS.MEDIA_DELETE] },
  },
  "/api/v1/admin/resources/variants/lookup": { POST: { anyOf: [PERMISSIONS.PRODUCTS_VIEW, PERMISSIONS.INVENTORY_VIEW] } },
  "/api/v1/admin/resources/variants/*": { GET: { anyOf: [PERMISSIONS.PRODUCTS_VIEW, PERMISSIONS.INVENTORY_VIEW] } },
  "/api/v1/admin/resources/customers": { GET: customers },
  "/api/v1/admin/resources/customers/*": { GET: customers },
  // Saved segments (deleting one stays the dashboard's).
  "/api/v1/admin/resources/customer-segments": { GET: customers, POST: customersEdit },
  "/api/v1/admin/resources/customer-segments/*": { GET: customers, PATCH: customersEdit },
  "/api/v1/admin/resources/customer-segments/*/members": { GET: customers },
  // Reviews read and moderate with the dashboard's review permissions; only an app writes one.
  "/api/v1/admin/resources/reviews": { GET: reviews, POST: reviewsModerate },
  "/api/v1/admin/resources/reviews/*": { GET: reviews },
  "/api/v1/admin/resources/reviews/*/status": { POST: reviewsModerate },
  "/api/v1/admin/resources/reviews/*/reply": { POST: reviewsModerate },
  // The staff directory (names and roles, never sign-in or access): its own
  // permission outside the team area, so an app may hold it.
  "/api/v1/admin/resources/staff": { GET: staff },
  "/api/v1/admin/resources/staff/*": { GET: staff },
  // Price lists read and write with the catalog, as the dashboard's editor does.
  "/api/v1/admin/resources/price-lists": { GET: products, POST: productsEdit },
  "/api/v1/admin/resources/price-lists/*": { GET: products, PATCH: productsEdit, DELETE: productsEdit },
  "/api/v1/admin/resources/price-lists/*/prices": { GET: products, PUT: productsEdit },
  // Gift cards issue and move stored value: their own sensitive permissions.
  "/api/v1/admin/resources/gift-cards": { GET: giftCards, POST: giftCardsManage },
  "/api/v1/admin/resources/gift-cards/*": { GET: giftCards, PATCH: giftCardsManage },
  "/api/v1/admin/resources/gift-cards/*/adjust": { POST: giftCardsManage },
  // Payouts send money out of the store: one sensitive permission reads and
  // sends (the routes answer an app its own payouts only).
  "/api/v1/admin/resources/payouts": { GET: { permission: PERMISSIONS.PAYOUTS_MANAGE }, POST: { permission: PERMISSIONS.PAYOUTS_MANAGE } },
  "/api/v1/admin/resources/payouts/*": { GET: { permission: PERMISSIONS.PAYOUTS_MANAGE } },
  "/api/v1/admin/resources/payouts/*/reverse": { POST: { permission: PERMISSIONS.PAYOUTS_MANAGE } },
  // The inbox in the app API: reading threads and lines, and replying.
  "/api/v1/admin/resources/conversations": { GET: { permission: PERMISSIONS.CONVERSATIONS_VIEW } },
  "/api/v1/admin/resources/conversations/*": { GET: { permission: PERMISSIONS.CONVERSATIONS_VIEW } },
  "/api/v1/admin/resources/conversations/*/messages": { GET: { permission: PERMISSIONS.CONVERSATIONS_VIEW }, POST: { permission: PERMISSIONS.CONVERSATIONS_REPLY } },
  // Digital files and key pools read with the catalog; a buyer's access is
  // given and taken away with the order edit the dashboard's reset and revoke need.
  "/api/v1/admin/resources/digital-assets": { GET: products },
  "/api/v1/admin/resources/digital-assets/*": { GET: products },
  // Giving and taking away a buyer's access: what the dashboard's reset and revoke need.
  "/api/v1/admin/resources/digital-access": { GET: orders, POST: digitalAccess },
  "/api/v1/admin/resources/digital-access/*/revoke": { POST: digitalAccess },
  "/api/v1/admin/resources/warranties": { GET: orders },
  "/api/v1/admin/resources/warranties/issue": { POST: warranties },
  "/api/v1/admin/resources/warranties/void": { POST: warranties },
  "/api/v1/admin/resources/warranties/*": { GET: orders },
  // An app's own webhook subscriptions (the route refuses any other caller).
  "/api/v1/admin/resources/webhook-subscriptions": { GET: webhooks, POST: webhooksManage },
  "/api/v1/admin/resources/webhook-subscriptions/*": { PATCH: webhooksManage, DELETE: webhooksManage },
  // Bulk runs need the permission of the single write they repeat.
  "/api/v1/admin/resources/variants/bulk-set-prices": { POST: productsEdit },
  "/api/v1/admin/resources/variants/bulk-set-stock": { POST: { permission: PERMISSIONS.PRODUCTS_ADJUST_STOCK } },
  "/api/v1/admin/resources/customers/bulk-tag": { POST: { permission: PERMISSIONS.CUSTOMERS_EDIT } },
  "/api/v1/admin/resources/products/bulk-set-status": { POST: productsEdit },
  "/api/v1/admin/resources/products/bulk-publish": { POST: productsEdit },
  "/api/v1/admin/resources/bulk-runs": { GET: { anyOf: [PERMISSIONS.PRODUCTS_VIEW, PERMISSIONS.INVENTORY_VIEW, PERMISSIONS.CUSTOMERS_VIEW] } },
  "/api/v1/admin/resources/bulk-runs/*": { GET: { anyOf: [PERMISSIONS.PRODUCTS_VIEW, PERMISSIONS.INVENTORY_VIEW, PERMISSIONS.CUSTOMERS_VIEW] } },
};
