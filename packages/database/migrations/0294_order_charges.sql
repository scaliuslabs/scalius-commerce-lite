-- The charges apps add to an order (a cash fee, a gift box, a tip): rows of their own, none for an order without one.
-- The analytics projection counts them apart from goods and delivery; its three triggers run only for such a row.
CREATE TABLE `order_charges` (
	`order_id` text NOT NULL,
	`position` integer NOT NULL,
	`app_id` text NOT NULL,
	`key` text NOT NULL,
	`title` text NOT NULL,
	`amount_minor` integer NOT NULL,
	`tax_minor` integer DEFAULT 0 NOT NULL,
	`taxable` integer NOT NULL,
	`refund_id` text,
	PRIMARY KEY(`order_id`, `position`),
	FOREIGN KEY (`order_id`) REFERENCES `orders`(`id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "order_charges_amount_positive" CHECK("order_charges"."amount_minor" > 0),
	CONSTRAINT "order_charges_tax_bounded" CHECK("order_charges"."tax_minor" >= 0),
	CONSTRAINT "order_charges_title_present" CHECK(length(trim("order_charges"."title")) BETWEEN 1 AND 80)
);
--> statement-breakpoint
CREATE UNIQUE INDEX `order_charges_key_unique` ON `order_charges` (`order_id`,`app_id`,`key`);
--> statement-breakpoint
ALTER TABLE `analytics_order_facts` ADD `charge_sum` integer DEFAULT 0 NOT NULL;
--> statement-breakpoint
ALTER TABLE `analytics_order_facts` ADD `charge_tax_sum` integer DEFAULT 0 NOT NULL;
--> statement-breakpoint
ALTER TABLE `analytics_sales_buckets` ADD `charges` integer DEFAULT 0 NOT NULL;
--> statement-breakpoint
CREATE TRIGGER analytics_charges_insert
AFTER INSERT ON order_charges
BEGIN
  UPDATE analytics_order_facts SET charge_sum = charge_sum + NEW.amount_minor, charge_tax_sum = charge_tax_sum + NEW.tax_minor WHERE order_id = NEW.order_id;
END;
--> statement-breakpoint
CREATE TRIGGER analytics_charges_update
AFTER UPDATE OF amount_minor, tax_minor ON order_charges
WHEN OLD.amount_minor IS NOT NEW.amount_minor OR OLD.tax_minor IS NOT NEW.tax_minor
BEGIN
  UPDATE analytics_order_facts SET charge_sum = charge_sum - OLD.amount_minor + NEW.amount_minor, charge_tax_sum = charge_tax_sum - OLD.tax_minor + NEW.tax_minor WHERE order_id = NEW.order_id;
END;
--> statement-breakpoint
CREATE TRIGGER analytics_charges_delete
AFTER DELETE ON order_charges
BEGIN
  UPDATE analytics_order_facts SET charge_sum = charge_sum - OLD.amount_minor, charge_tax_sum = charge_tax_sum - OLD.tax_minor WHERE order_id = OLD.order_id;
END;
--> statement-breakpoint
INSERT INTO scalius_schema_migrations (version, name, source_sha256) VALUES (294, '0294_order_charges', '3e1a909af09a00c2dd1ff947d50d231f4416e35b08755f30fff2cae04b420c3d');
