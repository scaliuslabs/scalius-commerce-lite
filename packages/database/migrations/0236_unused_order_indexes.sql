-- Indexes that every order writes and no statement reads. Each was checked
-- against all statements the full test suite runs (about 20,000) with their
-- triggers and foreign keys.
-- - Notification receipts and outbox rows are read by receipt key, outbox row
--   and order; orders by the order list's own indexes; tax snapshots by order.
-- - delivery_shipments (provider_id, status): read only when staff delete a
--   courier account, one pass over the shipments then instead of an entry per
--   shipment and status change.
-- - product_variants (track_inventory, deleted_at) names nearly every SKU, and
--   SQLite without statistics preferred it to a list of SKU ids: reserving a
--   three-line order read the whole catalogue.
DROP INDEX `product_variants_track_inventory_idx`;
--> statement-breakpoint
DROP INDEX `checkout_attempts_status_claim_idx`;
--> statement-breakpoint
DROP INDEX `order_tax_snapshots_created_idx`;
--> statement-breakpoint
DROP INDEX `orders_payment_queue_idx`;
--> statement-breakpoint
DROP INDEX `orders_fulfillment_queue_idx`;
--> statement-breakpoint
DROP INDEX `notification_outbox_subject_idx`;
--> statement-breakpoint
DROP INDEX `notification_delivery_receipts_subject_created_idx`;
--> statement-breakpoint
DROP INDEX `notification_delivery_receipts_subject_channel_idx`;
--> statement-breakpoint
DROP INDEX `notification_delivery_receipts_pending_idx`;
--> statement-breakpoint
DROP INDEX `notification_delivery_receipts_claim_idx`;
--> statement-breakpoint
DROP INDEX `notification_delivery_receipts_provider_message_idx`;
--> statement-breakpoint
DROP INDEX `notification_delivery_receipts_provider_status_updated_idx`;
--> statement-breakpoint
DROP INDEX `delivery_shipments_provider_status_idx`;
--> statement-breakpoint
DROP INDEX `agent_storefront_contexts_last_used_idx`;
--> statement-breakpoint
INSERT INTO scalius_schema_migrations (version, name, source_sha256) VALUES (236, '0236_unused_order_indexes', '72036fb6b17abc29a132cc01b90ad260d52a85f9d6db9cec5155a189efd34d0f');
