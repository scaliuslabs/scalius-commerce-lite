-- See ../0318_theme_template_releases_table.sql.
CREATE TABLE "theme_template_releases" (
	"template" text COLLATE "C" NOT NULL,
	"release" text COLLATE "C" NOT NULL,
	"plugin_id" text COLLATE "C" NOT NULL,
	"app_version" text COLLATE "C" NOT NULL,
	"theme_version" bigint NOT NULL,
	"theme" text COLLATE "C" NOT NULL,
	"source" text COLLATE "C" NOT NULL,
	"recorded_at" bigint DEFAULT (cast(strftime('%s','now') as bigint)) NOT NULL,
	PRIMARY KEY ("template", "release"),
	CONSTRAINT "theme_template_releases_template_shape" CHECK(length("theme_template_releases"."template") BETWEEN 3 AND 200 AND position('/' in "theme_template_releases"."template") > 1),
	CONSTRAINT "theme_template_releases_release_shape" CHECK(length("theme_template_releases"."release") BETWEEN 1 AND 32),
	CONSTRAINT "theme_template_releases_source_check" CHECK("theme_template_releases"."source" IN ('apply', 'review', 'update')),
	CONSTRAINT "theme_template_releases_theme_json" CHECK(json_valid("theme_template_releases"."theme") AND json_type("theme_template_releases"."theme") = 'object' AND length("theme_template_releases"."theme") <= 262144),
	CONSTRAINT "theme_template_releases_version_shape" CHECK(length("theme_template_releases"."app_version") BETWEEN 1 AND 80 AND "theme_template_releases"."theme_version" >= 1)
);
--> statement-breakpoint
-- also reads a table without the column
INSERT INTO "theme_template_releases" ("template", "release", "plugin_id", "app_version", "theme_version", "theme", "source", "recorded_at")
SELECT "template", coalesce(to_jsonb("theme_template_bases") ->> 'release', 'kept'), "plugin_id", "app_version", "theme_version", "theme", "source", "recorded_at"
FROM "theme_template_bases";
--> statement-breakpoint
DROP TABLE "theme_template_bases";
--> statement-breakpoint
INSERT INTO scalius_schema_migrations (version, name, source_sha256) VALUES (318, '0318_theme_template_releases_table', '41e071fa5258df6dcf4edff9edc0798fa946c8ace28e434837ac9eff115431fa');
