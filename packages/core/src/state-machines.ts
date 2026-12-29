// The inventory of every stored state: each `status` or `state` column of the
// schema, and what holds its legal moves. state-machines.test.ts walks the
// schema, so a new state column fails until it is entered here, and an entry
// for a column that is gone fails too.
//
// - MACHINES: the moves are declared once (`@scalius/shared/machine`) and the
//   writers go through the declaration. A column holding two kinds of record
//   (a payment record: a charge or a refund) has one machine per kind.
// - IMPLICIT: the column moves between states, but its legal moves live only
//   in its writers (scattered `if`s and WHERE clauses). This list is the open
//   work: it only shrinks. To take a column off it, declare its machine, send
//   every writer through it (the update names the move's source states), and
//   move the entry to MACHINES.
// - NOT_MACHINES: a state nothing moves edge by edge (a projection of other
//   rows, a provider's own words, a record of one outcome).
import type { AnyMachine } from "@scalius/shared/machine";
import { COD_MACHINE, ORDER_MACHINE } from "@scalius/shared/order-state";
import { INVENTORY_TRANSFER_MACHINE, RETURN_MACHINE } from "@scalius/shared/record-lifecycles";
import { REVIEW_MACHINE } from "@scalius/shared/reviews";
import { CONVERSATION_MACHINE } from "@scalius/shared/conversation";
import { SHIPMENT_MACHINE } from "@scalius/shared/shipment-state";
import { PAYMENT_MACHINE, REFUND_RECORD_MACHINE } from "@scalius/shared/payment-record-state";
import { WARRANTY_CLAIM_MACHINE } from "@scalius/shared/warranty";
import { OBJECT_RECORD_MACHINE } from "@scalius/shared/plugins/object-status";
import { INVITATION_MACHINE } from "./auth/invitation-state";
import { META_PURCHASE_QUEUE } from "./integrations/meta/purchase-outbox";
import { TRACKING_QUEUE } from "./integrations/tracking/deliveries";
import { GRANT_MACHINE, PAIRING_MACHINE } from "./modules/agent-access";
import { CHANNEL_PHOTO_QUEUE } from "./modules/conversations";
import { EVENT_QUEUE, WEBHOOK_DELIVERY_QUEUE } from "./modules/events";
import { PURCHASE_ORDER_MACHINE, SUPPLIER_MACHINE } from "./modules/inventory";
import { MEDIA_MACHINE, MEDIA_UPLOAD_MACHINE } from "./modules/media";
import { NOTIFICATION_QUEUE } from "./modules/notifications";
import { REFUND_ATTEMPT_MACHINE } from "./modules/order-kernel";
import { DISPUTE_MACHINE, SESSION_MACHINE, WEBHOOK_EVENT_MACHINE } from "./modules/payments";
import { PLUGIN_DELIVERY_QUEUE } from "./modules/plugins";

type StateColumn = `${string}.${string}`;

export const MACHINES: Readonly<Record<StateColumn, AnyMachine | readonly AnyMachine[]>> = {
    "orders.status": ORDER_MACHINE,
    "delivery_shipments.status": SHIPMENT_MACHINE,
    // A charge (`full`, `deposit`, `balance`) or a refund record (`refund`), by its type.
    "order_payments.status": [PAYMENT_MACHINE, REFUND_RECORD_MACHINE],
    "warranty_claims.status": WARRANTY_CLAIM_MACHINE,
    "object_records.status": OBJECT_RECORD_MACHINE,
    "cod_tracking.cod_status": COD_MACHINE,
    "product_reviews.status": REVIEW_MACHINE,
    "conversations.status": CONVERSATION_MACHINE,
    "payment_disputes.status": DISPUTE_MACHINE,
    // The hosted sessions of the table. Its off-session command rows are below.
    "payment_session_attempts.status": SESSION_MACHINE,
    "agent_grants.status": GRANT_MACHINE,
    "agent_device_authorizations.status": PAIRING_MACHINE,
    "admin_invitations.status": INVITATION_MACHINE,
    "purchase_orders.status": PURCHASE_ORDER_MACHINE,
    "suppliers.status": SUPPLIER_MACHINE,
    "order_returns.status": RETURN_MACHINE,
    "inventory_transfers.status": INVENTORY_TRANSFER_MACHINE,
    "media.status": MEDIA_MACHINE,
    "media_upload_sessions.state": MEDIA_UPLOAD_MACHINE,
    "refund_attempts.status": REFUND_ATTEMPT_MACHINE,
    "webhook_events.status": WEBHOOK_EVENT_MACHINE,
    // The leased queues: one kernel (utils/leased-queue.ts), each queue its own declaration.
    "event_outbox.status": EVENT_QUEUE.machine,
    "webhook_event_deliveries.status": WEBHOOK_DELIVERY_QUEUE.machine,
    "plugin_event_deliveries.status": PLUGIN_DELIVERY_QUEUE.machine,
    "notification_outbox.status": NOTIFICATION_QUEUE.machine,
    "conversation_channel_photos.status": CHANNEL_PHOTO_QUEUE.machine,
    "tracking_deliveries.status": TRACKING_QUEUE.machine,
    "meta_capi_purchase_outbox.status": META_PURCHASE_QUEUE.machine,
};

export const NOT_MACHINES: Readonly<Record<StateColumn, string>> = {
    "orders.payment_status": "projection of the order's payments (payments/payment-state.ts deriveOrderPaymentState)",
    "orders.fulfillment_status": "projection of the fulfilment ledger (fulfilment/ledger.ts orderFulfilmentStatusSql)",
    "order_refunds.status": "projection of the refund's attempts, kept by triggers",
    "delivery_shipments.raw_status": "the courier's own words",
    "refund_attempts.provider_status": "the provider's own words",
    "notification_delivery_receipts.provider_status": "the provider's own words",
    "auth_otp_delivery_receipts.provider_status": "the provider's own words",
    "sellable_changes.state": "waiting, read, told: the steps of one drain's batch, which takes the row away at its end",
    "customer_marketing_consent_events.state": "append-only history of customer_marketing_consents.state",
    "customer_marketing_consent_events.previous_state": "append-only history of customer_marketing_consents.state",
    "meta_conversions_logs.status": "the outcome of one send, written once",
    "order_receipts.status": "one value (`active`) is ever written",
};

/** What is known about each column's unwritten rules, for whoever declares its machine. */
export const IMPLICIT: Readonly<Record<StateColumn, string>> = {
    // Orders and delivery
    "order_return_commands.status": "idempotency claim: processing, committed",
    "order_support_requests.status": "admin moves are a table (orders/order-support-requests.ts ADMIN_SUPPORT_REQUEST_TRANSITIONS); `withdrawn` has no writer",
    "order_fulfillments.status": "active, voided; guarded writes in fulfilment/ledger.ts",
    "checkout_attempts.status": "only `committed` is ever written; `processing` and `failed` are read but never set",
    "admin_order_create_attempts.status": "claim with a lease: processing, committed, failed",
    "order_payment_recovery_challenges.status": "one-time code: pending, consumed, locked",
    "tax_document_commands.status": "leased command with a sweep (tax/documents.ts)",
    "payment_plans.status": "`deposit_paid` never moves on a refund; only the stale-checkout sweep cancels",
    // Money
    "payouts.status": "forward-only by rank (payouts/payouts.ts) and a trigger",
    "payout_reversals.status": "forward-only by rank and a trigger",
    "customer_payment_methods.status": "active, removed; a re-saved method returns to active",
    "gift_cards.status": "active, disabled; staff or an app disables a card, a refund clawback never does",
    // Stock and supply
    "inventory_locations.status": "active, archived",
    "product_low_stock_alerts.alert_status": "two implementations in inventory/alerts.ts and a third derivation in the list read",
    "digital_assets.status": "draft, ready, archived; guarded by version",
    "digital_asset_uploads.status": "`aborted` means both cancelled and replaced; two writers name the row by id only",
    "digital_licence_keys.status": "available to assigned or revoked, both final",
    // Catalog and content
    "promotions.status": "draft, active, paused, archived; scheduled and expired are derived from dates in three places",
    "price_lists.status": "draft, active",
    "markets.status": "draft, active; the backup market must stay active",
    "sales_channels.status": "mirrors its app's status",
    "categories.status": "publication state with a trash flag",
    "brands.status": "publication state with a trash flag",
    "order_review_requests.status": "scheduled to queued or skipped, by trigger and drain",
    // Queues and jobs not yet on the queue kernel (utils/leased-queue.ts)
    "notification_delivery_receipts.status": "receipt per channel; `delivered` has no writer",
    "auth_otp_delivery_receipts.status": "receipt per sign-in code; its states are guarded in the database and a sweep expires and deletes them",
    "bulk_runs.status": "running, done, failed with a lease; a cancelled app job is stored as failed",
    "plugin_cron_runs.status": "insert-claim with a lease: running, succeeded, failed",
    "plugin_installations.status": "installed, active, disabled, failed; 8 writers with three kinds of guard",
    "webhook_subscriptions.status": "active, disabled with a reason",
    "conversation_channel_messages.status": "receipts move by conversations/channels.ts RECEIPT_FROM",
    // Identity and access
    "agent_artifact_handles.status": "active to consumed, expired or failed; guarded writes",
    "agent_browser_handoffs.status": "active to consumed or expired; also carries approvals",
    "agent_authorization_requests.status": "7 states with a per-state column check; the maintenance job expires an approved request nobody completed",
    "agent_storefront_contexts.status": "`revoked` has no writer",
    "agent_storefront_continuations.status": "`failed` has no writer",
    "admin_setup_claims.status": "claim with a lease",
    "admin_invitations.delivery_status": "pending, sent, failed; unguarded",
    "customer_auth_otp_challenges.status": "one-time code: pending, consumed, locked",
    "customer_marketing_consents.state": "subscribed, unsubscribed, pending; guarded upserts and per-state checks",
};
