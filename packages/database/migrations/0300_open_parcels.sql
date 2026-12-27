-- Parcels a courier still carries, the longest without news first, so the status walk reads only those: a settled
-- parcel and the store's own courier (no id of a courier's) are not in it.
-- rewrites delivery_shipments: one entry of the new index per parcel a courier still carries; no parcel row changes
CREATE INDEX `delivery_shipments_open_idx` ON `delivery_shipments` (max(coalesce(`last_checked`, 0), `updated_at`)) WHERE "delivery_shipments"."external_id" IS NOT NULL AND "delivery_shipments"."status" IN ('pending','pickup_assigned','picked_up','pickup_failed','in_transit','out_for_delivery','delivery_failed','on_hold','returning','unknown');
--> statement-breakpoint
INSERT INTO scalius_schema_migrations (version, name, source_sha256) VALUES (300, '0300_open_parcels', '31f9ca2a1d6bac3ef001c53e742ab5567ed15984540444adf8e74efb5b6847a9');
