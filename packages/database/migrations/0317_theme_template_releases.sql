-- A theme document names the release of its app's template it stands on (`apps.templateRelease`), so the live theme,
-- the draft, a restore point and a remembered design may each stand on another: a template keeps one row a release
-- instead of one in all. The row a store has stays, for documents that name none yet.
-- rewrites __new_theme_template_bases: one row per app template the store's theme uses, copied once for the new key
CREATE TABLE `__new_theme_template_bases` (
	`template` text NOT NULL,
	`release` text NOT NULL,
	`plugin_id` text NOT NULL,
	`app_version` text NOT NULL,
	`theme_version` integer NOT NULL,
	`theme` text NOT NULL,
	`source` text NOT NULL,
	`recorded_at` integer DEFAULT (cast(strftime('%s','now') as int)) NOT NULL,
	PRIMARY KEY(`template`, `release`),
	CONSTRAINT "theme_template_bases_template_shape" CHECK(length("__new_theme_template_bases"."template") BETWEEN 3 AND 200 AND instr("__new_theme_template_bases"."template", '/') > 1),
	CONSTRAINT "theme_template_bases_release_shape" CHECK(length("__new_theme_template_bases"."release") BETWEEN 1 AND 32),
	CONSTRAINT "theme_template_bases_source_check" CHECK("__new_theme_template_bases"."source" IN ('apply', 'review', 'update')),
	CONSTRAINT "theme_template_bases_theme_json" CHECK(json_valid("__new_theme_template_bases"."theme") AND json_type("__new_theme_template_bases"."theme") = 'object' AND length("__new_theme_template_bases"."theme") <= 262144),
	CONSTRAINT "theme_template_bases_version_shape" CHECK(length("__new_theme_template_bases"."app_version") BETWEEN 1 AND 80 AND "__new_theme_template_bases"."theme_version" >= 1)
);
--> statement-breakpoint
INSERT INTO `__new_theme_template_bases`("template", "release", "plugin_id", "app_version", "theme_version", "theme", "source", "recorded_at") SELECT "template", 'kept', "plugin_id", "app_version", "theme_version", "theme", "source", "recorded_at" FROM `theme_template_bases`;
--> statement-breakpoint
DROP TABLE `theme_template_bases`;
--> statement-breakpoint
ALTER TABLE `__new_theme_template_bases` RENAME TO `theme_template_bases`;
--> statement-breakpoint
INSERT INTO scalius_schema_migrations (version, name, source_sha256) VALUES (317, '0317_theme_template_releases', '8c36a46c95e84e8fc4026de55b3f16086d3da0490f24e530372398a8f367a078');
