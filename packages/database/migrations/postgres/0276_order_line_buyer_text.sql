-- See ../0276_order_line_buyer_text.sql.
ALTER TABLE "order_items" ADD COLUMN "buyer_text" text;
--> statement-breakpoint
INSERT INTO scalius_schema_migrations (version, name, source_sha256) VALUES (276, '0276_order_line_buyer_text', '649099c9911173f342d6330b5c2b4a6f36e8c89d58333ab14affd051780dcde3');
