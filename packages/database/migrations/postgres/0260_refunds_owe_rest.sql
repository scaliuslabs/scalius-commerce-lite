-- See ../0260_refunds_owe_rest.sql.
ALTER TABLE "order_refunds" ADD COLUMN "owes_rest" bigint DEFAULT 0 NOT NULL;
--> statement-breakpoint
-- rewrites order_refunds: no entry, no refund has the mark yet
CREATE INDEX "order_refunds_owes_rest_idx" ON "order_refunds" ("order_id") WHERE "order_refunds"."owes_rest" = 1;
--> statement-breakpoint
INSERT INTO scalius_schema_migrations (version, name, source_sha256) VALUES (260, '0260_refunds_owe_rest', '3df66bfd4a63ae85fc50b1e40e6914ed16110256722828422752a5cdfbfe47a0');
