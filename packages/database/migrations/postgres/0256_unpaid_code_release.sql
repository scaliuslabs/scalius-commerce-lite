-- A limited discount code gets its use back when the order it was made with ends before it was
-- placed: an online checkout that was never paid. Its redemption counted for good, so a buyer whose
-- payment failed could never use a code of one use per customer, and unpaid checkouts ate the
-- first orders and the budget of a code.
-- - promotion_redemption_releases: one row per use given back, written by the trigger on the
--   order's move from incomplete to cancelled, whoever moves it. Redemptions are never changed.
-- - promotion_usage follows it, and so the total and the spend guard, which read that table.
-- - The guard of the uses per customer counts no use given back.
-- A placed order that is cancelled or refunded keeps its use, as before.
-- rewrites promotion_redemption_releases: one new row per code used by a checkout the cleanup ended unpaid
CREATE TABLE "promotion_redemption_releases" (
	"redemption_id" text COLLATE "C" PRIMARY KEY NOT NULL,
	"created_at" bigint DEFAULT (cast(strftime('%s','now') as bigint)) NOT NULL,
	FOREIGN KEY ("redemption_id") REFERENCES "promotion_redemptions"("id") ON UPDATE no action ON DELETE restrict DEFERRABLE INITIALLY DEFERRED
);
--> statement-breakpoint
CREATE OR REPLACE FUNCTION scalius_compat."promotion_usage_released_fn"()
RETURNS trigger
LANGUAGE plpgsql
AS $trigger_function$
BEGIN
  UPDATE promotion_usage SET
		uses = uses - 1,
		discount_minor = discount_minor - (SELECT discount_amount_minor FROM promotion_redemptions WHERE id = NEW.redemption_id)
	WHERE promotion_id = (SELECT promotion_id FROM promotion_redemptions WHERE id = NEW.redemption_id)
		AND currency_code = (SELECT currency_code FROM promotion_redemptions WHERE id = NEW.redemption_id);
  RETURN NEW;
END
$trigger_function$;
CREATE TRIGGER "promotion_usage_released"
AFTER INSERT ON "promotion_redemption_releases"
FOR EACH ROW EXECUTE FUNCTION scalius_compat."promotion_usage_released_fn"();
--> statement-breakpoint
INSERT INTO promotion_redemption_releases (redemption_id)
SELECT redemption.id FROM abandoned_checkouts AS ended
JOIN orders ON orders.id = ended.checkout_id AND orders.status = 'cancelled'
JOIN promotion_redemptions AS redemption ON redemption.order_id = orders.id
WHERE ended.id = 'ab_ch_sys_' || orders.id;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION scalius_compat."promotion_redemptions_release_unplaced_fn"()
RETURNS trigger
LANGUAGE plpgsql
AS $trigger_function$
BEGIN
  IF NOT coalesce((OLD.status = 'incomplete' AND NEW.status = 'cancelled'), false) THEN
    RETURN NEW;
  END IF;
  INSERT INTO promotion_redemption_releases (redemption_id)
	SELECT id FROM promotion_redemptions WHERE order_id = NEW.id;
  RETURN NEW;
END
$trigger_function$;
CREATE TRIGGER "promotion_redemptions_release_unplaced"
AFTER UPDATE OF "status" ON "orders"
FOR EACH ROW EXECUTE FUNCTION scalius_compat."promotion_redemptions_release_unplaced_fn"();
--> statement-breakpoint
CREATE OR REPLACE FUNCTION scalius_compat."promotion_redemptions_customer_limit_guard_fn"()
RETURNS trigger
LANGUAGE plpgsql
AS $trigger_function$
BEGIN
  IF NOT coalesce(((
	SELECT max_redemptions_per_customer FROM promotions WHERE id = NEW.promotion_id
) <= (
	SELECT count(*) FROM promotion_redemptions AS used
	WHERE used.promotion_id = NEW.promotion_id AND used.customer_id = NEW.customer_id
		AND NOT EXISTS (SELECT 1 FROM promotion_redemption_releases WHERE redemption_id = used.id)
)), false) THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'PROMOTION_REDEMPTION_CUSTOMER_LIMIT';
  RETURN NEW;
END
$trigger_function$;
--> statement-breakpoint
INSERT INTO scalius_schema_migrations (version, name, source_sha256) VALUES (256, '0256_unpaid_code_release', 'ed26b68c6403fae65542f87118c30ca1ae436e252d0d0acd4562ee0a50dacc76');
