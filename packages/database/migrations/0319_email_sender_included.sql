-- "Cloudflare" used to mean the deployment's own sender (`env.EMAIL`). That one now has the empty name, and
-- "cloudflare" is the merchant's own account with an API token. A store that had it chosen goes on as before.
-- rewrites settings: one row at most, the store's one email document
UPDATE `settings` SET `value` = json_set(`value`, '$.provider', '')
WHERE `category` = 'email' AND `key` = 'document' AND json_extract(`value`, '$.provider') = 'cloudflare' AND coalesce(json_extract(`value`, '$.cloudflareApiToken'), '') = '';
--> statement-breakpoint
INSERT INTO scalius_schema_migrations (version, name, source_sha256) VALUES (319, '0319_email_sender_included', '14f35058f8cd01aef4a3781d0c9726a568ae623e1c29bb1dbca9e2439eaef819');
