-- What a search app answered for some words: every page, sort and filter of one search reads one ranking, whatever data
-- center draws it, and the app is asked once in a few minutes. A search that began on an older ranking pages on in it.
-- Empty on a store without a search app. Beside it, how often the store asked the app today (`plugin_registrations`),
-- which the merchant's daily limit is held against. And `product.translation_changed`: a product's text in another
-- language changed, so an index of it can follow.
CREATE TABLE `search_rankings` (
	`words` text NOT NULL,
	`presence` text NOT NULL,
	`plugin_id` text NOT NULL,
	`provider` text NOT NULL,
	`kept_at` integer NOT NULL,
	`installation_revision` integer NOT NULL,
	`fresh_until` integer NOT NULL,
	`expires_at` integer NOT NULL,
	`failed_by` text,
	`has_more` integer DEFAULT false NOT NULL,
	`corrected_query` text,
	`product_ids` text,
	PRIMARY KEY(`words`, `presence`, `plugin_id`, `provider`, `kept_at`),
	FOREIGN KEY (`plugin_id`) REFERENCES `plugin_installations`(`plugin_id`) ON UPDATE no action ON DELETE cascade,
	CONSTRAINT "search_rankings_provider_length" CHECK(length("search_rankings"."provider") <= 160),
	CONSTRAINT "search_rankings_presence_length" CHECK(length("search_rankings"."presence") <= 40),
	CONSTRAINT "search_rankings_words_length" CHECK(length("search_rankings"."words") BETWEEN 1 AND 120),
	CONSTRAINT "search_rankings_product_ids_array" CHECK("search_rankings"."product_ids" IS NULL OR (json_valid("search_rankings"."product_ids") AND json_type("search_rankings"."product_ids") = 'array' AND length("search_rankings"."product_ids") <= 131072)),
	CONSTRAINT "search_rankings_corrected_length" CHECK("search_rankings"."corrected_query" IS NULL OR length("search_rankings"."corrected_query") BETWEEN 1 AND 120),
	CONSTRAINT "search_rankings_failed_by_shape" CHECK("search_rankings"."failed_by" IS NULL OR length("search_rankings"."failed_by") IN (0, 4)),
	CONSTRAINT "search_rankings_times" CHECK("search_rankings"."fresh_until" <= "search_rankings"."expires_at")
);
--> statement-breakpoint
CREATE INDEX `search_rankings_plugin_idx` ON `search_rankings` (`plugin_id`,`kept_at`);
--> statement-breakpoint
CREATE INDEX `search_rankings_expires_idx` ON `search_rankings` (`expires_at`);
--> statement-breakpoint
ALTER TABLE `plugin_registrations` ADD `asks_day` integer;
--> statement-breakpoint
ALTER TABLE `plugin_registrations` ADD `asks` integer DEFAULT 0 NOT NULL;
--> statement-breakpoint
CREATE TRIGGER `evt_translations_added` AFTER INSERT ON `translations`
WHEN NEW.`resource_type` = 'product' AND EXISTS (SELECT 1 FROM event_demand WHERE filter IN ('*', 'product.*', 'product.translation_changed'))
BEGIN
  INSERT INTO `event_outbox` (`id`, `topic`, `resource_type`, `resource_id`, `data`) VALUES ('evt_' || CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER) || lower(hex(randomblob(6))), 'product.translation_changed', 'product', NEW.`resource_id`, json_object('productId', NEW.`resource_id`, 'locale', NEW.`locale`, 'marketId', NEW.`market_id`));
END;
--> statement-breakpoint
CREATE TRIGGER `evt_translations_changed` AFTER UPDATE ON `translations`
WHEN (NEW.`resource_type` = 'product' AND ((OLD.`fields` IS NOT NEW.`fields`) AND (SELECT json_group_array(json_array(key, value)) FROM (SELECT key, value FROM json_each(OLD.`fields`) ORDER BY key)) IS NOT (SELECT json_group_array(json_array(key, value)) FROM (SELECT key, value FROM json_each(NEW.`fields`) ORDER BY key)))) AND EXISTS (SELECT 1 FROM event_demand WHERE filter IN ('*', 'product.*', 'product.translation_changed'))
BEGIN
  INSERT INTO `event_outbox` (`id`, `topic`, `resource_type`, `resource_id`, `data`) VALUES ('evt_' || CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER) || lower(hex(randomblob(6))), 'product.translation_changed', 'product', NEW.`resource_id`, json_object('productId', NEW.`resource_id`, 'locale', NEW.`locale`, 'marketId', NEW.`market_id`));
END;
--> statement-breakpoint
CREATE TRIGGER `evt_translations_removed` AFTER DELETE ON `translations`
WHEN OLD.`resource_type` = 'product' AND EXISTS (SELECT 1 FROM event_demand WHERE filter IN ('*', 'product.*', 'product.translation_changed'))
BEGIN
  INSERT INTO `event_outbox` (`id`, `topic`, `resource_type`, `resource_id`, `data`) VALUES ('evt_' || CAST((julianday('now') - 2440587.5) * 86400000 AS INTEGER) || lower(hex(randomblob(6))), 'product.translation_changed', 'product', OLD.`resource_id`, json_object('productId', OLD.`resource_id`, 'locale', OLD.`locale`, 'marketId', OLD.`market_id`));
END;
--> statement-breakpoint
INSERT INTO scalius_schema_migrations (version, name, source_sha256) VALUES (313, '0313_search_app_answers', '1712d4b6040966ff786743582b63a9adfa317c48f8ea8c71f54c42c3ba3cef9c');
