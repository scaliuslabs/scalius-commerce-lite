-- Order editing. A line an edit takes off an order goes, and its records stay true without it:
-- - the record of a discount keeps naming the line it was on, so it has no foreign key to it any more;
-- - what units that left took of a recorded discount is a row of its own, for the record never changes;
-- - a parcel called off before it left holds nothing, so it may forget a line the order no longer has.
-- What was agreed before an edit outlives it: the deposit of a payment plan is kept as agreed, whatever the total is meanwhile,
-- and a refund that did not go back says how much of it a later refund, "Keep the rest" or an edit took the place of.
-- rewrites __new_order_discount_allocations: one row per discounted line of the store's orders, copied once to drop the foreign key
-- rewrites order_discount_allocations: the four indexes of those same rows
-- rewrites refund_attempts: refunds that failed and were made again, few in any store
-- rewrites payment_plans: one row per order that was asked for a deposit, once
DROP TRIGGER `promotion_redemptions_allocation_guard`;
--> statement-breakpoint
CREATE TABLE `order_discount_reductions` (
	`id` text PRIMARY KEY NOT NULL,
	`order_id` text NOT NULL,
	`amendment_id` text NOT NULL,
	`source_id` text NOT NULL,
	`order_item_id` text,
	`amount_minor` integer NOT NULL,
	`created_at` integer DEFAULT (cast(strftime('%s','now') as int)) NOT NULL,
	FOREIGN KEY (`order_id`) REFERENCES `orders`(`id`) ON UPDATE no action ON DELETE restrict,
	FOREIGN KEY (`amendment_id`) REFERENCES `order_amendments`(`id`) ON UPDATE no action ON DELETE restrict,
	CONSTRAINT "order_discount_reductions_amount_positive" CHECK("order_discount_reductions"."amount_minor" > 0)
);
--> statement-breakpoint
CREATE INDEX `order_discount_reductions_order_idx` ON `order_discount_reductions` (`order_id`,`source_id`);
--> statement-breakpoint
CREATE INDEX `order_discount_reductions_amendment_idx` ON `order_discount_reductions` (`amendment_id`);
--> statement-breakpoint
CREATE TABLE `__new_order_discount_allocations` (
	`id` text PRIMARY KEY NOT NULL,
	`order_id` text NOT NULL,
	`order_item_id` text,
	`promotion_id` text NOT NULL,
	`effect_id` text NOT NULL,
	`promotion_revision` integer NOT NULL,
	`evaluator_version` integer NOT NULL,
	`method` text NOT NULL,
	`promotion_name` text NOT NULL,
	`promotion_code` text,
	`effect_kind` text NOT NULL,
	`target` text NOT NULL,
	`currency_code` text NOT NULL,
	`base_amount_minor` integer NOT NULL,
	`discount_amount_minor` integer NOT NULL,
	`quantity` integer,
	`created_at` integer DEFAULT (cast(strftime('%s','now') as int)) NOT NULL,
	FOREIGN KEY (`order_id`) REFERENCES `orders`(`id`) ON UPDATE no action ON DELETE restrict,
	FOREIGN KEY (`promotion_id`) REFERENCES `promotions`(`id`) ON UPDATE no action ON DELETE restrict,
	FOREIGN KEY (`effect_id`) REFERENCES `promotion_effects`(`id`) ON UPDATE no action ON DELETE restrict,
	CONSTRAINT "order_discount_allocations_method_valid" CHECK("__new_order_discount_allocations"."method" IN ('automatic', 'code')),
	CONSTRAINT "order_discount_allocations_effect_kind_valid" CHECK("__new_order_discount_allocations"."effect_kind" IN ('percentage_off', 'fixed_amount_off', 'free')),
	CONSTRAINT "order_discount_allocations_target_valid" CHECK("__new_order_discount_allocations"."target" IN ('line', 'order', 'shipping')),
	CONSTRAINT "order_discount_allocations_promotion_revision_positive" CHECK("__new_order_discount_allocations"."promotion_revision" >= 1),
	CONSTRAINT "order_discount_allocations_evaluator_version_positive" CHECK("__new_order_discount_allocations"."evaluator_version" >= 1),
	CONSTRAINT "order_discount_allocations_name_length" CHECK(length(trim("__new_order_discount_allocations"."promotion_name")) BETWEEN 1 AND 160),
	CONSTRAINT "order_discount_allocations_code_shape" CHECK((
            ("__new_order_discount_allocations"."method" = 'automatic' AND "__new_order_discount_allocations"."promotion_code" IS NULL)
            OR
            ("__new_order_discount_allocations"."method" = 'code'
                AND "__new_order_discount_allocations"."promotion_code" IS NOT NULL
                AND length("__new_order_discount_allocations"."promotion_code") BETWEEN 3 AND 50
                AND "__new_order_discount_allocations"."promotion_code" = upper(trim("__new_order_discount_allocations"."promotion_code")))
        )),
	CONSTRAINT "order_discount_allocations_target_shape" CHECK((
            ("__new_order_discount_allocations"."target" IN ('line', 'order')
                AND "__new_order_discount_allocations"."order_item_id" IS NOT NULL
                AND "__new_order_discount_allocations"."quantity" IS NOT NULL
                AND "__new_order_discount_allocations"."quantity" > 0)
            OR
            ("__new_order_discount_allocations"."target" = 'shipping' AND "__new_order_discount_allocations"."order_item_id" IS NULL AND "__new_order_discount_allocations"."quantity" IS NULL)
        )),
	CONSTRAINT "order_discount_allocations_currency_shape" CHECK(length("__new_order_discount_allocations"."currency_code") = 3
            AND "__new_order_discount_allocations"."currency_code" = upper("__new_order_discount_allocations"."currency_code")
            AND "__new_order_discount_allocations"."currency_code" NOT GLOB '*[^A-Z]*'),
	CONSTRAINT "order_discount_allocations_amount_shape" CHECK("__new_order_discount_allocations"."base_amount_minor" > 0
            AND "__new_order_discount_allocations"."discount_amount_minor" > 0
            AND "__new_order_discount_allocations"."discount_amount_minor" <= "__new_order_discount_allocations"."base_amount_minor")
);
--> statement-breakpoint
INSERT INTO `__new_order_discount_allocations`("id", "order_id", "order_item_id", "promotion_id", "effect_id", "promotion_revision", "evaluator_version", "method", "promotion_name", "promotion_code", "effect_kind", "target", "currency_code", "base_amount_minor", "discount_amount_minor", "quantity", "created_at") SELECT "id", "order_id", "order_item_id", "promotion_id", "effect_id", "promotion_revision", "evaluator_version", "method", "promotion_name", "promotion_code", "effect_kind", "target", "currency_code", "base_amount_minor", "discount_amount_minor", "quantity", "created_at" FROM `order_discount_allocations`;
--> statement-breakpoint
DROP TABLE `order_discount_allocations`;
--> statement-breakpoint
ALTER TABLE `__new_order_discount_allocations` RENAME TO `order_discount_allocations`;
--> statement-breakpoint
CREATE UNIQUE INDEX `order_discount_allocations_merchandise_unique` ON `order_discount_allocations` (`order_id`,`effect_id`,`order_item_id`) WHERE "order_discount_allocations"."target" IN ('line', 'order');
--> statement-breakpoint
CREATE UNIQUE INDEX `order_discount_allocations_shipping_unique` ON `order_discount_allocations` (`order_id`,`effect_id`,`target`) WHERE "order_discount_allocations"."target" = 'shipping';
--> statement-breakpoint
CREATE INDEX `order_discount_allocations_order_idx` ON `order_discount_allocations` (`order_id`,`target`,`id`);
--> statement-breakpoint
CREATE INDEX `order_discount_allocations_promotion_idx` ON `order_discount_allocations` (`promotion_id`,`created_at`);
--> statement-breakpoint
CREATE TRIGGER order_discount_allocations_reference_guard
BEFORE INSERT ON order_discount_allocations
WHEN NOT EXISTS (
	SELECT 1
	FROM promotions AS promotion
	JOIN promotion_effects AS effect
		ON effect.promotion_id = promotion.id
	WHERE promotion.id = NEW.promotion_id
		AND promotion.revision = NEW.promotion_revision
		AND promotion.method = NEW.method
		AND promotion.name = NEW.promotion_name
		AND effect.id = NEW.effect_id
		AND effect.kind = NEW.effect_kind
		AND effect.target = NEW.target
)
OR (
	NEW.target IN ('line', 'order')
	AND NOT EXISTS (
		SELECT 1 FROM order_items
		WHERE id = NEW.order_item_id
			AND order_id = NEW.order_id
			AND quantity = NEW.quantity
	)
)
BEGIN
	SELECT RAISE(ABORT, 'ORDER_DISCOUNT_ALLOCATION_REFERENCE_MISMATCH');
END;
--> statement-breakpoint
CREATE TRIGGER order_discount_allocations_immutable_update
BEFORE UPDATE ON order_discount_allocations
BEGIN
	SELECT RAISE(ABORT, 'ORDER_DISCOUNT_ALLOCATION_IMMUTABLE');
END;
--> statement-breakpoint
CREATE TRIGGER order_discount_allocations_immutable_delete
BEFORE DELETE ON order_discount_allocations
BEGIN
	SELECT RAISE(ABORT, 'ORDER_DISCOUNT_ALLOCATION_IMMUTABLE');
END;
--> statement-breakpoint
CREATE TRIGGER promotion_redemptions_allocation_guard
BEFORE INSERT ON promotion_redemptions
WHEN NOT EXISTS (
	SELECT 1 FROM order_discount_allocations
	WHERE order_id = NEW.order_id AND promotion_id = NEW.promotion_id
)
OR EXISTS (
	SELECT 1 FROM order_discount_allocations
	WHERE order_id = NEW.order_id
		AND promotion_id = NEW.promotion_id
		AND (
			promotion_revision <> NEW.promotion_revision
			OR method <> 'code'
			OR promotion_code <> NEW.promotion_code
			OR currency_code <> NEW.currency_code
		)
)
OR (
	SELECT coalesce(sum(discount_amount_minor), 0)
	FROM order_discount_allocations
	WHERE order_id = NEW.order_id AND promotion_id = NEW.promotion_id
) <> NEW.discount_amount_minor
BEGIN
	SELECT RAISE(ABORT, 'PROMOTION_REDEMPTION_ALLOCATION_MISMATCH');
END;
--> statement-breakpoint
DROP TRIGGER `order_fulfillment_lines_delete_blocked`;
--> statement-breakpoint
CREATE TRIGGER `order_fulfillment_lines_delete_blocked`
BEFORE DELETE ON `order_fulfillment_lines`
WHEN NOT EXISTS (SELECT 1 FROM `order_fulfillments` AS called_off WHERE called_off.`id` = OLD.`fulfillment_id` AND called_off.`status` = 'voided')
BEGIN
  SELECT RAISE(ABORT, 'fulfilment lines are immutable');
END;
--> statement-breakpoint
ALTER TABLE `refund_attempts` ADD `replaced_minor` integer DEFAULT 0 NOT NULL;
--> statement-breakpoint
UPDATE `refund_attempts` SET `replaced_minor` = `amount_minor`
WHERE `status` IN ('failed', 'cancelled') AND EXISTS (SELECT 1 FROM `order_refunds` AS tried WHERE tried.id = `refund_attempts`.`refund_group_id`
  AND (EXISTS (SELECT 1 FROM `order_refunds` AS later WHERE later.order_id = tried.order_id AND later.created_at >= tried.updated_at
      AND (later.created_at > tried.created_at OR (later.created_at = tried.created_at AND later.id > tried.id)))
    OR EXISTS (SELECT 1 FROM `order_events` AS kept WHERE kept.order_id = tried.order_id AND kept.kind = 'refund_kept' AND kept.created_at >= tried.updated_at)));
--> statement-breakpoint
ALTER TABLE `payment_plans` ADD `agreed_deposit_minor` integer;
--> statement-breakpoint
UPDATE `payment_plans` SET `agreed_deposit_minor` = `deposit_amount_minor` WHERE `balance_due_minor` > 0;
--> statement-breakpoint
INSERT INTO scalius_schema_migrations (version, name, source_sha256) VALUES (314, '0314_order_editing', 'f76467b8adaa13b9649732c511bbfb192457000c659c09103048dd8db5d9df26');
