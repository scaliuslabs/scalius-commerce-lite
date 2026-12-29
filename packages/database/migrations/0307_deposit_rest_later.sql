-- How the rest of a deposit is paid: `later` after a deposit an app asked for (its checkout.deposit answer), so no
-- courier is ever told to collect it. Null is the store's own advance, whose rest is cash at the door.
ALTER TABLE `payment_plans` ADD `rest` text;
--> statement-breakpoint
-- The saved card a charge without the buyer takes from: a charge whose answer was lost is looked up at its provider by it.
ALTER TABLE `payment_session_attempts` ADD `saved_method_id` text;
--> statement-breakpoint
INSERT INTO scalius_schema_migrations (version, name, source_sha256) VALUES (307, '0307_deposit_rest_later', '61f49bd43ac24ef4618f41de8a7c19a604f96778dc18d1c512ce498424986687');