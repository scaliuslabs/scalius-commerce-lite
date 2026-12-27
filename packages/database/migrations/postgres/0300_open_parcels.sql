-- See ../0300_open_parcels.sql. max of two bigints is public.max of the SQLite profile (immutable).
CREATE INDEX "delivery_shipments_open_idx" ON "delivery_shipments" (max(coalesce("last_checked", 0), "updated_at")) WHERE "delivery_shipments"."external_id" IS NOT NULL AND "delivery_shipments"."status" IN ('pending','pickup_assigned','picked_up','pickup_failed','in_transit','out_for_delivery','delivery_failed','on_hold','returning','unknown');
--> statement-breakpoint
INSERT INTO scalius_schema_migrations (version, name, source_sha256) VALUES (300, '0300_open_parcels', '31f9ca2a1d6bac3ef001c53e742ab5567ed15984540444adf8e74efb5b6847a9');
