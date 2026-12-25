-- See ../0236_unused_order_indexes.sql.
DROP INDEX "product_variants_track_inventory_idx";
--> statement-breakpoint
DROP INDEX "checkout_attempts_status_claim_idx";
--> statement-breakpoint
DROP INDEX "order_tax_snapshots_created_idx";
--> statement-breakpoint
DROP INDEX "orders_payment_queue_idx";
--> statement-breakpoint
DROP INDEX "orders_fulfillment_queue_idx";
--> statement-breakpoint
DROP INDEX "notification_outbox_subject_idx";
--> statement-breakpoint
DROP INDEX "notification_delivery_receipts_subject_created_idx";
--> statement-breakpoint
DROP INDEX "notification_delivery_receipts_subject_channel_idx";
--> statement-breakpoint
DROP INDEX "notification_delivery_receipts_pending_idx";
--> statement-breakpoint
DROP INDEX "notification_delivery_receipts_claim_idx";
--> statement-breakpoint
DROP INDEX "notification_delivery_receipts_provider_message_idx";
--> statement-breakpoint
DROP INDEX "notification_delivery_receipts_provider_status_updated_idx";
--> statement-breakpoint
DROP INDEX "delivery_shipments_provider_status_idx";
--> statement-breakpoint
DROP INDEX "agent_storefront_contexts_last_used_idx";
--> statement-breakpoint
CREATE INDEX "notification_delivery_receipts_provider_failure_idx" ON "notification_delivery_receipts" ("channel","provider","updated_at") WHERE "notification_delivery_receipts"."status" IN ('skipped', 'failed');
--> statement-breakpoint
INSERT INTO scalius_schema_migrations (version, name, source_sha256) VALUES (236, '0236_unused_order_indexes', 'ddcc9561d335cc1449e991d738e9671d1b7ee755a6da1a65cab82732adfe0144');
