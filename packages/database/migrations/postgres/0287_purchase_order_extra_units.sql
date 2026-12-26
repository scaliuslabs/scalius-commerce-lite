-- See ../0287_purchase_order_extra_units.sql.
ALTER TABLE "purchase_order_lines" ADD COLUMN "extra_quantity" bigint DEFAULT 0 NOT NULL
  CONSTRAINT "purchase_order_lines_extra_nonnegative" CHECK("extra_quantity" >= 0);
--> statement-breakpoint
INSERT INTO scalius_schema_migrations (version, name, source_sha256) VALUES (287, '0287_purchase_order_extra_units', 'dae963055692874e1f4cb27b56abfc2d5365109dbd8f250f7ca4d95342a5cefd');
