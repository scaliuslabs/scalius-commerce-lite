-- A courier's word puts nothing on sale any more: a parcel comes back, and its units with it, once staff have it.
-- `picked_up_at` says the courier has it (the hand-over cannot: a booking records that before anybody picks the
-- parcel up), `returning_at` that it is on its way back.
-- A parcel also had one hand-over for good, voided or not, so a booking cancelled too late and carried after all
-- could not hand its units over again.
-- rewrites delivery_shipments: no row, and no index entry until a parcel comes back
-- rewrites order_fulfillments: two index entries per parcel the store ever handed over, no row
ALTER TABLE `delivery_shipments` ADD `picked_up_at` integer;
--> statement-breakpoint
ALTER TABLE `delivery_shipments` ADD `returning_at` integer;
--> statement-breakpoint
CREATE INDEX `delivery_shipments_returning_idx` ON `delivery_shipments` (`returning_at`) WHERE "delivery_shipments"."returning_at" IS NOT NULL;
--> statement-breakpoint
DROP INDEX `order_fulfillments_shipment_unique`;
--> statement-breakpoint
CREATE UNIQUE INDEX `order_fulfillments_shipment_active_unique` ON `order_fulfillments` (`shipment_id`) WHERE "order_fulfillments"."shipment_id" IS NOT NULL AND "order_fulfillments"."status" = 'active';
--> statement-breakpoint
CREATE INDEX `order_fulfillments_shipment_idx` ON `order_fulfillments` (`shipment_id`) WHERE "order_fulfillments"."shipment_id" IS NOT NULL;
--> statement-breakpoint
INSERT INTO scalius_schema_migrations (version, name, source_sha256) VALUES (285, '0285_parcels_come_back', '062f083f3cf81761b88231c90270c8db77c0e75d23e513f679d18a4c35b30b29');
