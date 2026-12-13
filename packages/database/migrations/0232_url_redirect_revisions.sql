-- URL redirects as stable app resources: each redirect carries a revision
-- that advances with every change of its row (a re-point by another
-- redirect's write included), the `expectedRevision` an update or delete
-- takes. Existing rows start at 1.
ALTER TABLE `url_redirects` ADD `revision` integer DEFAULT 1 NOT NULL;
--> statement-breakpoint
INSERT INTO scalius_schema_migrations (version, name, source_sha256) VALUES (232, '0232_url_redirect_revisions', '1092d8175b9cde55a49eab7ba7f06ff05fff57d9e5ce609942b61fea2c1fefea');
