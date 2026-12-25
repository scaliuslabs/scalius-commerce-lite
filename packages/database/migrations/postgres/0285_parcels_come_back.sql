-- See ../0285_parcels_come_back.sql.
ALTER TABLE "delivery_shipments" ADD COLUMN "picked_up_at" bigint;
--> statement-breakpoint
ALTER TABLE "delivery_shipments" ADD COLUMN "returning_at" bigint;
--> statement-breakpoint
CREATE INDEX "delivery_shipments_returning_idx" ON "delivery_shipments" ("returning_at") WHERE "returning_at" IS NOT NULL;
--> statement-breakpoint
DROP INDEX "order_fulfillments_shipment_unique";
--> statement-breakpoint
CREATE UNIQUE INDEX "order_fulfillments_shipment_active_unique" ON "order_fulfillments" ("shipment_id") WHERE "shipment_id" IS NOT NULL AND "status" = 'active';
--> statement-breakpoint
CREATE INDEX "order_fulfillments_shipment_idx" ON "order_fulfillments" ("shipment_id") WHERE "shipment_id" IS NOT NULL;
--> statement-breakpoint
INSERT INTO scalius_schema_migrations (version, name, source_sha256) VALUES (285, '0285_parcels_come_back', '062f083f3cf81761b88231c90270c8db77c0e75d23e513f679d18a4c35b30b29');
