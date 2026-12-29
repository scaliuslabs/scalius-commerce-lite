-- The photos buyers send in a chat channel: the store fetches each from the channel, checks it and keeps it in its
-- private files. One row a photo, written with its message, so a photo on its way is never lost and never kept twice.
-- Empty on every store until a buyer sends one.
CREATE TABLE `conversation_channel_photos` (
	`id` text PRIMARY KEY NOT NULL,
	`message_id` text NOT NULL,
	`conversation_id` text NOT NULL,
	`position` integer NOT NULL,
	`status` text DEFAULT 'pending' NOT NULL,
	`attempts` integer DEFAULT 0 NOT NULL,
	`next_attempt_at` integer DEFAULT (cast(strftime('%s','now') as int)) NOT NULL,
	`claim_id` text,
	`claim_expires_at` integer,
	`last_error` text,
	`kept_at` integer,
	`media_type` text,
	`size_bytes` integer,
	`width` integer,
	`height` integer,
	`created_at` integer DEFAULT (cast(strftime('%s','now') as int)) NOT NULL,
	`updated_at` integer DEFAULT (cast(strftime('%s','now') as int)) NOT NULL,
	FOREIGN KEY (`message_id`) REFERENCES `conversation_messages`(`id`) ON UPDATE no action ON DELETE restrict,
	FOREIGN KEY (`conversation_id`) REFERENCES `conversations`(`id`) ON UPDATE no action ON DELETE restrict,
	CONSTRAINT "conversation_channel_photos_id_shape" CHECK(substr("conversation_channel_photos"."id", 1, 4) = 'att_' AND length("conversation_channel_photos"."id") BETWEEN 12 AND 68),
	CONSTRAINT "conversation_channel_photos_position_check" CHECK("conversation_channel_photos"."position" BETWEEN 0 AND 9),
	CONSTRAINT "conversation_channel_photos_status_check" CHECK("conversation_channel_photos"."status" IN ('pending', 'fetching', 'retrying', 'kept', 'given_up')),
	CONSTRAINT "conversation_channel_photos_kept_shape" CHECK("conversation_channel_photos"."status" <> 'kept' OR ("conversation_channel_photos"."media_type" IS NOT NULL AND "conversation_channel_photos"."size_bytes" IS NOT NULL AND "conversation_channel_photos"."width" IS NOT NULL AND "conversation_channel_photos"."height" IS NOT NULL AND "conversation_channel_photos"."kept_at" IS NOT NULL)),
	CONSTRAINT "conversation_channel_photos_type_check" CHECK("conversation_channel_photos"."media_type" IS NULL OR "conversation_channel_photos"."media_type" IN ('image/webp', 'image/jpeg', 'image/png')),
	CONSTRAINT "conversation_channel_photos_size_bounds" CHECK("conversation_channel_photos"."size_bytes" IS NULL OR "conversation_channel_photos"."size_bytes" BETWEEN 1 AND 5242880),
	CONSTRAINT "conversation_channel_photos_dimensions_positive" CHECK(("conversation_channel_photos"."width" IS NULL OR "conversation_channel_photos"."width" > 0) AND ("conversation_channel_photos"."height" IS NULL OR "conversation_channel_photos"."height" > 0)),
	CONSTRAINT "conversation_channel_photos_error_length" CHECK("conversation_channel_photos"."last_error" IS NULL OR length("conversation_channel_photos"."last_error") <= 200)
);
--> statement-breakpoint
CREATE UNIQUE INDEX `conversation_channel_photos_message_unique` ON `conversation_channel_photos` (`message_id`,`position`);
--> statement-breakpoint
CREATE INDEX `conversation_channel_photos_conversation_idx` ON `conversation_channel_photos` (`conversation_id`,`created_at`);
--> statement-breakpoint
CREATE INDEX `conversation_channel_photos_due_idx` ON `conversation_channel_photos` (`status`,`next_attempt_at`);
--> statement-breakpoint
CREATE INDEX `conversation_channel_photos_claim_idx` ON `conversation_channel_photos` (`status`,`claim_expires_at`);
--> statement-breakpoint
INSERT INTO scalius_schema_migrations (version, name, source_sha256) VALUES (306, '0306_channel_photos', 'be039b85f2f496b31f3df5633bc4a2382f6fba34b49b834da940328e83533483');
