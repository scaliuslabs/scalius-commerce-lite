-- See ../0242_opt_outs_by_contact.sql.
CREATE INDEX "customer_marketing_consents_contact_idx" ON "customer_marketing_consents" ("contact","channel");
--> statement-breakpoint
INSERT INTO scalius_schema_migrations (version, name, source_sha256) VALUES (242, '0242_opt_outs_by_contact', '28eabc6c169a1bb049623e653a1562f206ec1065e694ac360d0d3349a07e4f91');
