-- The erasure finds the messages about a customer or a gift card by an index
-- of those alone: an order's messages, nearly every row, are not in it.
-- rewrites notification_outbox: one entry of the new index per message about a customer or a gift card
--
-- Two guards freeze text that a buyer's erasure (`eraseCustomer`) clears.
-- order_items_properties_immutable: what the buyer typed for a line stays as
-- checkout froze it, until its order is erased (its name is the marker, which
-- the erasure writes first); its price never changes.
-- order_return_receipt_lines_update_blocked: a receipt line stays as
-- recorded, except that its note may be cleared.
DROP TRIGGER `order_items_properties_immutable`;
--> statement-breakpoint
CREATE TRIGGER `order_items_properties_immutable`
BEFORE UPDATE OF `properties`, `properties_price_minor` ON `order_items`
WHEN NEW.`properties_price_minor` IS NOT OLD.`properties_price_minor`
  OR (NEW.`properties` IS NOT OLD.`properties`
    AND NOT EXISTS (SELECT 1 FROM `orders` WHERE `id` = OLD.`order_id` AND `customer_name` = '[erased]'))
BEGIN
  SELECT RAISE(ABORT, 'order line properties are immutable');
END;
--> statement-breakpoint
DROP TRIGGER `order_return_receipt_lines_update_blocked`;
--> statement-breakpoint
CREATE TRIGGER `order_return_receipt_lines_update_blocked`
BEFORE UPDATE ON `order_return_receipt_lines`
WHEN NEW.`notes` IS NOT NULL
  OR NEW.`id` IS NOT OLD.`id` OR NEW.`command_id` IS NOT OLD.`command_id` OR NEW.`return_id` IS NOT OLD.`return_id`
  OR NEW.`return_line_id` IS NOT OLD.`return_line_id` OR NEW.`order_id` IS NOT OLD.`order_id` OR NEW.`variant_id` IS NOT OLD.`variant_id`
  OR NEW.`received_quantity` IS NOT OLD.`received_quantity` OR NEW.`restock_quantity` IS NOT OLD.`restock_quantity`
  OR NEW.`damaged_quantity` IS NOT OLD.`damaged_quantity` OR NEW.`untracked_quantity` IS NOT OLD.`untracked_quantity`
  OR NEW.`actor_type` IS NOT OLD.`actor_type` OR NEW.`actor_id` IS NOT OLD.`actor_id`
  OR NEW.`inventory_movement_id` IS NOT OLD.`inventory_movement_id` OR NEW.`created_at` IS NOT OLD.`created_at`
  OR NEW.`restock_location_id` IS NOT OLD.`restock_location_id`
BEGIN
  SELECT RAISE(ABORT, 'return receipt dispositions are immutable');
END;
--> statement-breakpoint
CREATE INDEX `notification_outbox_person_idx` ON `notification_outbox` (`subject_id`) WHERE "notification_outbox"."subject_type" IN ('customer', 'gift_card');
--> statement-breakpoint
INSERT INTO scalius_schema_migrations (version, name, source_sha256) VALUES (266, '0266_erasure_clears_line_words', 'a3f934568030242fcf0bc5fa08aeeaa590e392df1949b6bc9f03286d567e3676');
