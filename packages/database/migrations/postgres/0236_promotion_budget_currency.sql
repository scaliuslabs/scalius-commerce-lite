-- A discount's spend budget counts only redemptions in the budget's currency.
-- Orders in another currency placed before the budget was set were added to
-- it as if their minor units were the budget's, so a discount stopped before
-- it was spent. The spend guard and the two cache rules of an exhausted
-- promotion now sum the same rows as checkout. Triggers only.
CREATE OR REPLACE FUNCTION scalius_compat."promotion_redemptions_spend_limit_guard_fn"()
RETURNS trigger
LANGUAGE plpgsql
AS $trigger_function$
BEGIN
  IF NOT coalesce(((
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
)), false) THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'PROMOTION_REDEMPTION_SPEND_LIMIT';
  RETURN NEW;
END
$trigger_function$;
--> statement-breakpoint
DROP TRIGGER IF EXISTS "cdep_promotion_redemptions_ins" ON "promotion_redemptions";
--> statement-breakpoint
CREATE OR REPLACE FUNCTION scalius_compat."cdep_promotion_redemptions_ins_fn"()
RETURNS trigger
LANGUAGE plpgsql
AS $trigger_function$
BEGIN
  IF NOT coalesce((EXISTS (SELECT 1 FROM promotions WHERE promotions.id = NEW.promotion_id AND (promotions.max_redemptions IS NOT NULL OR promotions.max_discount_spend_minor IS NOT NULL) AND ((promotions.max_redemptions IS NOT NULL AND (SELECT count(*) FROM promotion_redemptions AS limit_rows WHERE limit_rows.promotion_id = NEW.promotion_id) = promotions.max_redemptions) OR (promotions.max_discount_spend_minor IS NOT NULL AND (SELECT coalesce(sum(limit_rows.discount_amount_minor), 0) FROM promotion_redemptions AS limit_rows WHERE limit_rows.promotion_id = NEW.promotion_id AND limit_rows.currency_code = promotions.budget_currency_code) >= promotions.max_discount_spend_minor AND (SELECT coalesce(sum(limit_rows.discount_amount_minor), 0) FROM promotion_redemptions AS limit_rows WHERE limit_rows.promotion_id = NEW.promotion_id AND limit_rows.currency_code = promotions.budget_currency_code) - NEW.discount_amount_minor < promotions.max_discount_spend_minor)))), false) THEN
    RETURN NULL;
  END IF;
  PERFORM scalius_compat."cache_dep_bump"(ARRAY(SELECT key_list.value AS dep FROM unnest(ARRAY['promo:' || NEW."promotion_id", 't:promotion_redemptions']::text[]) AS key_list(value)));
  RETURN NULL;
END
$trigger_function$;
CREATE CONSTRAINT TRIGGER "cdep_promotion_redemptions_ins"
AFTER INSERT ON "promotion_redemptions"
DEFERRABLE INITIALLY DEFERRED
FOR EACH ROW
EXECUTE FUNCTION scalius_compat."cdep_promotion_redemptions_ins_fn"();
--> statement-breakpoint
DROP TRIGGER IF EXISTS "cdep_promotion_redemptions_del" ON "promotion_redemptions";
--> statement-breakpoint
CREATE OR REPLACE FUNCTION scalius_compat."cdep_promotion_redemptions_del_fn"()
RETURNS trigger
LANGUAGE plpgsql
AS $trigger_function$
BEGIN
  IF NOT coalesce((EXISTS (SELECT 1 FROM promotions WHERE promotions.id = OLD.promotion_id AND (promotions.max_redemptions IS NOT NULL OR promotions.max_discount_spend_minor IS NOT NULL) AND ((promotions.max_redemptions IS NOT NULL AND (SELECT count(*) FROM promotion_redemptions AS limit_rows WHERE limit_rows.promotion_id = OLD.promotion_id) + 1 = promotions.max_redemptions) OR (promotions.max_discount_spend_minor IS NOT NULL AND (SELECT coalesce(sum(limit_rows.discount_amount_minor), 0) FROM promotion_redemptions AS limit_rows WHERE limit_rows.promotion_id = OLD.promotion_id AND limit_rows.currency_code = promotions.budget_currency_code) < promotions.max_discount_spend_minor AND (SELECT coalesce(sum(limit_rows.discount_amount_minor), 0) FROM promotion_redemptions AS limit_rows WHERE limit_rows.promotion_id = OLD.promotion_id AND limit_rows.currency_code = promotions.budget_currency_code) + OLD.discount_amount_minor >= promotions.max_discount_spend_minor)))), false) THEN
    RETURN NULL;
  END IF;
  PERFORM scalius_compat."cache_dep_bump"(ARRAY(SELECT key_list.value AS dep FROM unnest(ARRAY['promo:' || OLD."promotion_id", 't:promotion_redemptions']::text[]) AS key_list(value)));
  RETURN NULL;
END
$trigger_function$;
CREATE CONSTRAINT TRIGGER "cdep_promotion_redemptions_del"
AFTER DELETE ON "promotion_redemptions"
DEFERRABLE INITIALLY DEFERRED
FOR EACH ROW
EXECUTE FUNCTION scalius_compat."cdep_promotion_redemptions_del_fn"();
--> statement-breakpoint
INSERT INTO scalius_schema_migrations (version, name, source_sha256) VALUES (236, '0236_promotion_budget_currency', '0e2d6544bdc416c0a0852727522812962de02abe4ab8c7fb335c1f3a29630f17');
