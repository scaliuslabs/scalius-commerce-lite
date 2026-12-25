-- What a courier and the buyer agreed on, kept: the rate chosen at checkout (its service is booked), and on a parcel
-- what the courier charges for it and its label.
ALTER TABLE `orders` ADD `shipping_rate` text;
--> statement-breakpoint
ALTER TABLE `delivery_shipments` ADD `courier_charge_minor` integer;
--> statement-breakpoint
ALTER TABLE `delivery_shipments` ADD `label_url` text;
--> statement-breakpoint
INSERT INTO scalius_schema_migrations (version, name, source_sha256) VALUES (255, '0255_courier_facts', '127fa0b3377e5edc91ee9219a21b324c087cc3b8390aaf70e9414e8cf4469348');
