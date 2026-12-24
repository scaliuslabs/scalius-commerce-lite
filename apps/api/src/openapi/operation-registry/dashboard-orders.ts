// Agent operation registry rows for the dashboard order, shipment and abandoned-checkout routes.
import type { OperationRegistryEntry } from "./entry";

export const DASHBOARD_ORDER_OPERATIONS = {
  "dashboard.abandoned_checkouts.delete": {
    risk: "destructive",
    batch: "forbidden",
  },
  "dashboard.abandoned_checkouts.get": {
    exposure: "excluded",
    reason:
      "Browser detail projection contains buyer PII and serialized checkout state; use dashboard.abandoned_checkouts.summaries_list for bounded routine agent listing.",
  },
  "dashboard.abandoned_checkouts.list": {
    exposure: "excluded",
    reason:
      "Browser detail projection contains buyer PII and serialized checkout state; use dashboard.abandoned_checkouts.summaries_list for bounded routine agent listing.",
  },
  "dashboard.abandoned_checkouts.summaries_list": {},
  "dashboard.orders.amendment_confirm": {
    impact: "money",
    idempotency: "required",
    revision: "required",
  },
  "dashboard.orders.amendment_preview": {
    risk: "read",
    revision: "required",
  },
  "dashboard.orders.archive": {
    risk: "destructive",
    revision: "required",
  },
  "dashboard.orders.bulk_confirm": {
    openWorld: true,
    batch: "forbidden",
  },
  "dashboard.orders.bulk_fulfill": {
    openWorld: true,
    batch: "forbidden",
  },
  "dashboard.orders.bulk_ship": {
    openWorld: true,
    batch: "forbidden",
  },
  "dashboard.orders.catalog_products": {},
  "dashboard.orders.cod_get": {},
  // A staff note: an app writes its own typed lines with ctx.timeline.add.
  "dashboard.orders.comment_add": {},
  "dashboard.orders.comment_delete": { risk: "destructive" },
  "dashboard.orders.cod_update": {
    risk: "financial",
    openWorld: true,
    batch: "forbidden",
  },
  "dashboard.orders.create": { impact: "money", idempotency: "required" },
  "dashboard.orders.create_shipment": {
    openWorld: true,
    batch: "forbidden",
  },
  "dashboard.orders.export": {
    batch: "forbidden",
    artifact: {
      mediaTypes: ["text/csv"],
      disposition: "attachment",
      filenamePolicy: "content-disposition",
      maxArtifactBytes: 16 * 1024 * 1024,
      delivery: "authenticated-handle",
    },
  },
  "dashboard.orders.form_data": {},
  "dashboard.orders.fulfillment_create": {
    impact: "money",
    idempotency: "required",
    batch: "forbidden",
  },
  "dashboard.orders.fulfillment_void": {
    revision: "optional",
    batch: "forbidden",
  },
  // A repeat returns the first mark; the Idempotency-Key is optional.
  "dashboard.orders.pickup_ready": {
    revision: "optional",
    batch: "forbidden",
  },
  "dashboard.orders.get": {},
  "dashboard.orders.invoice_get": {},
  "dashboard.orders.invoice_issue": {
    idempotency: "required",
    revision: "required",
    batch: "forbidden",
  },
  "dashboard.orders.invoice_print": {
    batch: "forbidden",
    artifact: {
      mediaTypes: ["text/html"],
      disposition: "attachment",
      filenamePolicy: "content-disposition",
      maxArtifactBytes: 65_536,
      delivery: "authenticated-handle",
    },
  },
  "dashboard.orders.items": {},
  "dashboard.orders.list": {},
  "dashboard.orders.notification_resend": {
    openWorld: true,
    idempotency: "required",
    batch: "forbidden",
  },
  "dashboard.orders.notification_retry": {
    openWorld: true,
    batch: "forbidden",
  },
  "dashboard.orders.notifications": {},
  "dashboard.orders.payment_recovery_export": {
    batch: "forbidden",
    artifact: {
      mediaTypes: ["text/csv"],
      disposition: "attachment",
      filenamePolicy: "content-disposition",
      maxArtifactBytes: 16 * 1024 * 1024,
      delivery: "authenticated-handle",
    },
  },
  // An app releases only the holds it placed (routes/admin/orders/detail.ts).
  "dashboard.orders.release_hold": { risk: "security", batch: "forbidden" },
  "dashboard.orders.payment_link_get": {},
  // It asks the buyer for money and may answer with the private link: approved like any money action.
  "dashboard.orders.payment_link_send": {
    risk: "financial",
    openWorld: true,
    idempotency: "supported",
    batch: "forbidden",
  },
  "dashboard.orders.payment_link_turn_off": { risk: "write", batch: "forbidden" },
  "dashboard.orders.payment_recovery_list": {},
  "dashboard.orders.payments": {},
  "dashboard.orders.quote": { risk: "read" },
  "dashboard.orders.app_fields": { risk: "read" },
  "dashboard.orders.refund_reconcile": {
    risk: "financial",
    openWorld: true,
    batch: "forbidden",
  },
  "dashboard.orders.restore": { revision: "required" },
  "dashboard.orders.return_approve": {
    idempotency: "required",
    revision: "required",
  },
  // Cancelling a return closes the request (nothing is deleted): a write agents
  // confirm, as its app alias dashboard.resources.returns.cancel.
  "dashboard.orders.return_cancel": {
    confirmation: "required",
    idempotency: "required",
    revision: "required",
  },
  "dashboard.orders.return_create": {
    idempotency: "required",
    revision: "required",
  },
  "dashboard.orders.return_get": {},
  "dashboard.orders.return_receive": {
    idempotency: "required",
    revision: "required",
  },
  "dashboard.orders.return_reconcile": {},
  "dashboard.orders.returns": {},
  "dashboard.orders.shipment_delete": {
    risk: "destructive",
    openWorld: true,
    batch: "forbidden",
  },
  "dashboard.orders.shipment_get": {},
  "dashboard.orders.shipment_reconcile": {
    openWorld: true,
    batch: "forbidden",
  },
  "dashboard.orders.shipment_refresh": {
    openWorld: true,
    batch: "forbidden",
  },
  "dashboard.orders.shipment_unknown_lookup": {
    openWorld: true,
    idempotency: "required",
    revision: "required",
    batch: "forbidden",
  },
  "dashboard.orders.shipment_unknown_resolve": {
    openWorld: true,
    idempotency: "required",
    revision: "required",
    batch: "forbidden",
  },
  "dashboard.orders.shipments": {},
  "dashboard.orders.timeline": {},
  // Short-lived signed links to a buyer's files (5 minutes), for staff, their agents and the owning app.
  "dashboard.orders.uploads": {},
  "dashboard.orders.support_request_update": {
    openWorld: true,
    revision: "optional",
    batch: "forbidden",
  },
  "dashboard.orders.update_details": {
    revision: "required",
    moneyFields: {
      read: "dashboard.orders.get",
      preconditions: [{ input: "/body/expectedVersion", read: "/data/version" }],
      fields: {
        "/body/customerPhone": "/data/customerPhone",
        "/body/shippingCountryCode": "/data/shippingCountryCode",
        "/body/shippingAddress": "/data/shippingAddress",
        "/body/shippingAddressLine2": "/data/shippingAddressLine2",
        "/body/shippingDependentLocality": "/data/shippingDependentLocality",
        "/body/shippingLocality": "/data/shippingLocality",
        "/body/shippingAdminArea": "/data/shippingAdminArea",
        "/body/shippingPostalCode": "/data/shippingPostalCode",
        "/body/shippingCompany": "/data/shippingCompany",
        "/body/city": "/data/city",
        "/body/zone": "/data/zone",
        "/body/area": "/data/area",
      },
    },
  },
  "dashboard.orders.fulfillment_location_set": { revision: "required" },
  "dashboard.orders.update_status": {
    revision: "optional",
    openWorld: true,
    batch: "forbidden",
  },
  "dashboard.orders.mark_delivered": {
    revision: "optional",
    openWorld: true,
    batch: "forbidden",
  },
  "dashboard.orders.refund_owed_keep": {
    impact: "money",
    batch: "forbidden",
  },
  // A chargeback recorded by hand takes money off what the order was paid; its outcome gives it back or keeps it taken.
  "dashboard.orders.dispute_record": {
    impact: "money",
    idempotency: "required",
    batch: "forbidden",
  },
  "dashboard.orders.dispute_resolve": {
    impact: "money",
    batch: "forbidden",
  },
  "dashboard.orders.disputes_summary": {},
  "dashboard.orders.disputes": {},
} satisfies Record<string, OperationRegistryEntry>;
