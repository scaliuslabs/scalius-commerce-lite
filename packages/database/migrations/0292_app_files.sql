-- The files apps make: `ctx.files.create` and `append` (schema/app-files.ts). Empty on every store until an app makes one.
CREATE TABLE `app_files` (
	`id` text PRIMARY KEY NOT NULL,
	`plugin_id` text NOT NULL,
	`name` text NOT NULL,
	`media_type` text NOT NULL,
	`pieces_json` text DEFAULT '[]' NOT NULL,
	`size_bytes` integer DEFAULT 0 NOT NULL,
	`revision` integer DEFAULT 0 NOT NULL,
	`step` text,
	`step_started_at` integer,
	`step_pieces` integer,
	`created_at` integer DEFAULT (cast(strftime('%s','now') as int)) NOT NULL,
	`expires_at` integer NOT NULL,
	CONSTRAINT "app_files_id_shape" CHECK(substr("app_files"."id", 1, 4) = 'fil_' AND length("app_files"."id") = 28),
	CONSTRAINT "app_files_app_shape" CHECK(length("app_files"."plugin_id") BETWEEN 3 AND 100),
	CONSTRAINT "app_files_name_length" CHECK(length("app_files"."name") BETWEEN 1 AND 120),
	CONSTRAINT "app_files_pieces_shape" CHECK(json_valid("app_files"."pieces_json") AND json_type("app_files"."pieces_json") = 'array' AND length("app_files"."pieces_json") <= 32768),
	CONSTRAINT "app_files_size_whole" CHECK("app_files"."size_bytes" >= 0 AND "app_files"."revision" >= 0),
	CONSTRAINT "app_files_step_shape" CHECK(("app_files"."step" IS NULL) = ("app_files"."step_started_at" IS NULL) AND ("app_files"."step" IS NULL) = ("app_files"."step_pieces" IS NULL))
);
--> statement-breakpoint
CREATE INDEX `app_files_app_idx` ON `app_files` (`plugin_id`,`expires_at`,`size_bytes`);
--> statement-breakpoint
CREATE INDEX `app_files_expiry_idx` ON `app_files` (`expires_at`);
--> statement-breakpoint
INSERT INTO scalius_schema_migrations (version, name, source_sha256) VALUES (292, '0292_app_files', '903926213f1cb4f35beea34c475f691c5305ce3532e8ea19314807bff76a4251');
