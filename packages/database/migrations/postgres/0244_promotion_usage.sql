-- A code discount's uses and what it gave, per currency, kept as its
-- redemptions are written. Each cart pricing and each order counted and summed
-- every past redemption of the code; now they read one row per currency.
-- - promotion_usage: moved by the insert trigger of promotion_redemptions
--   (which are never changed or deleted). The total and spend guards read it.
-- - The cache triggers of promotion_redemptions go: no public page shows
--   whether a limited code is used up. Cart prices are not cached, automatic
--   discounts have no limit, and a countdown reads the promotion's own row.
-- rewrites promotion_usage: one new row per code discount and currency it was used in
CREATE TABLE "promotion_usage" (
	"promotion_id" text COLLATE "C" NOT NULL,
	"currency_code" text COLLATE "C" NOT NULL,
	"uses" bigint NOT NULL,
	"discount_minor" bigint NOT NULL,
	PRIMARY KEY("promotion_id", "currency_code"),
	FOREIGN KEY ("promotion_id") REFERENCES "promotions"("id") ON UPDATE no action ON DELETE cascade DEFERRABLE INITIALLY DEFERRED,
	CONSTRAINT "promotion_usage_nonnegative" CHECK("promotion_usage"."uses" >= 0 AND "promotion_usage"."discount_minor" >= 0)
);
--> statement-breakpoint
INSERT INTO promotion_usage (promotion_id, currency_code, uses, discount_minor)
SELECT promotion_id, currency_code, count(*) AS uses, sum(discount_amount_minor) AS discount_minor
  FROM promotion_redemptions GROUP BY promotion_id, currency_code;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION scalius_compat."promotion_redemptions_total_limit_guard_fn"()
RETURNS trigger
LANGUAGE plpgsql
AS $trigger_function$
BEGIN
  IF NOT coalesce(((
	SELECT max_redemptions FROM promotions WHERE id = NEW.promotion_id
) <= coalesce((
	SELECT sum(uses) FROM promotion_usage WHERE promotion_id = NEW.promotion_id
), 0)), false) THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'PROMOTION_REDEMPTION_TOTAL_LIMIT';
  RETURN NEW;
END
$trigger_function$;
--> statement-breakpoint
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
		SELECT discount_minor FROM promotion_usage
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
CREATE OR REPLACE FUNCTION scalius_compat."promotion_usage_redeemed_fn"()
RETURNS trigger
LANGUAGE plpgsql
AS $trigger_function$
BEGIN
  INSERT INTO promotion_usage (promotion_id, currency_code, uses, discount_minor)
	VALUES (NEW.promotion_id, NEW.currency_code, 1, NEW.discount_amount_minor)
	ON CONFLICT (promotion_id, currency_code) DO UPDATE SET
		uses = promotion_usage.uses + 1,
		discount_minor = promotion_usage.discount_minor + excluded.discount_minor;
  RETURN NEW;
END
$trigger_function$;
CREATE TRIGGER "promotion_usage_redeemed"
AFTER INSERT ON "promotion_redemptions"
FOR EACH ROW EXECUTE FUNCTION scalius_compat."promotion_usage_redeemed_fn"();
--> statement-breakpoint
DROP TRIGGER IF EXISTS "cdep_promotion_redemptions_ins" ON "promotion_redemptions";
--> statement-breakpoint
DROP TRIGGER IF EXISTS "cdep_promotion_redemptions_upd" ON "promotion_redemptions";
--> statement-breakpoint
DROP TRIGGER IF EXISTS "cdep_promotion_redemptions_upd_old" ON "promotion_redemptions";
--> statement-breakpoint
DROP TRIGGER IF EXISTS "cdep_promotion_redemptions_del" ON "promotion_redemptions";
--> statement-breakpoint
DROP FUNCTION IF EXISTS scalius_compat."cdep_promotion_redemptions_ins_fn"();
--> statement-breakpoint
DROP FUNCTION IF EXISTS scalius_compat."cdep_promotion_redemptions_upd_fn"();
--> statement-breakpoint
DROP FUNCTION IF EXISTS scalius_compat."cdep_promotion_redemptions_upd_old_fn"();
--> statement-breakpoint
DROP FUNCTION IF EXISTS scalius_compat."cdep_promotion_redemptions_del_fn"();
--> statement-breakpoint
INSERT INTO scalius_schema_migrations (version, name, source_sha256) VALUES (244, '0244_promotion_usage', '9bc1b96e88dfee0824da8a355946a060cf1c160920782f21362f05d0d343e7f6');
