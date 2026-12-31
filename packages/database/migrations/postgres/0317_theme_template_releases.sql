-- See ../0317_theme_template_releases.sql.
ALTER TABLE "theme_template_bases" ADD COLUMN "release" text COLLATE "C" DEFAULT 'kept' NOT NULL;
--> statement-breakpoint
ALTER TABLE "theme_template_bases" ALTER COLUMN "release" DROP DEFAULT;
--> statement-breakpoint
ALTER TABLE "theme_template_bases" ADD CONSTRAINT "theme_template_bases_release_shape" CHECK (length("release") BETWEEN 1 AND 32);
--> statement-breakpoint
ALTER TABLE "theme_template_bases" DROP CONSTRAINT "theme_template_bases_pkey";
--> statement-breakpoint
ALTER TABLE "theme_template_bases" ADD PRIMARY KEY ("template", "release");
--> statement-breakpoint
INSERT INTO scalius_schema_migrations (version, name, source_sha256) VALUES (317, '0317_theme_template_releases', '8c36a46c95e84e8fc4026de55b3f16086d3da0490f24e530372398a8f367a078');
