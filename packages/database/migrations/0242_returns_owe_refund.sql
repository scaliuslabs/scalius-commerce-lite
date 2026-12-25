-- What an order owes for returned goods is one sum per order: a refund settles
-- it unless it is marked goodwill (`order_refunds.goodwill`), so refunds made
-- before this need no repair. `order_returns.owes_refund` marks the returns
-- that may still owe, so Money to return reads those few: goods received, a
-- refund and money kept set it exactly, and the trigger sets it again when the
-- store holds more of the order's money (a payment, a refund turned back, a
-- dispute won).
ALTER TABLE `order_refunds` ADD `goodwill` integer DEFAULT false NOT NULL;
--> statement-breakpoint
ALTER TABLE `order_returns` ADD `owes_refund` integer DEFAULT false NOT NULL;
--> statement-breakpoint
CREATE INDEX `order_returns_owes_refund_idx` ON `order_returns` (`order_id`) WHERE "order_returns"."owes_refund" = 1;
--> statement-breakpoint
-- rewrites order_returns: at most one row per return with goods received on an order whose refunds do not cover them
UPDATE `order_returns` SET `owes_refund` = 1
WHERE `status` IN ('receiving', 'completed') AND `order_id` IN (
  SELECT `o`.`id` FROM `orders` AS `o`
  WHERE `o`.`paid_amount_minor` > `o`.`disputed_minor`
    AND `o`.`id` IN (SELECT `order_id` FROM `order_return_lines` WHERE `received_quantity` > 0)
    AND ((
      SELECT coalesce(sum((`oi`.`line_subtotal_minor` - `oi`.`discount_amount_minor` + CASE WHEN `o`.`prices_include_tax` = 1 THEN 0 ELSE `oi`.`tax_amount_minor` END) * coalesce((
        SELECT CAST(sum(`rl`.`received_quantity`) AS INTEGER) FROM `order_return_lines` AS `rl` WHERE `rl`.`order_item_id` = `oi`.`id`
      ), 0) / `oi`.`quantity`), 0) FROM `order_items` AS `oi` WHERE `oi`.`order_id` = `o`.`id` AND `oi`.`quantity` > 0
    ) > (
      SELECT coalesce(sum(`p`.`amount_minor`), 0) FROM `order_payments` AS `p`
      WHERE `p`.`order_id` = `o`.`id` AND `p`.`payment_type` = 'refund' AND `p`.`status` = 'refunded'
    ) OR EXISTS (
      SELECT `named`.`order_item_id` FROM `order_refund_lines` AS `named` WHERE `named`.`order_id` = `o`.`id`
      GROUP BY `named`.`order_item_id`
      HAVING sum(`named`.`quantity`) > coalesce((SELECT sum(`back`.`received_quantity`) FROM `order_return_lines` AS `back` WHERE `back`.`order_item_id` = `named`.`order_item_id`), 0)
    ))
);
--> statement-breakpoint
CREATE TRIGGER `order_returns_owe_again`
AFTER UPDATE OF `paid_amount_minor`, `disputed_minor` ON `orders`
WHEN NEW.`paid_amount_minor` - NEW.`disputed_minor` > OLD.`paid_amount_minor` - OLD.`disputed_minor`
BEGIN
  UPDATE `order_returns` SET `owes_refund` = 1 WHERE `order_id` = NEW.`id` AND `owes_refund` = 0 AND `status` IN ('receiving', 'completed');
END;
--> statement-breakpoint
INSERT INTO scalius_schema_migrations (version, name, source_sha256) VALUES (242, '0242_returns_owe_refund', '6ba45ad09076bf149b22b2857e98cc4801b0510228ebdad8e4f9042a9fa80204');
