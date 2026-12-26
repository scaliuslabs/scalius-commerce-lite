-- The papers of a parcel: a PDF a courier app sent with its booking lies in the
-- store's private files and is named here only, or the row says why there is none.
-- The key refuses (restrict) to lose the only name of a file.
CREATE TABLE `shipment_documents` (
	`shipment_id` text NOT NULL,
	`position` integer NOT NULL,
	`kind` text NOT NULL,
	`name` text NOT NULL,
	`object_key` text,
	`url` text,
	`missing` text,
	PRIMARY KEY(`shipment_id`, `position`),
	FOREIGN KEY (`shipment_id`) REFERENCES `delivery_shipments`(`id`) ON UPDATE no action ON DELETE restrict,
	CONSTRAINT "shipment_documents_position_check" CHECK("shipment_documents"."position" BETWEEN 0 AND 4 AND ("shipment_documents"."position" = 0) = ("shipment_documents"."kind" = 'label')),
	CONSTRAINT "shipment_documents_kind_check" CHECK("shipment_documents"."kind" IN ('label', 'commercial_invoice', 'customs_declaration', 'other')),
	CONSTRAINT "shipment_documents_name_length" CHECK(length("shipment_documents"."name") BETWEEN 1 AND 120),
	CONSTRAINT "shipment_documents_object_key_private" CHECK("shipment_documents"."object_key" IS NULL OR substr("shipment_documents"."object_key", 1, 27) = 'private/shipment-documents/'),
	CONSTRAINT "shipment_documents_missing_check" CHECK("shipment_documents"."missing" IS NULL OR "shipment_documents"."missing" IN ('too_large', 'not_pdf', 'bad_link', 'not_stored')),
	CONSTRAINT "shipment_documents_one_place" CHECK(CASE WHEN "shipment_documents"."missing" IS NULL THEN ("shipment_documents"."object_key" IS NULL) <> ("shipment_documents"."url" IS NULL) ELSE "shipment_documents"."url" IS NULL AND ("shipment_documents"."object_key" IS NULL OR "shipment_documents"."missing" = 'not_stored') END)
);
--> statement-breakpoint
-- Erasure deletes these files too: its delete_file tasks may name any private
-- file of the store. SQLite cannot alter a CHECK, so the task table is rebuilt
-- (no foreign key names it).
-- rewrites __new_customer_erasure_tasks: one row per file or saved card an erasure has still to remove, a handful at most: a done task is deleted
-- rewrites customer_erasure_tasks: its two indexes over those same few rows
CREATE TABLE `__new_customer_erasure_tasks` (
	`id` text PRIMARY KEY NOT NULL,
	`customer_id` text NOT NULL,
	`kind` text NOT NULL,
	`provider_id` text,
	`ref` text NOT NULL,
	`attempts` integer DEFAULT 0 NOT NULL,
	`next_attempt_at` integer DEFAULT (cast(strftime('%s','now') as int)) NOT NULL,
	`last_error` text,
	`created_at` integer DEFAULT (cast(strftime('%s','now') as int)) NOT NULL,
	CONSTRAINT "customer_erasure_tasks_kind_check" CHECK("__new_customer_erasure_tasks"."kind" IN ('delete_file', 'detach_payment_method')),
	CONSTRAINT "customer_erasure_tasks_shape" CHECK(("__new_customer_erasure_tasks"."kind" = 'delete_file' AND "__new_customer_erasure_tasks"."provider_id" IS NULL AND substr("__new_customer_erasure_tasks"."ref", 1, 8) = 'private/') OR ("__new_customer_erasure_tasks"."kind" = 'detach_payment_method' AND "__new_customer_erasure_tasks"."provider_id" IS NOT NULL AND length("__new_customer_erasure_tasks"."ref") >= 1)),
	CONSTRAINT "customer_erasure_tasks_attempts_check" CHECK("__new_customer_erasure_tasks"."attempts" >= 0),
	CONSTRAINT "customer_erasure_tasks_last_error_length" CHECK("__new_customer_erasure_tasks"."last_error" IS NULL OR length("__new_customer_erasure_tasks"."last_error") BETWEEN 1 AND 64)
);
--> statement-breakpoint
INSERT INTO `__new_customer_erasure_tasks`("id", "customer_id", "kind", "provider_id", "ref", "attempts", "next_attempt_at", "last_error", "created_at") SELECT "id", "customer_id", "kind", "provider_id", "ref", "attempts", "next_attempt_at", "last_error", "created_at" FROM `customer_erasure_tasks`;
--> statement-breakpoint
DROP TABLE `customer_erasure_tasks`;
--> statement-breakpoint
ALTER TABLE `__new_customer_erasure_tasks` RENAME TO `customer_erasure_tasks`;
--> statement-breakpoint
CREATE INDEX `customer_erasure_tasks_due_idx` ON `customer_erasure_tasks` (`next_attempt_at`);
--> statement-breakpoint
CREATE INDEX `customer_erasure_tasks_customer_idx` ON `customer_erasure_tasks` (`customer_id`);
--> statement-breakpoint
INSERT INTO scalius_schema_migrations (version, name, source_sha256) VALUES (290, '0290_shipment_documents', 'c4644c68016f0315e90cb841bb510c2c13c5608ed78e23ba5a64dde50f72ac63');
