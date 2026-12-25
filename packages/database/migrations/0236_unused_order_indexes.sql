-- Indexes that every order writes and no statement reads. Each was checked
-- against all statements the full test suite runs (about 20,000) with their
-- triggers and foreign keys.
-- - Notification receipts and outbox rows are read by receipt key, outbox row
--   and order; orders by the order list's own indexes; tax snapshots by order.
-- - delivery_shipments (provider_id, status): read only when staff delete a
--   courier account, one pass over the shipments then instead of an entry per
--   shipment and status change.
-- - A provider's latest failures (read before every send) get an index of the
--   failures alone, in time order: a delivered message writes no entry.
-- - product_variants (track_inventory, deleted_at) names nearly every SKU, and
--   SQLite without statistics preferred it to a list of SKU ids: reserving a
--   three-line order read the whole catalogue.
-- rewrites notification_delivery_receipts: one entry of the new index per skipped or failed receipt, bounded by the store's undelivered messages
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
CREATE INDEX `notification_delivery_receipts_provider_failure_idx` ON `notification_delivery_receipts` (`channel`,`provider`,`updated_at`) WHERE "notification_delivery_receipts"."status" IN ('skipped', 'failed');
--> statement-breakpoint
INSERT INTO scalius_schema_migrations (version, name, source_sha256) VALUES (236, '0236_unused_order_indexes', 'ddcc9561d335cc1449e991d738e9671d1b7ee755a6da1a65cab82732adfe0144');
