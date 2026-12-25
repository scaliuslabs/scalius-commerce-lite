-- A phone app or card reader a staff member signed in to one app
-- (packages/core/src/auth/app-sign-ins.ts): who typed its code and allowed it,
-- its codes and token as hashes, and when it ends. A new, empty table: no row is rewritten.
CREATE TABLE `app_sign_ins` (
	`id` text PRIMARY KEY NOT NULL,
	`user_id` text NOT NULL,
	`user_code_hash` text NOT NULL,
	`plugin_id` text,
	`device_name` text,
	`device_code_hash` text,
	`token_hash` text,
	`expires_at` integer NOT NULL,
	`allowed_at` integer,
	`refused_at` integer,
	`last_used_at` integer,
	`created_at` integer DEFAULT (cast(strftime('%s','now') as int)) NOT NULL,
	FOREIGN KEY (`user_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`plugin_id`) REFERENCES `plugin_installations`(`plugin_id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "app_sign_ins_device_name_length" CHECK(length("app_sign_ins"."device_name") BETWEEN 1 AND 80),
	CONSTRAINT "app_sign_ins_state" CHECK(("app_sign_ins"."plugin_id" IS NULL) = ("app_sign_ins"."device_code_hash" IS NULL) AND ("app_sign_ins"."plugin_id" IS NULL) = ("app_sign_ins"."device_name" IS NULL) AND ("app_sign_ins"."allowed_at" IS NULL OR ("app_sign_ins"."plugin_id" IS NOT NULL AND "app_sign_ins"."refused_at" IS NULL)) AND ("app_sign_ins"."token_hash" IS NULL OR "app_sign_ins"."allowed_at" IS NOT NULL))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `app_sign_ins_user_code_uq` ON `app_sign_ins` (`user_code_hash`);
--> statement-breakpoint
CREATE UNIQUE INDEX `app_sign_ins_token_uq` ON `app_sign_ins` (`token_hash`);
--> statement-breakpoint
CREATE INDEX `app_sign_ins_user_idx` ON `app_sign_ins` (`user_id`);
--> statement-breakpoint
CREATE INDEX `app_sign_ins_plugin_idx` ON `app_sign_ins` (`plugin_id`);
--> statement-breakpoint
CREATE INDEX `app_sign_ins_expires_idx` ON `app_sign_ins` (`expires_at`);
--> statement-breakpoint
INSERT INTO scalius_schema_migrations (version, name, source_sha256) VALUES (242, '0242_app_sign_ins', 'cdfcf5ed532e6495ddb2c647c5699f52981ef959ed2e2089ecc592738f26485d');
