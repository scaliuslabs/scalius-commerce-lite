-- Units that never arrive with a transfer are written off: a `transfer_lost` movement, which changes no counter (they left the origin when
-- the transfer shipped), linked to its line with what each unit had cost. Before, the only way to end such a transfer put them back on sale.
-- SQLite changes a CHECK only by rebuilding the table; nothing references it. The ledger's two rules are 0109's with the one new type.
-- rewrites __new_inventory_transfer_movements: one row per line of each transfer shipped, received or returned
-- rewrites inventory_transfer_movements: the recreated indexes, four entries per row copied above
CREATE TABLE `__new_inventory_transfer_movements` (
	`id` text PRIMARY KEY NOT NULL,
	`operation_key` text NOT NULL,
	`transfer_id` text NOT NULL,
	`transfer_line_id` text NOT NULL,
	`variant_id` text NOT NULL,
	`location_id` text NOT NULL,
	`movement_id` text NOT NULL,
	`kind` text NOT NULL,
	`quantity` integer NOT NULL,
	`unit_cost_minor` integer,
	`created_by` text,
	`created_at` integer DEFAULT (cast(strftime('%s','now') as int)) NOT NULL,
	FOREIGN KEY (`operation_key`) REFERENCES `inventory_commands`(`operation_key`) ON UPDATE no action ON DELETE restrict,
	FOREIGN KEY (`transfer_id`) REFERENCES `inventory_transfers`(`id`) ON UPDATE no action ON DELETE restrict,
	FOREIGN KEY (`transfer_line_id`) REFERENCES `inventory_transfer_lines`(`id`) ON UPDATE no action ON DELETE restrict,
	FOREIGN KEY (`variant_id`) REFERENCES `product_variants`(`id`) ON UPDATE no action ON DELETE restrict,
	FOREIGN KEY (`location_id`) REFERENCES `inventory_locations`(`id`) ON UPDATE no action ON DELETE restrict,
	FOREIGN KEY (`movement_id`) REFERENCES `inventory_movements`(`id`) ON UPDATE no action ON DELETE restrict,
	CONSTRAINT "inventory_transfer_movements_kind_check" CHECK("__new_inventory_transfer_movements"."kind" IN ('ship', 'receive', 'return', 'lose')),
	CONSTRAINT "inventory_transfer_movements_cost_of_a_loss" CHECK("__new_inventory_transfer_movements"."unit_cost_minor" IS NULL OR ("__new_inventory_transfer_movements"."unit_cost_minor" >= 0 AND "__new_inventory_transfer_movements"."kind" = 'lose')),
	CONSTRAINT "inventory_transfer_movements_quantity_positive" CHECK("__new_inventory_transfer_movements"."quantity" >= 1)
);
--> statement-breakpoint
INSERT INTO `__new_inventory_transfer_movements`("id", "operation_key", "transfer_id", "transfer_line_id", "variant_id", "location_id", "movement_id", "kind", "quantity", "created_by", "created_at") SELECT "id", "operation_key", "transfer_id", "transfer_line_id", "variant_id", "location_id", "movement_id", "kind", "quantity", "created_by", "created_at" FROM `inventory_transfer_movements`;
--> statement-breakpoint
DROP TABLE `inventory_transfer_movements`;
--> statement-breakpoint
ALTER TABLE `__new_inventory_transfer_movements` RENAME TO `inventory_transfer_movements`;
--> statement-breakpoint
CREATE UNIQUE INDEX `inventory_transfer_movements_movement_unique` ON `inventory_transfer_movements` (`movement_id`);
--> statement-breakpoint
CREATE INDEX `inventory_transfer_movements_transfer_idx` ON `inventory_transfer_movements` (`transfer_id`,`created_at`);
--> statement-breakpoint
CREATE INDEX `inventory_transfer_movements_variant_idx` ON `inventory_transfer_movements` (`variant_id`);
--> statement-breakpoint
CREATE INDEX `inventory_transfer_movements_line_idx` ON `inventory_transfer_movements` (`transfer_line_id`);
--> statement-breakpoint
CREATE TRIGGER `inventory_transfer_movements_update_blocked`
BEFORE UPDATE ON `inventory_transfer_movements`
BEGIN
  SELECT RAISE(ABORT, 'transfer movements are immutable');
END;
--> statement-breakpoint
CREATE TRIGGER `inventory_transfer_movements_delete_blocked`
BEFORE DELETE ON `inventory_transfer_movements`
BEGIN
  SELECT RAISE(ABORT, 'transfer movements are immutable');
END;
--> statement-breakpoint
DROP TRIGGER `inventory_movements_ledger_v2_insert_semantics`;
--> statement-breakpoint
CREATE TRIGGER `inventory_movements_ledger_v2_insert_semantics`
BEFORE INSERT ON `inventory_movements`
FOR EACH ROW
WHEN NEW.`ledger_version` = 2 AND NOT (
    (NEW.`type` = 'reserved'
        AND NEW.`pool` IN ('regular', 'backorder')
        AND NEW.`quantity` > 0
        AND NEW.`stock_delta` = 0
        AND NEW.`reserved_stock_delta` = NEW.`quantity`
        AND NEW.`preorder_stock_delta` = 0)
    OR (NEW.`type` = 'preorder_reserved'
        AND NEW.`pool` = 'preorder'
        AND NEW.`quantity` > 0
        AND NEW.`stock_delta` = 0
        AND NEW.`reserved_stock_delta` = NEW.`quantity`
        AND NEW.`preorder_stock_delta` = -NEW.`quantity`)
    OR (NEW.`type` = 'released'
        AND NEW.`quantity` < 0
        AND NEW.`stock_delta` = 0
        AND NEW.`reserved_stock_delta` = NEW.`quantity`
        AND (
            (NEW.`pool` = 'preorder' AND NEW.`preorder_stock_delta` = -NEW.`quantity`)
            OR (NEW.`pool` IN ('regular', 'backorder') AND NEW.`preorder_stock_delta` = 0)
        ))
    OR (NEW.`type` = 'deducted'
        AND NEW.`pool` IN ('regular', 'backorder')
        AND NEW.`quantity` > 0
        AND NEW.`stock_delta` = (CASE WHEN NEW.`pool` = 'regular' THEN -NEW.`quantity` ELSE 0 END)
        AND NEW.`reserved_stock_delta` = -NEW.`quantity`
        AND NEW.`preorder_stock_delta` = 0)
    OR (NEW.`type` = 'preorder_deducted'
        AND NEW.`pool` = 'preorder'
        AND NEW.`quantity` > 0
        AND NEW.`stock_delta` = 0
        AND NEW.`reserved_stock_delta` = -NEW.`quantity`
        AND NEW.`preorder_stock_delta` = 0)
    OR (NEW.`type` = 'restored'
        AND NEW.`quantity` > 0
        AND NEW.`reserved_stock_delta` = 0
        AND NEW.`stock_delta` = (CASE WHEN NEW.`pool` = 'regular' THEN NEW.`quantity` ELSE 0 END)
        AND NEW.`preorder_stock_delta` = (CASE WHEN NEW.`pool` = 'preorder' THEN NEW.`quantity` ELSE 0 END))
    OR (NEW.`type` = 'adjusted'
        AND NEW.`reserved_stock_delta` = 0
        AND (
            (NEW.`pool` = 'regular' AND NEW.`stock_delta` = NEW.`quantity` AND NEW.`preorder_stock_delta` = 0)
            OR (NEW.`pool` = 'preorder' AND NEW.`stock_delta` = 0 AND NEW.`preorder_stock_delta` = NEW.`quantity`)
        ))
    OR (NEW.`type` IN ('received', 'transfer_in')
        AND NEW.`pool` = 'regular'
        AND NEW.`quantity` > 0
        AND NEW.`stock_delta` = NEW.`quantity`
        AND NEW.`reserved_stock_delta` = 0
        AND NEW.`preorder_stock_delta` = 0)
    OR (NEW.`type` = 'transfer_out'
        AND NEW.`pool` = 'regular'
        AND NEW.`quantity` < 0
        AND NEW.`stock_delta` = NEW.`quantity`
        AND NEW.`reserved_stock_delta` = 0
        AND NEW.`preorder_stock_delta` = 0)
    OR (NEW.`type` = 'transfer_lost'
        AND NEW.`pool` = 'regular'
        AND NEW.`quantity` < 0
        AND NEW.`stock_delta` = 0
        AND NEW.`reserved_stock_delta` = 0
        AND NEW.`preorder_stock_delta` = 0)
)
BEGIN
    SELECT RAISE(ABORT, 'invalid inventory ledger v2 operation semantics');
END;
--> statement-breakpoint
DROP TRIGGER `inventory_movements_ledger_v2_update_semantics`;
--> statement-breakpoint
CREATE TRIGGER `inventory_movements_ledger_v2_update_semantics`
BEFORE UPDATE ON `inventory_movements`
FOR EACH ROW
WHEN NEW.`ledger_version` = 2 AND (OLD.`ledger_version` IS NOT NEW.`ledger_version` OR OLD.`type` IS NOT NEW.`type` OR OLD.`pool` IS NOT NEW.`pool` OR OLD.`quantity` IS NOT NEW.`quantity` OR OLD.`stock_delta` IS NOT NEW.`stock_delta` OR OLD.`reserved_stock_delta` IS NOT NEW.`reserved_stock_delta` OR OLD.`preorder_stock_delta` IS NOT NEW.`preorder_stock_delta`) AND NOT (
    (NEW.`type` = 'reserved'
        AND NEW.`pool` IN ('regular', 'backorder')
        AND NEW.`quantity` > 0
        AND NEW.`stock_delta` = 0
        AND NEW.`reserved_stock_delta` = NEW.`quantity`
        AND NEW.`preorder_stock_delta` = 0)
    OR (NEW.`type` = 'preorder_reserved'
        AND NEW.`pool` = 'preorder'
        AND NEW.`quantity` > 0
        AND NEW.`stock_delta` = 0
        AND NEW.`reserved_stock_delta` = NEW.`quantity`
        AND NEW.`preorder_stock_delta` = -NEW.`quantity`)
    OR (NEW.`type` = 'released'
        AND NEW.`quantity` < 0
        AND NEW.`stock_delta` = 0
        AND NEW.`reserved_stock_delta` = NEW.`quantity`
        AND (
            (NEW.`pool` = 'preorder' AND NEW.`preorder_stock_delta` = -NEW.`quantity`)
            OR (NEW.`pool` IN ('regular', 'backorder') AND NEW.`preorder_stock_delta` = 0)
        ))
    OR (NEW.`type` = 'deducted'
        AND NEW.`pool` IN ('regular', 'backorder')
        AND NEW.`quantity` > 0
        AND NEW.`stock_delta` = (CASE WHEN NEW.`pool` = 'regular' THEN -NEW.`quantity` ELSE 0 END)
        AND NEW.`reserved_stock_delta` = -NEW.`quantity`
        AND NEW.`preorder_stock_delta` = 0)
    OR (NEW.`type` = 'preorder_deducted'
        AND NEW.`pool` = 'preorder'
        AND NEW.`quantity` > 0
        AND NEW.`stock_delta` = 0
        AND NEW.`reserved_stock_delta` = -NEW.`quantity`
        AND NEW.`preorder_stock_delta` = 0)
    OR (NEW.`type` = 'restored'
        AND NEW.`quantity` > 0
        AND NEW.`reserved_stock_delta` = 0
        AND NEW.`stock_delta` = (CASE WHEN NEW.`pool` = 'regular' THEN NEW.`quantity` ELSE 0 END)
        AND NEW.`preorder_stock_delta` = (CASE WHEN NEW.`pool` = 'preorder' THEN NEW.`quantity` ELSE 0 END))
    OR (NEW.`type` = 'adjusted'
        AND NEW.`reserved_stock_delta` = 0
        AND (
            (NEW.`pool` = 'regular' AND NEW.`stock_delta` = NEW.`quantity` AND NEW.`preorder_stock_delta` = 0)
            OR (NEW.`pool` = 'preorder' AND NEW.`stock_delta` = 0 AND NEW.`preorder_stock_delta` = NEW.`quantity`)
        ))
    OR (NEW.`type` IN ('received', 'transfer_in')
        AND NEW.`pool` = 'regular'
        AND NEW.`quantity` > 0
        AND NEW.`stock_delta` = NEW.`quantity`
        AND NEW.`reserved_stock_delta` = 0
        AND NEW.`preorder_stock_delta` = 0)
    OR (NEW.`type` = 'transfer_out'
        AND NEW.`pool` = 'regular'
        AND NEW.`quantity` < 0
        AND NEW.`stock_delta` = NEW.`quantity`
        AND NEW.`reserved_stock_delta` = 0
        AND NEW.`preorder_stock_delta` = 0)
    OR (NEW.`type` = 'transfer_lost'
        AND NEW.`pool` = 'regular'
        AND NEW.`quantity` < 0
        AND NEW.`stock_delta` = 0
        AND NEW.`reserved_stock_delta` = 0
        AND NEW.`preorder_stock_delta` = 0)
)
BEGIN
    SELECT RAISE(ABORT, 'invalid inventory ledger v2 operation semantics');
END;
--> statement-breakpoint
INSERT INTO scalius_schema_migrations (version, name, source_sha256) VALUES (286, '0286_transfer_losses', '7dc353e4739bb3b6b0f0eb46d420be1ead078d85746a793dc52198a5738a03b0');
