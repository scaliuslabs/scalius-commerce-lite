-- See ../0307_deposit_rest_later.sql.
ALTER TABLE "payment_plans" ADD COLUMN "rest" text COLLATE "C";
--> statement-breakpoint
INSERT INTO scalius_schema_migrations (version, name, source_sha256) VALUES (307, '0307_deposit_rest_later', 'e65e58baccd3a2115b9433df99834a2089a60bdd56db84b93316f82e7cc4115f');