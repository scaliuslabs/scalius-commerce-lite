-- A refund's line is written once, but for one fact that grows: how many of its units are not with the buyer.
-- A parcel the courier cancels or brings back while its order goes on puts refunded units in the store again.
-- Counted as ones that had left, they were offered for sending as soon as the rest was sent, and they settled
-- goods the buyer returned later (packages/core order-kernel/units-left.ts `keepRefundedUnitsBackStatement`).
DROP TRIGGER `order_refund_lines_update_blocked`;
--> statement-breakpoint
CREATE TRIGGER `order_refund_lines_update_blocked`
BEFORE UPDATE ON `order_refund_lines`
WHEN NEW.`id` <> OLD.`id` OR NEW.`refund_id` <> OLD.`refund_id` OR NEW.`order_id` <> OLD.`order_id`
  OR NEW.`order_item_id` <> OLD.`order_item_id` OR NEW.`quantity` <> OLD.`quantity` OR NEW.`created_at` <> OLD.`created_at`
  OR NEW.`unsent_quantity` < OLD.`unsent_quantity` OR NEW.`unsent_quantity` > NEW.`quantity`
BEGIN
  SELECT RAISE(ABORT, 'refund lines are immutable');
END;
--> statement-breakpoint
INSERT INTO scalius_schema_migrations (version, name, source_sha256) VALUES (272, '0272_refunded_units_taken_back', 'a26564d8e87a3d369734e5d2ec6c67d81675da194a535f42a9969c4775387421');
