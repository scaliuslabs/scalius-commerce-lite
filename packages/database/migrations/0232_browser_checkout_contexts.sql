-- Browser checkout onto the server-owned storefront context: a context is
-- owned by exactly one of a buyer agent's grant or a browser (the storefront
-- keeps the browser's token in an HttpOnly cookie; only its SHA-256 is
-- stored). Its lines carry buyer inputs and purchase options, its discount
-- codes are a list and it keeps the presence the buyer shops on.
--
-- SQLite cannot drop grant_id's NOT NULL in place, so the context table is
-- rebuilt. Its two child tables are rebuilt with it, pointing at the new
-- table, because dropping a parent with ON DELETE CASCADE children deletes
-- them (the agents' order grants would be lost); the final rename rewrites
-- their references (the 0215 pattern). Every index is recreated as it stood.
-- An agent context's single discount code becomes a one-code list.
-- rewrites __new_agent_storefront_contexts: one row per storefront context, bounded by live agent contexts (each expires within a day)
-- rewrites __new_agent_storefront_continuations: one row per continuation, bounded by the contexts' short-lived handoffs
-- rewrites __new_agent_storefront_order_grants: one row per order an agent context placed or recovered
-- rewrites agent_storefront_contexts: the recreated indexes, one entry per context row copied above
-- rewrites agent_storefront_continuations: the recreated indexes, one entry per continuation row copied above
-- rewrites agent_storefront_order_grants: the recreated indexes, one entry per order grant row copied above
CREATE TABLE `__new_agent_storefront_contexts` (
	`id` text PRIMARY KEY NOT NULL,
	`grant_id` text,
	`browser_token_hash` text,
	`status` text DEFAULT 'active' NOT NULL,
	`revision` integer DEFAULT 1 NOT NULL,
	`cart_json` text DEFAULT '[]' NOT NULL,
	`discount_codes_json` text DEFAULT '[]' NOT NULL,
	`presence` text,
	`country_code` text,
	`city_id` text,
	`zone_id` text,
	`area_id` text,
	`admin_area` text,
	`postal_code` text,
	`shipping_method_id` text,
	`customer_session_token_hash` text,
	`expires_at` integer NOT NULL,
	`last_used_at` integer,
	`closed_at` integer,
	`created_at` integer DEFAULT (cast(strftime('%s','now') as int)) NOT NULL,
	`updated_at` integer DEFAULT (cast(strftime('%s','now') as int)) NOT NULL,
	FOREIGN KEY (`grant_id`) REFERENCES `agent_grants`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`customer_session_token_hash`) REFERENCES `customer_sessions`(`token_hash`) ON UPDATE no action ON DELETE set null,
	CONSTRAINT "agent_storefront_contexts_id_shape" CHECK(length("__new_agent_storefront_contexts"."id") = 24 AND substr("__new_agent_storefront_contexts"."id", 1, 4) = 'asc_'),
	CONSTRAINT "agent_storefront_contexts_owner" CHECK(("__new_agent_storefront_contexts"."grant_id" IS NULL) <> ("__new_agent_storefront_contexts"."browser_token_hash" IS NULL)),
	CONSTRAINT "agent_storefront_contexts_browser_token_shape" CHECK("__new_agent_storefront_contexts"."browser_token_hash" IS NULL OR (length("__new_agent_storefront_contexts"."browser_token_hash") = 64 AND "__new_agent_storefront_contexts"."browser_token_hash" NOT GLOB '*[^0-9a-f]*')),
	CONSTRAINT "agent_storefront_contexts_discount_codes_json" CHECK(json_valid("__new_agent_storefront_contexts"."discount_codes_json") AND json_type("__new_agent_storefront_contexts"."discount_codes_json") = 'array' AND json_array_length("__new_agent_storefront_contexts"."discount_codes_json") BETWEEN 0 AND 10 AND length("__new_agent_storefront_contexts"."discount_codes_json") BETWEEN 2 AND 2048),
	CONSTRAINT "agent_storefront_contexts_presence_shape" CHECK("__new_agent_storefront_contexts"."presence" IS NULL OR length("__new_agent_storefront_contexts"."presence") BETWEEN 2 AND 16),
	CONSTRAINT "agent_storefront_contexts_status" CHECK("__new_agent_storefront_contexts"."status" IN ('active', 'closed', 'expired', 'revoked')),
	CONSTRAINT "agent_storefront_contexts_revision" CHECK("__new_agent_storefront_contexts"."revision" >= 1),
	CONSTRAINT "agent_storefront_contexts_cart_json" CHECK(json_valid("__new_agent_storefront_contexts"."cart_json") AND json_type("__new_agent_storefront_contexts"."cart_json") = 'array' AND json_array_length("__new_agent_storefront_contexts"."cart_json") BETWEEN 0 AND 99 AND length("__new_agent_storefront_contexts"."cart_json") BETWEEN 2 AND 524288),
	CONSTRAINT "agent_storefront_contexts_expiry" CHECK("__new_agent_storefront_contexts"."expires_at" > "__new_agent_storefront_contexts"."created_at"),
	CONSTRAINT "agent_storefront_contexts_country_shape" CHECK("__new_agent_storefront_contexts"."country_code" IS NULL OR (length("__new_agent_storefront_contexts"."country_code") = 2 AND "__new_agent_storefront_contexts"."country_code" NOT GLOB '*[^A-Z]*')),
	CONSTRAINT "agent_storefront_contexts_close_state" CHECK((
            "__new_agent_storefront_contexts"."status" = 'active' AND "__new_agent_storefront_contexts"."closed_at" IS NULL
        ) OR (
            "__new_agent_storefront_contexts"."status" <> 'active' AND "__new_agent_storefront_contexts"."closed_at" IS NOT NULL
        ))
);
--> statement-breakpoint
INSERT INTO `__new_agent_storefront_contexts`("id", "grant_id", "status", "revision", "cart_json", "country_code", "city_id", "zone_id", "area_id", "admin_area", "postal_code", "shipping_method_id", "customer_session_token_hash", "expires_at", "last_used_at", "closed_at", "created_at", "updated_at", "discount_codes_json") SELECT "id", "grant_id", "status", "revision", "cart_json", "country_code", "city_id", "zone_id", "area_id", "admin_area", "postal_code", "shipping_method_id", "customer_session_token_hash", "expires_at", "last_used_at", "closed_at", "created_at", "updated_at", CASE WHEN "discount_code" IS NULL THEN '[]' ELSE json_array("discount_code") END FROM `agent_storefront_contexts`;
--> statement-breakpoint
CREATE TABLE `__new_agent_storefront_continuations` (
	`id` text PRIMARY KEY NOT NULL,
	`context_id` text NOT NULL,
	`kind` text NOT NULL,
	`order_id` text,
	`payment_attempt_id` text,
	`status` text DEFAULT 'pending' NOT NULL,
	`expires_at` integer NOT NULL,
	`bootstrap_code_hash` text,
	`bootstrap_claimed_at` integer,
	`safe_result_json` text,
	`completed_at` integer,
	`created_at` integer DEFAULT (cast(strftime('%s','now') as int)) NOT NULL,
	`updated_at` integer DEFAULT (cast(strftime('%s','now') as int)) NOT NULL,
	FOREIGN KEY (`context_id`) REFERENCES `__new_agent_storefront_contexts`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`order_id`) REFERENCES `orders`(`id`) ON UPDATE no action ON DELETE set null,
	FOREIGN KEY (`payment_attempt_id`) REFERENCES `payment_session_attempts`(`id`) ON UPDATE no action ON DELETE set null,
	CONSTRAINT "agent_storefront_continuations_id_shape" CHECK(length("__new_agent_storefront_continuations"."id") = 24 AND substr("__new_agent_storefront_continuations"."id", 1, 4) = 'acn_'),
	CONSTRAINT "agent_storefront_continuations_kind" CHECK("__new_agent_storefront_continuations"."kind" IN ('customer_auth', 'payment', 'payment_recovery')),
	CONSTRAINT "agent_storefront_continuations_status" CHECK("__new_agent_storefront_continuations"."status" IN ('pending', 'complete', 'expired', 'failed')),
	CONSTRAINT "agent_storefront_continuations_expiry" CHECK("__new_agent_storefront_continuations"."expires_at" > "__new_agent_storefront_continuations"."created_at"),
	CONSTRAINT "agent_storefront_continuations_bootstrap_hash" CHECK("__new_agent_storefront_continuations"."bootstrap_code_hash" IS NULL OR (
            length("__new_agent_storefront_continuations"."bootstrap_code_hash") = 64
            AND "__new_agent_storefront_continuations"."bootstrap_code_hash" NOT GLOB '*[^0-9a-f]*'
        )),
	CONSTRAINT "agent_storefront_continuations_bootstrap_claim_time" CHECK("__new_agent_storefront_continuations"."bootstrap_claimed_at" IS NULL OR (
            "__new_agent_storefront_continuations"."bootstrap_claimed_at" >= "__new_agent_storefront_continuations"."created_at"
            AND "__new_agent_storefront_continuations"."bootstrap_claimed_at" <= "__new_agent_storefront_continuations"."expires_at"
        )),
	CONSTRAINT "agent_storefront_continuations_bootstrap_state" CHECK((
            "__new_agent_storefront_continuations"."status" = 'pending'
            AND (
                ("__new_agent_storefront_continuations"."bootstrap_code_hash" IS NOT NULL AND "__new_agent_storefront_continuations"."bootstrap_claimed_at" IS NULL)
                OR ("__new_agent_storefront_continuations"."bootstrap_code_hash" IS NULL AND "__new_agent_storefront_continuations"."bootstrap_claimed_at" IS NOT NULL)
            )
        ) OR (
            "__new_agent_storefront_continuations"."status" <> 'pending'
            AND "__new_agent_storefront_continuations"."bootstrap_code_hash" IS NULL
        )),
	CONSTRAINT "agent_storefront_continuations_result_json" CHECK("__new_agent_storefront_continuations"."safe_result_json" IS NULL OR (json_valid("__new_agent_storefront_continuations"."safe_result_json") AND json_type("__new_agent_storefront_continuations"."safe_result_json") = 'object' AND length("__new_agent_storefront_continuations"."safe_result_json") BETWEEN 2 AND 8192)),
	CONSTRAINT "agent_storefront_continuations_completion_state" CHECK((
            "__new_agent_storefront_continuations"."status" = 'pending'
            AND "__new_agent_storefront_continuations"."completed_at" IS NULL
            AND "__new_agent_storefront_continuations"."safe_result_json" IS NULL
        ) OR (
            "__new_agent_storefront_continuations"."status" <> 'pending'
            AND "__new_agent_storefront_continuations"."completed_at" IS NOT NULL
        ))
);
--> statement-breakpoint
INSERT INTO `__new_agent_storefront_continuations`("id", "context_id", "kind", "order_id", "payment_attempt_id", "status", "expires_at", "bootstrap_code_hash", "bootstrap_claimed_at", "safe_result_json", "completed_at", "created_at", "updated_at") SELECT "id", "context_id", "kind", "order_id", "payment_attempt_id", "status", "expires_at", "bootstrap_code_hash", "bootstrap_claimed_at", "safe_result_json", "completed_at", "created_at", "updated_at" FROM `agent_storefront_continuations`;
--> statement-breakpoint
CREATE TABLE `__new_agent_storefront_order_grants` (
	`context_id` text NOT NULL,
	`order_id` text NOT NULL,
	`authority_kind` text NOT NULL,
	`expires_at` integer NOT NULL,
	`created_at` integer DEFAULT (cast(strftime('%s','now') as int)) NOT NULL,
	PRIMARY KEY(`context_id`, `order_id`),
	FOREIGN KEY (`context_id`) REFERENCES `__new_agent_storefront_contexts`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`order_id`) REFERENCES `orders`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "agent_storefront_order_grants_authority_kind" CHECK("__new_agent_storefront_order_grants"."authority_kind" IN ('created', 'recovered', 'customer')),
	CONSTRAINT "agent_storefront_order_grants_expiry" CHECK("__new_agent_storefront_order_grants"."expires_at" > "__new_agent_storefront_order_grants"."created_at")
);
--> statement-breakpoint
INSERT INTO `__new_agent_storefront_order_grants`("context_id", "order_id", "authority_kind", "expires_at", "created_at") SELECT "context_id", "order_id", "authority_kind", "expires_at", "created_at" FROM `agent_storefront_order_grants`;
--> statement-breakpoint
DROP TABLE `agent_storefront_continuations`;
--> statement-breakpoint
DROP TABLE `agent_storefront_order_grants`;
--> statement-breakpoint
DROP TABLE `agent_storefront_contexts`;
--> statement-breakpoint
ALTER TABLE `__new_agent_storefront_contexts` RENAME TO `agent_storefront_contexts`;
--> statement-breakpoint
ALTER TABLE `__new_agent_storefront_continuations` RENAME TO `agent_storefront_continuations`;
--> statement-breakpoint
ALTER TABLE `__new_agent_storefront_order_grants` RENAME TO `agent_storefront_order_grants`;
--> statement-breakpoint
CREATE INDEX `agent_storefront_contexts_grant_status_idx` ON `agent_storefront_contexts` (`grant_id`,`status`);
--> statement-breakpoint
CREATE UNIQUE INDEX `agent_storefront_contexts_browser_token_idx` ON `agent_storefront_contexts` (`browser_token_hash`);
--> statement-breakpoint
CREATE INDEX `agent_storefront_contexts_status_expiry_idx` ON `agent_storefront_contexts` (`status`,`expires_at`);
--> statement-breakpoint
CREATE INDEX `agent_storefront_contexts_customer_session_idx` ON `agent_storefront_contexts` (`customer_session_token_hash`);
--> statement-breakpoint
CREATE INDEX `agent_storefront_contexts_last_used_idx` ON `agent_storefront_contexts` (`last_used_at`);
--> statement-breakpoint
CREATE INDEX `agent_storefront_continuations_context_status_idx` ON `agent_storefront_continuations` (`context_id`,`status`);
--> statement-breakpoint
CREATE INDEX `agent_storefront_continuations_status_expiry_idx` ON `agent_storefront_continuations` (`status`,`expires_at`);
--> statement-breakpoint
CREATE INDEX `agent_storefront_continuations_order_idx` ON `agent_storefront_continuations` (`order_id`);
--> statement-breakpoint
CREATE INDEX `agent_storefront_continuations_payment_attempt_idx` ON `agent_storefront_continuations` (`payment_attempt_id`);
--> statement-breakpoint
CREATE INDEX `agent_storefront_order_grants_order_expiry_idx` ON `agent_storefront_order_grants` (`order_id`,`expires_at`);
--> statement-breakpoint
CREATE INDEX `agent_storefront_order_grants_expiry_idx` ON `agent_storefront_order_grants` (`expires_at`);
--> statement-breakpoint
INSERT INTO `scalius_schema_migrations` (`version`, `name`, `source_sha256`) VALUES (232, '0232_browser_checkout_contexts', 'cfbe3541bbb8eb01abd951eb0b0cb12671a773cd9f98d288ab458e26bd04d990');
