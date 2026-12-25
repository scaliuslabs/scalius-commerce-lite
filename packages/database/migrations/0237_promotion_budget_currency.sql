-- A discount's spend budget counts only redemptions in the budget's currency.
-- Orders in another currency placed before the budget was set were added to
-- it as if their minor units were the budget's, so a discount stopped before
-- it was spent. The spend guard and the two cache rules of an exhausted
-- promotion now sum the same rows as checkout. Triggers only.
DROP TRIGGER promotion_redemptions_spend_limit_guard;
--> statement-breakpoint
CREATE TRIGGER promotion_redemptions_spend_limit_guard
BEFORE INSERT ON promotion_redemptions
WHEN (
	SELECT max_discount_spend_minor FROM promotions WHERE id = NEW.promotion_id
) IS NOT NULL
AND (
	NEW.currency_code <> (
		SELECT budget_currency_code FROM promotions WHERE id = NEW.promotion_id
	)
	OR coalesce((
		SELECT sum(discount_amount_minor) FROM promotion_redemptions
		WHERE promotion_id = NEW.promotion_id AND currency_code = NEW.currency_code
	), 0) + NEW.discount_amount_minor > (
		SELECT max_discount_spend_minor FROM promotions WHERE id = NEW.promotion_id
	)
)
BEGIN
	SELECT RAISE(ABORT, 'PROMOTION_REDEMPTION_SPEND_LIMIT');
END;
--> statement-breakpoint
DROP TRIGGER IF EXISTS `cdep_promotion_redemptions_ins`;
--> statement-breakpoint
CREATE TRIGGER `cdep_promotion_redemptions_ins` AFTER INSERT ON `promotion_redemptions`
WHEN EXISTS (SELECT 1 FROM promotions WHERE promotions.id = NEW.promotion_id AND (promotions.max_redemptions IS NOT NULL OR promotions.max_discount_spend_minor IS NOT NULL) AND ((promotions.max_redemptions IS NOT NULL AND (SELECT count(*) FROM promotion_redemptions AS limit_rows WHERE limit_rows.promotion_id = NEW.promotion_id) = promotions.max_redemptions) OR (promotions.max_discount_spend_minor IS NOT NULL AND (SELECT coalesce(sum(limit_rows.discount_amount_minor), 0) FROM promotion_redemptions AS limit_rows WHERE limit_rows.promotion_id = NEW.promotion_id AND limit_rows.currency_code = promotions.budget_currency_code) >= promotions.max_discount_spend_minor AND (SELECT coalesce(sum(limit_rows.discount_amount_minor), 0) FROM promotion_redemptions AS limit_rows WHERE limit_rows.promotion_id = NEW.promotion_id AND limit_rows.currency_code = promotions.budget_currency_code) - NEW.discount_amount_minor < promotions.max_discount_spend_minor)))
BEGIN
  INSERT INTO `cache_dep` (`dep`, `seq`)
  SELECT key_rows.dep, COALESCE((SELECT `seq` FROM `cache_clock` WHERE `id` = 1), 0) + 1 FROM (SELECT key_list.value AS dep FROM json_each(json_array('promo:' || NEW.`promotion_id`, 't:promotion_redemptions')) AS key_list) AS key_rows
  WHERE key_rows.dep IS NOT NULL AND COALESCE((SELECT `coarse` FROM `cache_clock` WHERE `id` = 1), 0) = 0
  UNION ALL SELECT 'store', COALESCE((SELECT `seq` FROM `cache_clock` WHERE `id` = 1), 0) + 1 WHERE COALESCE((SELECT `coarse` FROM `cache_clock` WHERE `id` = 1), 0) = 1
  ON CONFLICT (`dep`) DO UPDATE SET `seq` = excluded.`seq`;
END;
--> statement-breakpoint
DROP TRIGGER IF EXISTS `cdep_promotion_redemptions_del`;
--> statement-breakpoint
CREATE TRIGGER `cdep_promotion_redemptions_del` AFTER DELETE ON `promotion_redemptions`
WHEN EXISTS (SELECT 1 FROM promotions WHERE promotions.id = OLD.promotion_id AND (promotions.max_redemptions IS NOT NULL OR promotions.max_discount_spend_minor IS NOT NULL) AND ((promotions.max_redemptions IS NOT NULL AND (SELECT count(*) FROM promotion_redemptions AS limit_rows WHERE limit_rows.promotion_id = OLD.promotion_id) + 1 = promotions.max_redemptions) OR (promotions.max_discount_spend_minor IS NOT NULL AND (SELECT coalesce(sum(limit_rows.discount_amount_minor), 0) FROM promotion_redemptions AS limit_rows WHERE limit_rows.promotion_id = OLD.promotion_id AND limit_rows.currency_code = promotions.budget_currency_code) < promotions.max_discount_spend_minor AND (SELECT coalesce(sum(limit_rows.discount_amount_minor), 0) FROM promotion_redemptions AS limit_rows WHERE limit_rows.promotion_id = OLD.promotion_id AND limit_rows.currency_code = promotions.budget_currency_code) + OLD.discount_amount_minor >= promotions.max_discount_spend_minor)))
BEGIN
  INSERT INTO `cache_dep` (`dep`, `seq`)
  SELECT key_rows.dep, COALESCE((SELECT `seq` FROM `cache_clock` WHERE `id` = 1), 0) + 1 FROM (SELECT key_list.value AS dep FROM json_each(json_array('promo:' || OLD.`promotion_id`, 't:promotion_redemptions')) AS key_list) AS key_rows
  WHERE key_rows.dep IS NOT NULL AND COALESCE((SELECT `coarse` FROM `cache_clock` WHERE `id` = 1), 0) = 0
  UNION ALL SELECT 'store', COALESCE((SELECT `seq` FROM `cache_clock` WHERE `id` = 1), 0) + 1 WHERE COALESCE((SELECT `coarse` FROM `cache_clock` WHERE `id` = 1), 0) = 1
  ON CONFLICT (`dep`) DO UPDATE SET `seq` = excluded.`seq`;
END;
--> statement-breakpoint
INSERT INTO scalius_schema_migrations (version, name, source_sha256) VALUES (237, '0237_promotion_budget_currency', '0e2d6544bdc416c0a0852727522812962de02abe4ab8c7fb335c1f3a29630f17');
