-- See ../0235_storefront_context_customer_phone.sql.
ALTER TABLE "agent_storefront_contexts" ADD COLUMN "customer_phone" text CONSTRAINT "agent_storefront_contexts_customer_phone_shape" CHECK ("customer_phone" IS NULL OR length("customer_phone") BETWEEN 7 AND 16);
--> statement-breakpoint
INSERT INTO scalius_schema_migrations (version, name, source_sha256) VALUES (235, '0235_storefront_context_customer_phone', '775698cb3c4ece72c8edc49b9e4161921edcb3ac57b1cc9fce4cca724adc377e');
