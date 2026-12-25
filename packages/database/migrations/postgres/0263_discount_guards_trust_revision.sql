-- The code an order was discounted with may be one an app gave out for a discount of the store
-- (checkout.discounts `claims`), which stands in no row of promotion_codes. The two guards of an
-- order's discount no longer look the code up: every change of a discount's codes moves its
-- revision, and that they still compare, so a code turned off or taken away before the order is
-- written is refused as before.
CREATE OR REPLACE FUNCTION scalius_compat."promotion_redemptions_reference_guard_fn"()
RETURNS trigger
LANGUAGE plpgsql
AS $trigger_function$
BEGIN
  IF NOT coalesce((NOT EXISTS (
	SELECT 1 FROM promotions AS promotion
	WHERE promotion.id = NEW.promotion_id
		AND promotion.method = 'code'
		AND promotion.status = 'active'
		AND promotion.deleted_at IS NULL
		AND promotion.revision = NEW.promotion_revision
		AND (promotion.starts_at IS NULL OR promotion.starts_at <= unixepoch())
		AND (promotion.ends_at IS NULL OR promotion.ends_at > unixepoch())
)), false) THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'PROMOTION_REDEMPTION_NOT_ELIGIBLE';
  RETURN NEW;
END
$trigger_function$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION scalius_compat."order_discount_allocations_reference_guard_fn"()
RETURNS trigger
LANGUAGE plpgsql
AS $trigger_function$
BEGIN
  IF NOT coalesce((NOT EXISTS (
	SELECT 1
	FROM promotions AS promotion
	JOIN promotion_effects AS effect
		ON effect.promotion_id = promotion.id
	WHERE promotion.id = NEW.promotion_id
		AND promotion.revision = NEW.promotion_revision
		AND promotion.method = NEW.method
		AND promotion.name = NEW.promotion_name
		AND effect.id = NEW.effect_id
		AND effect.kind = NEW.effect_kind
		AND effect.target = NEW.target
)
OR (
	NEW.target IN ('line', 'order')
	AND NOT EXISTS (
		SELECT 1 FROM order_items
		WHERE id = NEW.order_item_id
			AND order_id = NEW.order_id
			AND quantity = NEW.quantity
	)
)), false) THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'ORDER_DISCOUNT_ALLOCATION_REFERENCE_MISMATCH';
  RETURN NEW;
END
$trigger_function$;
--> statement-breakpoint
INSERT INTO scalius_schema_migrations (version, name, source_sha256) VALUES (263, '0263_discount_guards_trust_revision', 'a1faf6895c9ba1b549e2e54410b61b7c7e4a4cc8cda836b1ddc8e1a11a705ffd');
