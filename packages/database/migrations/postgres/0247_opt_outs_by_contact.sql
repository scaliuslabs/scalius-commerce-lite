-- See ../0247_opt_outs_by_contact.sql.
CREATE INDEX "customer_marketing_consents_contact_idx" ON "customer_marketing_consents" ("contact","channel");
--> statement-breakpoint
INSERT INTO scalius_schema_migrations (version, name, source_sha256) VALUES (247, '0247_opt_outs_by_contact', '320501bb664b24eb87601df1cc0467617e73d0c65b695b08f60d85ab739cff8c');
