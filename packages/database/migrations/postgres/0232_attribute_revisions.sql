-- See ../0232_attribute_revisions.sql.
ALTER TABLE "attribute_groups" ADD COLUMN "revision" bigint DEFAULT 1 NOT NULL;
--> statement-breakpoint
ALTER TABLE "attribute_values" ADD COLUMN "revision" bigint DEFAULT 1 NOT NULL;
--> statement-breakpoint
ALTER TABLE "categories" ADD COLUMN "attribute_set_revision" bigint DEFAULT 1 NOT NULL;
--> statement-breakpoint
ALTER TABLE "product_attributes" ADD COLUMN "revision" bigint DEFAULT 1 NOT NULL;
--> statement-breakpoint
INSERT INTO scalius_schema_migrations (version, name, source_sha256) VALUES (232, '0232_attribute_revisions', '7b3fe4deace069b01904910cadb8d6d1c2a8c248e0644fe892547be353b61c6a');
