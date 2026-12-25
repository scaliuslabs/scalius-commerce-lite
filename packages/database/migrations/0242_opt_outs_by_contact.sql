-- An opt-out covers an address on every record that carries it. A newsletter
-- form and a customer import read whether an address opted out before they
-- subscribe it, and an unsubscribe link finds its address's rows, by this index.
CREATE INDEX `customer_marketing_consents_contact_idx` ON `customer_marketing_consents` (`contact`,`channel`);
--> statement-breakpoint
INSERT INTO scalius_schema_migrations (version, name, source_sha256) VALUES (242, '0242_opt_outs_by_contact', '28eabc6c169a1bb049623e653a1562f206ec1065e694ac360d0d3349a07e4f91');
