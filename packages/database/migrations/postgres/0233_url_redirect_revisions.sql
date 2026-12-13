-- See ../0233_url_redirect_revisions.sql.
ALTER TABLE "url_redirects" ADD COLUMN "revision" bigint DEFAULT 1 NOT NULL;
--> statement-breakpoint
INSERT INTO scalius_schema_migrations (version, name, source_sha256) VALUES (233, '0233_url_redirect_revisions', '1092d8175b9cde55a49eab7ba7f06ff05fff57d9e5ce609942b61fea2c1fefea');
