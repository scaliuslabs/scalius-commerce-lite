-- See ../0250_courier_facts.sql.
ALTER TABLE "orders" ADD COLUMN "shipping_rate" text COLLATE "C";
--> statement-breakpoint
ALTER TABLE "delivery_shipments" ADD COLUMN "courier_charge_minor" bigint;
--> statement-breakpoint
ALTER TABLE "delivery_shipments" ADD COLUMN "label_url" text COLLATE "C";
--> statement-breakpoint
INSERT INTO scalius_schema_migrations (version, name, source_sha256) VALUES (250, '0250_courier_facts', '127fa0b3377e5edc91ee9219a21b324c087cc3b8390aaf70e9414e8cf4469348');
