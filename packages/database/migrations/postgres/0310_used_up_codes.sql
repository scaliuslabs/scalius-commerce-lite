-- See ../0310_used_up_codes.sql.
CREATE OR REPLACE FUNCTION scalius_compat."cdep_promotion_usage_ins_fn"()
RETURNS trigger
LANGUAGE plpgsql
AS $trigger_function$
BEGIN
  IF NOT coalesce((EXISTS (SELECT 1 FROM promotions WHERE promotions.id = NEW.promotion_id AND (promotions.max_redemptions <= NEW.uses + coalesce((SELECT sum(others.uses) FROM promotion_usage AS others WHERE others.promotion_id = NEW.promotion_id AND others.currency_code <> NEW.currency_code), 0) OR (promotions.budget_currency_code = NEW.currency_code AND promotions.max_discount_spend_minor <= NEW.discount_minor)))), false) THEN
    RETURN NULL;
  END IF;
  PERFORM scalius_compat."cache_dep_bump"(ARRAY(SELECT key_list.value AS dep FROM unnest(ARRAY['promo:' || NEW."promotion_id", 'promo:*', 't:promotion_usage']::text[]) AS key_list(value)));
  RETURN NULL;
END
$trigger_function$;
CREATE CONSTRAINT TRIGGER "cdep_promotion_usage_ins"
AFTER INSERT ON "promotion_usage"
DEFERRABLE INITIALLY DEFERRED
FOR EACH ROW
EXECUTE FUNCTION scalius_compat."cdep_promotion_usage_ins_fn"();
--> statement-breakpoint
CREATE OR REPLACE FUNCTION scalius_compat."cdep_promotion_usage_del_fn"()
RETURNS trigger
LANGUAGE plpgsql
AS $trigger_function$
BEGIN
  IF NOT coalesce((EXISTS (SELECT 1 FROM promotions WHERE promotions.id = OLD.promotion_id AND (promotions.max_redemptions <= OLD.uses + coalesce((SELECT sum(others.uses) FROM promotion_usage AS others WHERE others.promotion_id = OLD.promotion_id AND others.currency_code <> OLD.currency_code), 0) OR (promotions.budget_currency_code = OLD.currency_code AND promotions.max_discount_spend_minor <= OLD.discount_minor)))), false) THEN
    RETURN NULL;
  END IF;
  PERFORM scalius_compat."cache_dep_bump"(ARRAY(SELECT key_list.value AS dep FROM unnest(ARRAY['promo:' || OLD."promotion_id", 'promo:*', 't:promotion_usage']::text[]) AS key_list(value)));
  RETURN NULL;
END
$trigger_function$;
CREATE CONSTRAINT TRIGGER "cdep_promotion_usage_del"
AFTER DELETE ON "promotion_usage"
DEFERRABLE INITIALLY DEFERRED
FOR EACH ROW
EXECUTE FUNCTION scalius_compat."cdep_promotion_usage_del_fn"();
--> statement-breakpoint
CREATE OR REPLACE FUNCTION scalius_compat."cdep_promotion_usage_upd_fn"()
RETURNS trigger
LANGUAGE plpgsql
AS $trigger_function$
BEGIN
  IF NOT coalesce((EXISTS (SELECT 1 FROM promotions WHERE promotions.id = NEW.promotion_id AND (promotions.max_redemptions <= NEW.uses + coalesce((SELECT sum(others.uses) FROM promotion_usage AS others WHERE others.promotion_id = NEW.promotion_id AND others.currency_code <> NEW.currency_code), 0) OR (promotions.budget_currency_code = NEW.currency_code AND promotions.max_discount_spend_minor <= NEW.discount_minor)))), false) THEN
    RETURN NULL;
  END IF;
  PERFORM scalius_compat."cache_dep_bump"(ARRAY(SELECT key_list.value AS dep FROM unnest(ARRAY['promo:' || NEW."promotion_id", 'promo:*', 't:promotion_usage']::text[]) AS key_list(value)));
  RETURN NULL;
END
$trigger_function$;
CREATE CONSTRAINT TRIGGER "cdep_promotion_usage_upd"
AFTER UPDATE ON "promotion_usage"
DEFERRABLE INITIALLY DEFERRED
FOR EACH ROW
WHEN ((OLD."promotion_id" IS DISTINCT FROM NEW."promotion_id" OR OLD."currency_code" IS DISTINCT FROM NEW."currency_code" OR OLD."uses" IS DISTINCT FROM NEW."uses" OR OLD."discount_minor" IS DISTINCT FROM NEW."discount_minor"))
EXECUTE FUNCTION scalius_compat."cdep_promotion_usage_upd_fn"();
--> statement-breakpoint
CREATE OR REPLACE FUNCTION scalius_compat."cdep_promotion_usage_upd_old_fn"()
RETURNS trigger
LANGUAGE plpgsql
AS $trigger_function$
BEGIN
  IF NOT coalesce((EXISTS (SELECT 1 FROM promotions WHERE promotions.id = OLD.promotion_id AND (promotions.max_redemptions <= OLD.uses + coalesce((SELECT sum(others.uses) FROM promotion_usage AS others WHERE others.promotion_id = OLD.promotion_id AND others.currency_code <> OLD.currency_code), 0) OR (promotions.budget_currency_code = OLD.currency_code AND promotions.max_discount_spend_minor <= OLD.discount_minor)))), false) THEN
    RETURN NULL;
  END IF;
  PERFORM scalius_compat."cache_dep_bump"(ARRAY(SELECT key_list.value AS dep FROM unnest(ARRAY['promo:' || OLD."promotion_id", 'promo:*', 't:promotion_usage']::text[]) AS key_list(value)));
  RETURN NULL;
END
$trigger_function$;
CREATE CONSTRAINT TRIGGER "cdep_promotion_usage_upd_old"
AFTER UPDATE ON "promotion_usage"
DEFERRABLE INITIALLY DEFERRED
FOR EACH ROW
WHEN ((OLD."promotion_id" IS DISTINCT FROM NEW."promotion_id" OR OLD."uses" IS DISTINCT FROM NEW."uses" OR OLD."currency_code" IS DISTINCT FROM NEW."currency_code" OR OLD."discount_minor" IS DISTINCT FROM NEW."discount_minor"))
EXECUTE FUNCTION scalius_compat."cdep_promotion_usage_upd_old_fn"();
--> statement-breakpoint
INSERT INTO scalius_schema_migrations (version, name, source_sha256) VALUES (310, '0310_used_up_codes', '23dab72c84a689d04f96ebb01566460ec3df21ffd0b4321b1c7030b971abf850');
