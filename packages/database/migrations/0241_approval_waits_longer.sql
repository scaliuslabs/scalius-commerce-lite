-- A change an AI connection asks for waits 30 minutes for its owner's approval
-- instead of 5: the owner is told by a push or an email, which takes longer
-- to act on than an open dashboard. A browser continuation keeps its 5.
-- SQLite changes a CHECK only by rebuilding the table; nothing references it.
-- rewrites __new_agent_browser_handoffs: one row per request or continuation not yet swept, each at most minutes old
-- rewrites agent_browser_handoffs: the recreated indexes, one entry per row copied above
CREATE TABLE `__new_agent_browser_handoffs` (
	`id` text PRIMARY KEY NOT NULL,
	`grant_id` text NOT NULL,
	`credential_id` text,
	`owner_user_id` text NOT NULL,
	`resource` text NOT NULL,
	`operation_id` text NOT NULL,
	`authority_revision` integer NOT NULL,
	`encrypted_action` text NOT NULL,
	`status` text DEFAULT 'active' NOT NULL,
	`expires_at` integer NOT NULL,
	`consumed_at` integer,
	`created_at` integer DEFAULT (cast(strftime('%s','now') as int)) NOT NULL,
	`updated_at` integer DEFAULT (cast(strftime('%s','now') as int)) NOT NULL,
	FOREIGN KEY (`grant_id`) REFERENCES `agent_grants`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`credential_id`) REFERENCES `agent_credentials`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`owner_user_id`) REFERENCES `user`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "agent_browser_handoffs_id_shape" CHECK(length("__new_agent_browser_handoffs"."id") = 24 AND substr("__new_agent_browser_handoffs"."id", 1, 4) = 'abh_'),
	CONSTRAINT "agent_browser_handoffs_resource" CHECK("__new_agent_browser_handoffs"."resource" IN ('dashboard', 'storefront')),
	CONSTRAINT "agent_browser_handoffs_operation_id" CHECK(length(trim("__new_agent_browser_handoffs"."operation_id")) BETWEEN 1 AND 240),
	CONSTRAINT "agent_browser_handoffs_authority_revision" CHECK("__new_agent_browser_handoffs"."authority_revision" > 0),
	CONSTRAINT "agent_browser_handoffs_encrypted_action" CHECK(length("__new_agent_browser_handoffs"."encrypted_action") BETWEEN 32 AND 8192),
	CONSTRAINT "agent_browser_handoffs_status" CHECK("__new_agent_browser_handoffs"."status" IN ('active', 'consumed', 'expired')),
	CONSTRAINT "agent_browser_handoffs_expiry" CHECK("__new_agent_browser_handoffs"."expires_at" > "__new_agent_browser_handoffs"."created_at" AND "__new_agent_browser_handoffs"."expires_at" <= "__new_agent_browser_handoffs"."created_at" + CASE WHEN substr("__new_agent_browser_handoffs"."operation_id", 1, 9) = 'approval:' THEN 1800 ELSE 300 END),
	CONSTRAINT "agent_browser_handoffs_state" CHECK((
            "__new_agent_browser_handoffs"."status" IN ('active', 'expired') AND "__new_agent_browser_handoffs"."consumed_at" IS NULL
        ) OR (
            "__new_agent_browser_handoffs"."status" = 'consumed'
            AND "__new_agent_browser_handoffs"."consumed_at" IS NOT NULL
            AND "__new_agent_browser_handoffs"."consumed_at" >= "__new_agent_browser_handoffs"."created_at"
            AND "__new_agent_browser_handoffs"."consumed_at" <= "__new_agent_browser_handoffs"."expires_at"
        ))
);
--> statement-breakpoint
INSERT INTO `__new_agent_browser_handoffs`("id", "grant_id", "credential_id", "owner_user_id", "resource", "operation_id", "authority_revision", "encrypted_action", "status", "expires_at", "consumed_at", "created_at", "updated_at") SELECT "id", "grant_id", "credential_id", "owner_user_id", "resource", "operation_id", "authority_revision", "encrypted_action", "status", "expires_at", "consumed_at", "created_at", "updated_at" FROM `agent_browser_handoffs`;
--> statement-breakpoint
DROP TABLE `agent_browser_handoffs`;
--> statement-breakpoint
ALTER TABLE `__new_agent_browser_handoffs` RENAME TO `agent_browser_handoffs`;
--> statement-breakpoint
CREATE INDEX `agent_browser_handoffs_owner_status_expiry_idx` ON `agent_browser_handoffs` (`owner_user_id`,`status`,`expires_at`);
--> statement-breakpoint
CREATE INDEX `agent_browser_handoffs_grant_status_expiry_idx` ON `agent_browser_handoffs` (`grant_id`,`status`,`expires_at`);
--> statement-breakpoint
CREATE INDEX `agent_browser_handoffs_status_expiry_idx` ON `agent_browser_handoffs` (`status`,`expires_at`);
--> statement-breakpoint
INSERT INTO scalius_schema_migrations (version, name, source_sha256) VALUES (241, '0241_approval_waits_longer', 'b6196dcd25209327199dbe4c90cc64f66a0c8bac64eb496020a94712a520de76');
