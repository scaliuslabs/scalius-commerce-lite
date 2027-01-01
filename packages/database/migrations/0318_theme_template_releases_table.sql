-- The releases of a template stand in a table of a new name, and the one of the old name goes: a released table keeps
-- its primary key, because old and new code run side by side while a store is updated.
-- rewrites theme_template_releases: one row per app template release the store's theme stands on, at most eight a template
CREATE TABLE `theme_template_releases` (
	`template` text NOT NULL,
	`release` text NOT NULL,
	`plugin_id` text NOT NULL,
	`app_version` text NOT NULL,
	`theme_version` integer NOT NULL,
	`theme` text NOT NULL,
	`source` text NOT NULL,
	`recorded_at` integer DEFAULT (cast(strftime('%s','now') as int)) NOT NULL,
	PRIMARY KEY(`template`, `release`),
	CONSTRAINT "theme_template_releases_template_shape" CHECK(length("theme_template_releases"."template") BETWEEN 3 AND 200 AND instr("theme_template_releases"."template", '/') > 1),
	CONSTRAINT "theme_template_releases_release_shape" CHECK(length("theme_template_releases"."release") BETWEEN 1 AND 32),
	CONSTRAINT "theme_template_releases_source_check" CHECK("theme_template_releases"."source" IN ('apply', 'review', 'update')),
	CONSTRAINT "theme_template_releases_theme_json" CHECK(json_valid("theme_template_releases"."theme") AND json_type("theme_template_releases"."theme") = 'object' AND length("theme_template_releases"."theme") <= 262144),
	CONSTRAINT "theme_template_releases_version_shape" CHECK(length("theme_template_releases"."app_version") BETWEEN 1 AND 80 AND "theme_template_releases"."theme_version" >= 1)
);
--> statement-breakpoint
INSERT INTO `theme_template_releases`("template", "release", "plugin_id", "app_version", "theme_version", "theme", "source", "recorded_at") SELECT "template", "release", "plugin_id", "app_version", "theme_version", "theme", "source", "recorded_at" FROM `theme_template_bases`;
--> statement-breakpoint
DROP TABLE `theme_template_bases`;
--> statement-breakpoint
INSERT INTO scalius_schema_migrations (version, name, source_sha256) VALUES (318, '0318_theme_template_releases_table', '41e071fa5258df6dcf4edff9edc0798fa946c8ace28e434837ac9eff115431fa');
