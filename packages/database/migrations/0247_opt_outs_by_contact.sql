-- An opt-out covers an address on every record that carries it. A newsletter
-- form and a customer import read whether an address opted out before they
-- subscribe it, and an unsubscribe link finds its address's rows, by this index.
-- rewrites customer_marketing_consents: one entry of the new index per consent row, at most one per customer and channel (three channels)
CREATE INDEX `customer_marketing_consents_contact_idx` ON `customer_marketing_consents` (`contact`,`channel`);
--> statement-breakpoint
INSERT INTO scalius_schema_migrations (version, name, source_sha256) VALUES (247, '0247_opt_outs_by_contact', '320501bb664b24eb87601df1cc0467617e73d0c65b695b08f60d85ab739cff8c');
