-- See ../0302_triggers_hold_first.sql.
CREATE OR REPLACE FUNCTION scalius_compat."account_order_totals_order_del_fn"()
RETURNS trigger
LANGUAGE plpgsql
AS $trigger_function$
BEGIN
  IF coalesce((OLD.account_owner_customer_id IS NOT NULL AND NOT (OLD.deleted_at IS NOT NULL OR OLD.status = 'incomplete')), false) THEN
    INSERT INTO account_order_totals (customer_id, currency_code, orders_count, spent_minor, updated_at)
    SELECT id, OLD.currency_code, 0, 0, unixepoch() FROM customers WHERE id = OLD.account_owner_customer_id AND erased_at IS NULL
    ON CONFLICT (customer_id, currency_code) DO UPDATE SET updated_at = account_order_totals.updated_at;
  END IF;
  IF NOT coalesce(((OLD.account_owner_customer_id IS NOT NULL AND OLD.deleted_at IS NULL AND OLD.status <> 'incomplete')), false) THEN
    RETURN OLD;
  END IF;
  INSERT INTO account_order_totals (customer_id, currency_code, orders_count, spent_minor, updated_at)
    SELECT customers.id, OLD.currency_code, count(orders.id), COALESCE(sum(max(orders.paid_amount_minor - orders.disputed_minor, 0)), 0), unixepoch()
    FROM customers LEFT JOIN orders ON orders.account_owner_customer_id = customers.id AND orders.currency_code = OLD.currency_code
      AND orders.deleted_at IS NULL AND orders.status <> 'incomplete'
    WHERE customers.id = OLD.account_owner_customer_id AND customers.erased_at IS NULL
    GROUP BY customers.id
    ON CONFLICT (customer_id, currency_code) DO UPDATE SET orders_count = excluded.orders_count,
      spent_minor = excluded.spent_minor, updated_at = excluded.updated_at;
  RETURN OLD;
END
$trigger_function$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION scalius_compat."account_order_totals_order_ins_fn"()
RETURNS trigger
LANGUAGE plpgsql
AS $trigger_function$
BEGIN
  IF coalesce((NEW.account_owner_customer_id IS NOT NULL AND NOT (NEW.deleted_at IS NOT NULL OR NEW.status = 'incomplete')), false) THEN
    INSERT INTO account_order_totals (customer_id, currency_code, orders_count, spent_minor, updated_at)
    SELECT id, NEW.currency_code, 0, 0, unixepoch() FROM customers WHERE id = NEW.account_owner_customer_id AND erased_at IS NULL
    ON CONFLICT (customer_id, currency_code) DO UPDATE SET updated_at = account_order_totals.updated_at;
  END IF;
  IF NOT coalesce(((NEW.account_owner_customer_id IS NOT NULL AND NEW.deleted_at IS NULL AND NEW.status <> 'incomplete')), false) THEN
    RETURN NEW;
  END IF;
  INSERT INTO account_order_totals (customer_id, currency_code, orders_count, spent_minor, updated_at)
    SELECT customers.id, NEW.currency_code, count(orders.id), COALESCE(sum(max(orders.paid_amount_minor - orders.disputed_minor, 0)), 0), unixepoch()
    FROM customers LEFT JOIN orders ON orders.account_owner_customer_id = customers.id AND orders.currency_code = NEW.currency_code
      AND orders.deleted_at IS NULL AND orders.status <> 'incomplete'
    WHERE customers.id = NEW.account_owner_customer_id AND customers.erased_at IS NULL
    GROUP BY customers.id
    ON CONFLICT (customer_id, currency_code) DO UPDATE SET orders_count = excluded.orders_count,
      spent_minor = excluded.spent_minor, updated_at = excluded.updated_at;
  RETURN NEW;
END
$trigger_function$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION scalius_compat."account_order_totals_order_upd_fn"()
RETURNS trigger
LANGUAGE plpgsql
AS $trigger_function$
BEGIN
  IF coalesce((NEW.account_owner_customer_id IS NOT NULL AND NOT ((OLD.deleted_at IS NOT NULL OR OLD.status = 'incomplete') AND (NEW.deleted_at IS NOT NULL OR NEW.status = 'incomplete')) AND (OLD.account_owner_customer_id IS DISTINCT FROM NEW.account_owner_customer_id
      OR OLD.currency_code IS DISTINCT FROM NEW.currency_code OR OLD.paid_amount_minor IS DISTINCT FROM NEW.paid_amount_minor OR OLD.disputed_minor IS DISTINCT FROM NEW.disputed_minor
      OR OLD.deleted_at IS DISTINCT FROM NEW.deleted_at OR OLD.status = 'incomplete' OR NEW.status = 'incomplete')), false) THEN
    INSERT INTO account_order_totals (customer_id, currency_code, orders_count, spent_minor, updated_at)
    SELECT id, NEW.currency_code, 0, 0, unixepoch() FROM customers WHERE id = NEW.account_owner_customer_id AND erased_at IS NULL
    ON CONFLICT (customer_id, currency_code) DO UPDATE SET updated_at = account_order_totals.updated_at;
  END IF;
  IF NOT coalesce((NEW.account_owner_customer_id IS NOT NULL AND ((OLD.account_owner_customer_id IS NOT NULL AND OLD.deleted_at IS NULL AND OLD.status <> 'incomplete') OR (NEW.account_owner_customer_id IS NOT NULL AND NEW.deleted_at IS NULL AND NEW.status <> 'incomplete')) AND (OLD.account_owner_customer_id IS DISTINCT FROM NEW.account_owner_customer_id OR OLD.currency_code IS DISTINCT FROM NEW.currency_code OR OLD.paid_amount_minor IS DISTINCT FROM NEW.paid_amount_minor OR OLD.disputed_minor IS DISTINCT FROM NEW.disputed_minor OR OLD.deleted_at IS DISTINCT FROM NEW.deleted_at OR (OLD.status IS DISTINCT FROM NEW.status AND (OLD.status = 'incomplete' OR NEW.status = 'incomplete')))), false) THEN
    RETURN NEW;
  END IF;
  INSERT INTO account_order_totals (customer_id, currency_code, orders_count, spent_minor, updated_at)
    SELECT customers.id, NEW.currency_code, count(orders.id), COALESCE(sum(max(orders.paid_amount_minor - orders.disputed_minor, 0)), 0), unixepoch()
    FROM customers LEFT JOIN orders ON orders.account_owner_customer_id = customers.id AND orders.currency_code = NEW.currency_code
      AND orders.deleted_at IS NULL AND orders.status <> 'incomplete'
    WHERE customers.id = NEW.account_owner_customer_id AND customers.erased_at IS NULL
    GROUP BY customers.id
    ON CONFLICT (customer_id, currency_code) DO UPDATE SET orders_count = excluded.orders_count,
      spent_minor = excluded.spent_minor, updated_at = excluded.updated_at;
  RETURN NEW;
END
$trigger_function$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION scalius_compat."account_order_totals_order_upd_old_fn"()
RETURNS trigger
LANGUAGE plpgsql
AS $trigger_function$
BEGIN
  IF coalesce((OLD.account_owner_customer_id IS NOT NULL AND NOT (OLD.deleted_at IS NOT NULL OR OLD.status = 'incomplete') AND (OLD.account_owner_customer_id IS DISTINCT FROM NEW.account_owner_customer_id OR OLD.currency_code IS DISTINCT FROM NEW.currency_code)), false) THEN
    INSERT INTO account_order_totals (customer_id, currency_code, orders_count, spent_minor, updated_at)
    SELECT id, OLD.currency_code, 0, 0, unixepoch() FROM customers WHERE id = OLD.account_owner_customer_id AND erased_at IS NULL
    ON CONFLICT (customer_id, currency_code) DO UPDATE SET updated_at = account_order_totals.updated_at;
  END IF;
  IF NOT coalesce(((OLD.account_owner_customer_id IS NOT NULL AND OLD.deleted_at IS NULL AND OLD.status <> 'incomplete') AND (OLD.account_owner_customer_id IS DISTINCT FROM NEW.account_owner_customer_id OR OLD.currency_code IS DISTINCT FROM NEW.currency_code)), false) THEN
    RETURN NEW;
  END IF;
  INSERT INTO account_order_totals (customer_id, currency_code, orders_count, spent_minor, updated_at)
    SELECT customers.id, OLD.currency_code, count(orders.id), COALESCE(sum(max(orders.paid_amount_minor - orders.disputed_minor, 0)), 0), unixepoch()
    FROM customers LEFT JOIN orders ON orders.account_owner_customer_id = customers.id AND orders.currency_code = OLD.currency_code
      AND orders.deleted_at IS NULL AND orders.status <> 'incomplete'
    WHERE customers.id = OLD.account_owner_customer_id AND customers.erased_at IS NULL
    GROUP BY customers.id
    ON CONFLICT (customer_id, currency_code) DO UPDATE SET orders_count = excluded.orders_count,
      spent_minor = excluded.spent_minor, updated_at = excluded.updated_at;
  RETURN NEW;
END
$trigger_function$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION scalius_compat."analytics_facts_unseal_delete_fn"()
RETURNS trigger
LANGUAGE plpgsql
AS $trigger_function$
BEGIN
  IF coalesce((OLD.created_at < (unixepoch() + 60) / 86400 * 86400), false) THEN
    INSERT INTO checkout_fences (scope, revision) VALUES ('hold:days', 1) ON CONFLICT (scope) DO NOTHING;
    PERFORM 1 FROM checkout_fences WHERE scope = 'hold:days' FOR SHARE;
  END IF;
  IF NOT coalesce((EXISTS (SELECT 1 FROM analytics_sealed_days s WHERE s.day = ((cast(OLD.created_at / 86400 as bigint) - case when OLD.created_at < 0 and OLD.created_at <> cast(OLD.created_at / 86400 as bigint) * 86400 then 1 else 0 end) * 86400))), false) THEN
    RETURN OLD;
  END IF;
  DELETE FROM analytics_sealed_days WHERE day IN (((cast(OLD.created_at / 86400 as bigint) - case when OLD.created_at < 0 and OLD.created_at <> cast(OLD.created_at / 86400 as bigint) * 86400 then 1 else 0 end) * 86400));
  RETURN OLD;
END
$trigger_function$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION scalius_compat."analytics_facts_unseal_insert_fn"()
RETURNS trigger
LANGUAGE plpgsql
AS $trigger_function$
BEGIN
  IF coalesce((NEW.created_at < (unixepoch() + 60) / 86400 * 86400), false) THEN
    INSERT INTO checkout_fences (scope, revision) VALUES ('hold:days', 1) ON CONFLICT (scope) DO NOTHING;
    PERFORM 1 FROM checkout_fences WHERE scope = 'hold:days' FOR SHARE;
  END IF;
  IF NOT coalesce((EXISTS (SELECT 1 FROM analytics_sealed_days s WHERE s.day = ((cast(NEW.created_at / 86400 as bigint) - case when NEW.created_at < 0 and NEW.created_at <> cast(NEW.created_at / 86400 as bigint) * 86400 then 1 else 0 end) * 86400))), false) THEN
    RETURN NEW;
  END IF;
  DELETE FROM analytics_sealed_days WHERE day IN (((cast(NEW.created_at / 86400 as bigint) - case when NEW.created_at < 0 and NEW.created_at <> cast(NEW.created_at / 86400 as bigint) * 86400 then 1 else 0 end) * 86400));
  RETURN NEW;
END
$trigger_function$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION scalius_compat."analytics_facts_unseal_update_fn"()
RETURNS trigger
LANGUAGE plpgsql
AS $trigger_function$
BEGIN
  IF coalesce((least(OLD.created_at, NEW.created_at) < (unixepoch() + 60) / 86400 * 86400), false) THEN
    INSERT INTO checkout_fences (scope, revision) VALUES ('hold:days', 1) ON CONFLICT (scope) DO NOTHING;
    PERFORM 1 FROM checkout_fences WHERE scope = 'hold:days' FOR SHARE;
  END IF;
  IF NOT coalesce((EXISTS (SELECT 1 FROM analytics_sealed_days s WHERE s.day = ((cast(OLD.created_at / 86400 as bigint) - case when OLD.created_at < 0 and OLD.created_at <> cast(OLD.created_at / 86400 as bigint) * 86400 then 1 else 0 end) * 86400)) OR EXISTS (SELECT 1 FROM analytics_sealed_days s WHERE s.day = ((cast(NEW.created_at / 86400 as bigint) - case when NEW.created_at < 0 and NEW.created_at <> cast(NEW.created_at / 86400 as bigint) * 86400 then 1 else 0 end) * 86400))), false) THEN
    RETURN NEW;
  END IF;
  DELETE FROM analytics_sealed_days WHERE day IN (((cast(OLD.created_at / 86400 as bigint) - case when OLD.created_at < 0 and OLD.created_at <> cast(OLD.created_at / 86400 as bigint) * 86400 then 1 else 0 end) * 86400), ((cast(NEW.created_at / 86400 as bigint) - case when NEW.created_at < 0 and NEW.created_at <> cast(NEW.created_at / 86400 as bigint) * 86400 then 1 else 0 end) * 86400));
  RETURN NEW;
END
$trigger_function$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION scalius_compat."brands_localized_slug_taken_insert_fn"()
RETURNS trigger
LANGUAGE plpgsql
AS $trigger_function$
BEGIN
  INSERT INTO checkout_fences (scope, revision) VALUES ('hold:address:' || substr(md5(NEW.slug), 1, 2), 1) ON CONFLICT (scope) DO UPDATE SET revision = checkout_fences.revision;
  IF NOT coalesce((EXISTS (SELECT 1 FROM "localized_slugs" WHERE "localized_slugs"."resource_type" = 'brand' AND "localized_slugs"."slug" = NEW."slug" AND "localized_slugs"."resource_id" <> NEW."id")), false) THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'LOCALIZED_SLUG_TAKEN';
  RETURN NEW;
END
$trigger_function$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION scalius_compat."brands_localized_slug_taken_update_fn"()
RETURNS trigger
LANGUAGE plpgsql
AS $trigger_function$
BEGIN
  IF coalesce((NEW.slug IS DISTINCT FROM OLD.slug), false) THEN
    INSERT INTO checkout_fences (scope, revision) VALUES ('hold:address:' || substr(md5(NEW.slug), 1, 2), 1) ON CONFLICT (scope) DO UPDATE SET revision = checkout_fences.revision;
  END IF;
  IF NOT coalesce((EXISTS (SELECT 1 FROM "localized_slugs" WHERE "localized_slugs"."resource_type" = 'brand' AND "localized_slugs"."slug" = NEW."slug" AND "localized_slugs"."resource_id" <> NEW."id")), false) THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'LOCALIZED_SLUG_TAKEN';
  RETURN NEW;
END
$trigger_function$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION scalius_compat."categories_localized_slug_taken_insert_fn"()
RETURNS trigger
LANGUAGE plpgsql
AS $trigger_function$
BEGIN
  INSERT INTO checkout_fences (scope, revision) VALUES ('hold:categories', 1) ON CONFLICT (scope) DO UPDATE SET revision = checkout_fences.revision;
    INSERT INTO checkout_fences (scope, revision) VALUES ('hold:address:' || substr(md5(NEW.slug), 1, 2), 1) ON CONFLICT (scope) DO UPDATE SET revision = checkout_fences.revision;
  IF NOT coalesce((EXISTS (SELECT 1 FROM "localized_slugs" WHERE "localized_slugs"."resource_type" = 'category' AND "localized_slugs"."slug" = NEW."slug" AND "localized_slugs"."resource_id" <> NEW."id")), false) THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'LOCALIZED_SLUG_TAKEN';
  RETURN NEW;
END
$trigger_function$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION scalius_compat."categories_localized_slug_taken_update_fn"()
RETURNS trigger
LANGUAGE plpgsql
AS $trigger_function$
BEGIN
  IF coalesce((NEW.slug IS DISTINCT FROM OLD.slug), false) THEN
    INSERT INTO checkout_fences (scope, revision) VALUES ('hold:address:' || substr(md5(NEW.slug), 1, 2), 1) ON CONFLICT (scope) DO UPDATE SET revision = checkout_fences.revision;
  END IF;
  IF NOT coalesce((EXISTS (SELECT 1 FROM "localized_slugs" WHERE "localized_slugs"."resource_type" = 'category' AND "localized_slugs"."slug" = NEW."slug" AND "localized_slugs"."resource_id" <> NEW."id")), false) THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'LOCALIZED_SLUG_TAKEN';
  RETURN NEW;
END
$trigger_function$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION scalius_compat."categories_tree_cycle_guard_fn"()
RETURNS trigger
LANGUAGE plpgsql
AS $trigger_function$
BEGIN
  IF coalesce((NEW.parent_id IS DISTINCT FROM OLD.parent_id), false) THEN
    INSERT INTO checkout_fences (scope, revision) VALUES ('hold:categories', 1) ON CONFLICT (scope) DO UPDATE SET revision = checkout_fences.revision;
  END IF;
  IF NOT coalesce((NEW."parent_id" IS DISTINCT FROM OLD."parent_id"
  AND NEW."parent_id" IS NOT NULL
  AND (
    NEW."parent_id" = NEW."id"
    OR EXISTS (
      SELECT 1 FROM "category_closure" AS c
      WHERE c."ancestor_id" = NEW."id" AND c."descendant_id" = NEW."parent_id"
    )
  )), false) THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'category cannot move under itself or its descendants';
  RETURN NEW;
END
$trigger_function$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION scalius_compat."categories_tree_parent_insert_guard_fn"()
RETURNS trigger
LANGUAGE plpgsql
AS $trigger_function$
BEGIN
  IF coalesce((NEW.parent_id IS NOT NULL), false) THEN
    UPDATE categories SET updated_at = updated_at WHERE id = NEW.parent_id;
  END IF;
  IF NOT coalesce((NEW."parent_id" IS NOT NULL
  AND (
    NEW."parent_id" = NEW."id"
    OR NOT EXISTS (
      SELECT 1 FROM "categories" AS p
      WHERE p."id" = NEW."parent_id" AND p."deleted_at" IS NULL
    )
  )), false) THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'category parent must be another live category';
  RETURN NEW;
END
$trigger_function$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION scalius_compat."categories_tree_parent_update_guard_fn"()
RETURNS trigger
LANGUAGE plpgsql
AS $trigger_function$
BEGIN
  IF coalesce((NEW.parent_id IS NOT NULL AND NEW.parent_id IS DISTINCT FROM OLD.parent_id), false) THEN
    UPDATE categories SET updated_at = updated_at WHERE id = NEW.parent_id;
  END IF;
  IF NOT coalesce((NEW."parent_id" IS DISTINCT FROM OLD."parent_id"
  AND NEW."parent_id" IS NOT NULL
  AND NOT EXISTS (
    SELECT 1 FROM "categories" AS p
    WHERE p."id" = NEW."parent_id" AND p."deleted_at" IS NULL
  )), false) THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'category parent must be another live category';
  RETURN NEW;
END
$trigger_function$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION scalius_compat."conversations_buyer_account_order_fn"()
RETURNS trigger
LANGUAGE plpgsql
AS $trigger_function$
BEGIN
  IF coalesce((NEW.subject_type <> 'store' AND NEW.order_id IS NOT NULL), false) THEN
    UPDATE orders SET updated_at = updated_at WHERE id = NEW.order_id;
  END IF;
  IF NOT coalesce((NEW.subject_type <> 'store' AND NEW.order_id IS NOT NULL), false) THEN
    RETURN NEW;
  END IF;
  UPDATE conversations SET buyer_account_id = (SELECT owner_order.account_owner_customer_id FROM orders AS owner_order WHERE owner_order.id = NEW.order_id AND owner_order.deleted_at IS NULL) WHERE id = NEW.id;
  RETURN NEW;
END
$trigger_function$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION scalius_compat."customer_addresses_erased_owner_blocked_fn"()
RETURNS trigger
LANGUAGE plpgsql
AS $trigger_function$
BEGIN
  UPDATE customers SET updated_at = updated_at WHERE id = NEW.customer_id;
  IF NOT coalesce((EXISTS (SELECT 1 FROM "customers" WHERE "id" = NEW."customer_id" AND "erased_at" IS NOT NULL)), false) THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'CUSTOMER_ERASED';
  RETURN NEW;
END
$trigger_function$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION scalius_compat."customer_addresses_erased_owner_moved_fn"()
RETURNS trigger
LANGUAGE plpgsql
AS $trigger_function$
BEGIN
  IF coalesce((NEW.customer_id IS DISTINCT FROM OLD.customer_id), false) THEN
    UPDATE customers SET updated_at = updated_at WHERE id = NEW.customer_id;
  END IF;
  IF NOT coalesce((NEW."customer_id" IS DISTINCT FROM OLD."customer_id" AND EXISTS (SELECT 1 FROM "customers" WHERE "id" = NEW."customer_id" AND "erased_at" IS NOT NULL)), false) THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'CUSTOMER_ERASED';
  RETURN NEW;
END
$trigger_function$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION scalius_compat."customer_history_erased_owner_blocked_fn"()
RETURNS trigger
LANGUAGE plpgsql
AS $trigger_function$
BEGIN
  UPDATE customers SET updated_at = updated_at WHERE id = NEW.customer_id;
  IF NOT coalesce(((NEW."name" IS DISTINCT FROM '[erased]' OR NEW."email" IS NOT NULL OR NEW."phone" IS DISTINCT FROM '')
  AND EXISTS (SELECT 1 FROM "customers" WHERE "id" = NEW."customer_id" AND "erased_at" IS NOT NULL)), false) THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'CUSTOMER_ERASED';
  RETURN NEW;
END
$trigger_function$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION scalius_compat."customer_history_erased_owner_changed_fn"()
RETURNS trigger
LANGUAGE plpgsql
AS $trigger_function$
BEGIN
  IF coalesce((NEW.name IS DISTINCT FROM '[erased]' OR NEW.email IS NOT NULL OR NEW.phone IS DISTINCT FROM ''), false) THEN
    UPDATE customers SET updated_at = updated_at WHERE id = NEW.customer_id;
  END IF;
  IF NOT coalesce(((NEW."name" IS DISTINCT FROM '[erased]' OR NEW."email" IS NOT NULL OR NEW."phone" IS DISTINCT FROM '')
  AND EXISTS (SELECT 1 FROM "customers" WHERE "id" = NEW."customer_id" AND "erased_at" IS NOT NULL)), false) THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'CUSTOMER_ERASED';
  RETURN NEW;
END
$trigger_function$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION scalius_compat."customer_identities_erased_owner_blocked_fn"()
RETURNS trigger
LANGUAGE plpgsql
AS $trigger_function$
BEGIN
  UPDATE customers SET updated_at = updated_at WHERE id = NEW.customer_id;
  IF NOT coalesce((EXISTS (SELECT 1 FROM "customers" WHERE "id" = NEW."customer_id" AND "erased_at" IS NOT NULL)), false) THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'CUSTOMER_ERASED';
  RETURN NEW;
END
$trigger_function$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION scalius_compat."customer_identities_erased_owner_moved_fn"()
RETURNS trigger
LANGUAGE plpgsql
AS $trigger_function$
BEGIN
  IF coalesce((NEW.customer_id IS DISTINCT FROM OLD.customer_id), false) THEN
    UPDATE customers SET updated_at = updated_at WHERE id = NEW.customer_id;
  END IF;
  IF NOT coalesce((NEW."customer_id" IS DISTINCT FROM OLD."customer_id" AND EXISTS (SELECT 1 FROM "customers" WHERE "id" = NEW."customer_id" AND "erased_at" IS NOT NULL)), false) THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'CUSTOMER_ERASED';
  RETURN NEW;
END
$trigger_function$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION scalius_compat."customer_marketing_consent_events_erased_owner_blocked_fn"()
RETURNS trigger
LANGUAGE plpgsql
AS $trigger_function$
BEGIN
  UPDATE customers SET updated_at = updated_at WHERE id = NEW.customer_id;
  IF NOT coalesce((EXISTS (SELECT 1 FROM "customers" WHERE "id" = NEW."customer_id" AND "erased_at" IS NOT NULL)), false) THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'CUSTOMER_ERASED';
  RETURN NEW;
END
$trigger_function$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION scalius_compat."customer_marketing_consent_events_erased_owner_moved_fn"()
RETURNS trigger
LANGUAGE plpgsql
AS $trigger_function$
BEGIN
  IF coalesce((NEW.customer_id IS DISTINCT FROM OLD.customer_id), false) THEN
    UPDATE customers SET updated_at = updated_at WHERE id = NEW.customer_id;
  END IF;
  IF NOT coalesce((NEW."customer_id" IS DISTINCT FROM OLD."customer_id" AND EXISTS (SELECT 1 FROM "customers" WHERE "id" = NEW."customer_id" AND "erased_at" IS NOT NULL)), false) THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'CUSTOMER_ERASED';
  RETURN NEW;
END
$trigger_function$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION scalius_compat."customer_marketing_consents_erased_owner_blocked_fn"()
RETURNS trigger
LANGUAGE plpgsql
AS $trigger_function$
BEGIN
  UPDATE customers SET updated_at = updated_at WHERE id = NEW.customer_id;
  IF NOT coalesce((EXISTS (SELECT 1 FROM "customers" WHERE "id" = NEW."customer_id" AND "erased_at" IS NOT NULL)), false) THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'CUSTOMER_ERASED';
  RETURN NEW;
END
$trigger_function$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION scalius_compat."customer_marketing_consents_erased_owner_moved_fn"()
RETURNS trigger
LANGUAGE plpgsql
AS $trigger_function$
BEGIN
  IF coalesce((NEW.customer_id IS DISTINCT FROM OLD.customer_id), false) THEN
    UPDATE customers SET updated_at = updated_at WHERE id = NEW.customer_id;
  END IF;
  IF NOT coalesce((NEW."customer_id" IS DISTINCT FROM OLD."customer_id" AND EXISTS (SELECT 1 FROM "customers" WHERE "id" = NEW."customer_id" AND "erased_at" IS NOT NULL)), false) THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'CUSTOMER_ERASED';
  RETURN NEW;
END
$trigger_function$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION scalius_compat."customer_order_stats_order_del_fn"()
RETURNS trigger
LANGUAGE plpgsql
AS $trigger_function$
BEGIN
  IF coalesce((OLD.customer_id IS NOT NULL), false) THEN
    INSERT INTO customer_order_stats (customer_id, orders_count, total_spent_minor, updated_at)
    SELECT id, 0, 0, unixepoch() FROM customers WHERE id = OLD.customer_id
    ON CONFLICT (customer_id) DO UPDATE SET updated_at = customer_order_stats.updated_at;
  END IF;
  IF NOT coalesce((OLD.customer_id IS NOT NULL), false) THEN
    RETURN OLD;
  END IF;
  INSERT INTO customer_order_stats (customer_id, orders_count, total_spent_minor, first_order_at, last_order_at, updated_at)
    SELECT customers.id, count(orders.id), COALESCE(sum((CASE WHEN orders.currency_code = orders.shop_currency OR orders.total_amount_minor <= 0 THEN max(orders.paid_amount_minor - orders.disputed_minor, 0)
    ELSE CAST(round(max(orders.paid_amount_minor - orders.disputed_minor, 0) * 1.0 * orders.total_shop_minor / orders.total_amount_minor) AS bigint) END)), 0),
      min(CAST(orders.created_at AS bigint)), max(CAST(orders.created_at AS bigint)), unixepoch()
    FROM customers LEFT JOIN orders ON orders.customer_id = customers.id AND orders.deleted_at IS NULL AND orders.status <> 'incomplete'
    WHERE customers.id = OLD.customer_id
    GROUP BY customers.id
    ON CONFLICT (customer_id) DO UPDATE SET orders_count = excluded.orders_count, total_spent_minor = excluded.total_spent_minor,
      first_order_at = excluded.first_order_at, last_order_at = excluded.last_order_at, updated_at = excluded.updated_at;
  RETURN OLD;
END
$trigger_function$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION scalius_compat."customer_order_stats_order_ins_fn"()
RETURNS trigger
LANGUAGE plpgsql
AS $trigger_function$
BEGIN
  IF coalesce((NEW.customer_id IS NOT NULL), false) THEN
    INSERT INTO customer_order_stats (customer_id, orders_count, total_spent_minor, updated_at)
    SELECT id, 0, 0, unixepoch() FROM customers WHERE id = NEW.customer_id
    ON CONFLICT (customer_id) DO UPDATE SET updated_at = customer_order_stats.updated_at;
  END IF;
  IF NOT coalesce((NEW.customer_id IS NOT NULL), false) THEN
    RETURN NEW;
  END IF;
  INSERT INTO customer_order_stats (customer_id, orders_count, total_spent_minor, first_order_at, last_order_at, updated_at)
    SELECT customers.id, count(orders.id), COALESCE(sum((CASE WHEN orders.currency_code = orders.shop_currency OR orders.total_amount_minor <= 0 THEN max(orders.paid_amount_minor - orders.disputed_minor, 0)
    ELSE CAST(round(max(orders.paid_amount_minor - orders.disputed_minor, 0) * 1.0 * orders.total_shop_minor / orders.total_amount_minor) AS bigint) END)), 0),
      min(CAST(orders.created_at AS bigint)), max(CAST(orders.created_at AS bigint)), unixepoch()
    FROM customers LEFT JOIN orders ON orders.customer_id = customers.id AND orders.deleted_at IS NULL AND orders.status <> 'incomplete'
    WHERE customers.id = NEW.customer_id
    GROUP BY customers.id
    ON CONFLICT (customer_id) DO UPDATE SET orders_count = excluded.orders_count, total_spent_minor = excluded.total_spent_minor,
      first_order_at = excluded.first_order_at, last_order_at = excluded.last_order_at, updated_at = excluded.updated_at;
  RETURN NEW;
END
$trigger_function$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION scalius_compat."customer_order_stats_order_upd_fn"()
RETURNS trigger
LANGUAGE plpgsql
AS $trigger_function$
BEGIN
  IF coalesce((NEW.customer_id IS NULL OR (OLD.customer_id IS NOT DISTINCT FROM NEW.customer_id AND (((OLD.deleted_at IS NOT NULL OR OLD.status = 'incomplete') AND (NEW.deleted_at IS NOT NULL OR NEW.status = 'incomplete')) OR (
      OLD.paid_amount_minor IS NOT DISTINCT FROM NEW.paid_amount_minor AND OLD.disputed_minor IS NOT DISTINCT FROM NEW.disputed_minor
      AND OLD.deleted_at IS NOT DISTINCT FROM NEW.deleted_at AND OLD.created_at IS NOT DISTINCT FROM NEW.created_at AND OLD.status IS NOT DISTINCT FROM NEW.status
      AND OLD.total_shop_minor IS NOT DISTINCT FROM NEW.total_shop_minor AND OLD.total_amount_minor IS NOT DISTINCT FROM NEW.total_amount_minor)))), false) THEN
    RETURN NEW;
  END IF;
  IF coalesce((OLD.customer_id IS DISTINCT FROM NEW.customer_id OR OLD.paid_amount_minor IS DISTINCT FROM NEW.paid_amount_minor OR OLD.disputed_minor IS DISTINCT FROM NEW.disputed_minor
      OR OLD.deleted_at IS DISTINCT FROM NEW.deleted_at OR OLD.created_at IS DISTINCT FROM NEW.created_at OR OLD.status = 'incomplete' OR NEW.status = 'incomplete'
      OR OLD.total_shop_minor IS DISTINCT FROM NEW.total_shop_minor OR OLD.total_amount_minor IS DISTINCT FROM NEW.total_amount_minor), false) THEN
    INSERT INTO customer_order_stats (customer_id, orders_count, total_spent_minor, updated_at)
    SELECT id, 0, 0, unixepoch() FROM customers WHERE id = NEW.customer_id
    ON CONFLICT (customer_id) DO UPDATE SET updated_at = customer_order_stats.updated_at;
  END IF;
  IF NOT coalesce((NEW.customer_id IS NOT NULL AND (OLD.customer_id IS DISTINCT FROM NEW.customer_id OR OLD.paid_amount_minor IS DISTINCT FROM NEW.paid_amount_minor OR OLD.disputed_minor IS DISTINCT FROM NEW.disputed_minor OR OLD.deleted_at IS DISTINCT FROM NEW.deleted_at OR OLD.created_at IS DISTINCT FROM NEW.created_at OR (OLD.status IS DISTINCT FROM NEW.status AND (OLD.status = 'incomplete' OR NEW.status = 'incomplete')) OR (NEW.currency_code <> NEW.shop_currency AND (OLD.total_shop_minor IS DISTINCT FROM NEW.total_shop_minor OR OLD.total_amount_minor IS DISTINCT FROM NEW.total_amount_minor)))), false) THEN
    RETURN NEW;
  END IF;
  INSERT INTO customer_order_stats (customer_id, orders_count, total_spent_minor, first_order_at, last_order_at, updated_at)
    SELECT customers.id, count(orders.id), COALESCE(sum((CASE WHEN orders.currency_code = orders.shop_currency OR orders.total_amount_minor <= 0 THEN max(orders.paid_amount_minor - orders.disputed_minor, 0)
    ELSE CAST(round(max(orders.paid_amount_minor - orders.disputed_minor, 0) * 1.0 * orders.total_shop_minor / orders.total_amount_minor) AS bigint) END)), 0),
      min(CAST(orders.created_at AS bigint)), max(CAST(orders.created_at AS bigint)), unixepoch()
    FROM customers LEFT JOIN orders ON orders.customer_id = customers.id AND orders.deleted_at IS NULL AND orders.status <> 'incomplete'
    WHERE customers.id = NEW.customer_id
    GROUP BY customers.id
    ON CONFLICT (customer_id) DO UPDATE SET orders_count = excluded.orders_count, total_spent_minor = excluded.total_spent_minor,
      first_order_at = excluded.first_order_at, last_order_at = excluded.last_order_at, updated_at = excluded.updated_at;
  RETURN NEW;
END
$trigger_function$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION scalius_compat."customer_order_stats_order_upd_old_fn"()
RETURNS trigger
LANGUAGE plpgsql
AS $trigger_function$
BEGIN
  IF coalesce((OLD.customer_id IS NOT NULL AND OLD.customer_id IS DISTINCT FROM NEW.customer_id), false) THEN
    INSERT INTO customer_order_stats (customer_id, orders_count, total_spent_minor, updated_at)
    SELECT id, 0, 0, unixepoch() FROM customers WHERE id = OLD.customer_id
    ON CONFLICT (customer_id) DO UPDATE SET updated_at = customer_order_stats.updated_at;
  END IF;
  IF NOT coalesce((OLD.customer_id IS NOT NULL AND OLD.customer_id IS DISTINCT FROM NEW.customer_id), false) THEN
    RETURN NEW;
  END IF;
  INSERT INTO customer_order_stats (customer_id, orders_count, total_spent_minor, first_order_at, last_order_at, updated_at)
    SELECT customers.id, count(orders.id), COALESCE(sum((CASE WHEN orders.currency_code = orders.shop_currency OR orders.total_amount_minor <= 0 THEN max(orders.paid_amount_minor - orders.disputed_minor, 0)
    ELSE CAST(round(max(orders.paid_amount_minor - orders.disputed_minor, 0) * 1.0 * orders.total_shop_minor / orders.total_amount_minor) AS bigint) END)), 0),
      min(CAST(orders.created_at AS bigint)), max(CAST(orders.created_at AS bigint)), unixepoch()
    FROM customers LEFT JOIN orders ON orders.customer_id = customers.id AND orders.deleted_at IS NULL AND orders.status <> 'incomplete'
    WHERE customers.id = OLD.customer_id
    GROUP BY customers.id
    ON CONFLICT (customer_id) DO UPDATE SET orders_count = excluded.orders_count, total_spent_minor = excluded.total_spent_minor,
      first_order_at = excluded.first_order_at, last_order_at = excluded.last_order_at, updated_at = excluded.updated_at;
  RETURN NEW;
END
$trigger_function$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION scalius_compat."facet_scope_counts_rating_delete_fn"()
RETURNS trigger
LANGUAGE plpgsql
AS $trigger_function$
BEGIN
  INSERT INTO checkout_fences (scope, revision) VALUES ('hold:facets', 1) ON CONFLICT (scope) DO UPDATE SET revision = checkout_fences.revision;
  IF NOT coalesce((OLD.rating_avg_centi IS NOT NULL), false) THEN
    RETURN OLD;
  END IF;
  INSERT INTO product_facet_scope_counts (scope_kind, scope_id, facet_kind, facet_key, value_key, product_count, sample_product_id)
    SELECT d.scope_kind, d.scope_id, d.facet_kind, d.facet_key, d.value_key,
      coalesce((SELECT c.product_count FROM product_facet_scope_counts c WHERE c.scope_kind = d.scope_kind AND c.scope_id = d.scope_id AND c.facet_kind = d.facet_kind AND c.facet_key = d.facet_key AND c.value_key = d.value_key), 0) + sum(d.delta),
      (SELECT c.sample_product_id FROM product_facet_scope_counts c WHERE c.scope_kind = d.scope_kind AND c.scope_id = d.scope_id AND c.facet_kind = d.facet_kind AND c.facet_key = d.facet_key AND c.value_key = d.value_key)
    FROM (SELECT scope.scope_kind, scope.scope_id, 'rating' AS facet_kind, 'rating' AS facet_key,
      CAST(CAST(OLD.rating_avg_centi / 100 AS bigint) AS TEXT) AS value_key, -1 AS delta
    FROM (SELECT 'category' AS scope_kind, scope_buyer.category_id AS scope_id FROM product_buyer_state scope_buyer
      WHERE scope_buyer.product_id = OLD.product_id AND scope_buyer.is_public = 1 AND scope_buyer.category_id IS NOT NULL
      UNION ALL SELECT 'brand', scope_buyer.brand_id FROM product_buyer_state scope_buyer
      WHERE scope_buyer.product_id = OLD.product_id AND scope_buyer.is_public = 1 AND scope_buyer.brand_id IS NOT NULL) scope
    WHERE OLD.rating_avg_centi IS NOT NULL) d GROUP BY d.scope_kind, d.scope_id, d.facet_kind, d.facet_key, d.value_key HAVING sum(d.delta) != 0
    ON CONFLICT (scope_kind, scope_id, facet_kind, facet_key, value_key) DO UPDATE SET product_count = excluded.product_count, sample_product_id = excluded.sample_product_id;
  RETURN OLD;
END
$trigger_function$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION scalius_compat."facet_scope_counts_rating_insert_fn"()
RETURNS trigger
LANGUAGE plpgsql
AS $trigger_function$
BEGIN
  INSERT INTO checkout_fences (scope, revision) VALUES ('hold:facets', 1) ON CONFLICT (scope) DO UPDATE SET revision = checkout_fences.revision;
  IF NOT coalesce((NEW.rating_avg_centi IS NOT NULL), false) THEN
    RETURN NEW;
  END IF;
  INSERT INTO product_facet_scope_counts (scope_kind, scope_id, facet_kind, facet_key, value_key, product_count, sample_product_id)
    SELECT d.scope_kind, d.scope_id, d.facet_kind, d.facet_key, d.value_key,
      coalesce((SELECT c.product_count FROM product_facet_scope_counts c WHERE c.scope_kind = d.scope_kind AND c.scope_id = d.scope_id AND c.facet_kind = d.facet_kind AND c.facet_key = d.facet_key AND c.value_key = d.value_key), 0) + sum(d.delta),
      (SELECT c.sample_product_id FROM product_facet_scope_counts c WHERE c.scope_kind = d.scope_kind AND c.scope_id = d.scope_id AND c.facet_kind = d.facet_kind AND c.facet_key = d.facet_key AND c.value_key = d.value_key)
    FROM (SELECT scope.scope_kind, scope.scope_id, 'rating' AS facet_kind, 'rating' AS facet_key,
      CAST(CAST(NEW.rating_avg_centi / 100 AS bigint) AS TEXT) AS value_key, 1 AS delta
    FROM (SELECT 'category' AS scope_kind, scope_buyer.category_id AS scope_id FROM product_buyer_state scope_buyer
      WHERE scope_buyer.product_id = NEW.product_id AND scope_buyer.is_public = 1 AND scope_buyer.category_id IS NOT NULL
      UNION ALL SELECT 'brand', scope_buyer.brand_id FROM product_buyer_state scope_buyer
      WHERE scope_buyer.product_id = NEW.product_id AND scope_buyer.is_public = 1 AND scope_buyer.brand_id IS NOT NULL) scope
    WHERE NEW.rating_avg_centi IS NOT NULL) d GROUP BY d.scope_kind, d.scope_id, d.facet_kind, d.facet_key, d.value_key HAVING sum(d.delta) != 0
    ON CONFLICT (scope_kind, scope_id, facet_kind, facet_key, value_key) DO UPDATE SET product_count = excluded.product_count, sample_product_id = excluded.sample_product_id;
  RETURN NEW;
END
$trigger_function$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION scalius_compat."facet_scope_counts_rating_update_fn"()
RETURNS trigger
LANGUAGE plpgsql
AS $trigger_function$
BEGIN
  INSERT INTO checkout_fences (scope, revision) VALUES ('hold:facets', 1) ON CONFLICT (scope) DO UPDATE SET revision = checkout_fences.revision;
  IF NOT coalesce((OLD.product_id IS DISTINCT FROM NEW.product_id OR CAST(OLD.rating_avg_centi / 100 AS bigint) IS DISTINCT FROM CAST(NEW.rating_avg_centi / 100 AS bigint)), false) THEN
    RETURN NEW;
  END IF;
  INSERT INTO product_facet_scope_counts (scope_kind, scope_id, facet_kind, facet_key, value_key, product_count, sample_product_id)
    SELECT d.scope_kind, d.scope_id, d.facet_kind, d.facet_key, d.value_key,
      coalesce((SELECT c.product_count FROM product_facet_scope_counts c WHERE c.scope_kind = d.scope_kind AND c.scope_id = d.scope_id AND c.facet_kind = d.facet_kind AND c.facet_key = d.facet_key AND c.value_key = d.value_key), 0) + sum(d.delta),
      (SELECT c.sample_product_id FROM product_facet_scope_counts c WHERE c.scope_kind = d.scope_kind AND c.scope_id = d.scope_id AND c.facet_kind = d.facet_kind AND c.facet_key = d.facet_key AND c.value_key = d.value_key)
    FROM (SELECT scope.scope_kind, scope.scope_id, 'rating' AS facet_kind, 'rating' AS facet_key,
      CAST(CAST(OLD.rating_avg_centi / 100 AS bigint) AS TEXT) AS value_key, -1 AS delta
    FROM (SELECT 'category' AS scope_kind, scope_buyer.category_id AS scope_id FROM product_buyer_state scope_buyer
      WHERE scope_buyer.product_id = OLD.product_id AND scope_buyer.is_public = 1 AND scope_buyer.category_id IS NOT NULL
      UNION ALL SELECT 'brand', scope_buyer.brand_id FROM product_buyer_state scope_buyer
      WHERE scope_buyer.product_id = OLD.product_id AND scope_buyer.is_public = 1 AND scope_buyer.brand_id IS NOT NULL) scope
    WHERE OLD.rating_avg_centi IS NOT NULL UNION ALL SELECT scope.scope_kind, scope.scope_id, 'rating' AS facet_kind, 'rating' AS facet_key,
      CAST(CAST(NEW.rating_avg_centi / 100 AS bigint) AS TEXT) AS value_key, 1 AS delta
    FROM (SELECT 'category' AS scope_kind, scope_buyer.category_id AS scope_id FROM product_buyer_state scope_buyer
      WHERE scope_buyer.product_id = NEW.product_id AND scope_buyer.is_public = 1 AND scope_buyer.category_id IS NOT NULL
      UNION ALL SELECT 'brand', scope_buyer.brand_id FROM product_buyer_state scope_buyer
      WHERE scope_buyer.product_id = NEW.product_id AND scope_buyer.is_public = 1 AND scope_buyer.brand_id IS NOT NULL) scope
    WHERE NEW.rating_avg_centi IS NOT NULL) d GROUP BY d.scope_kind, d.scope_id, d.facet_kind, d.facet_key, d.value_key HAVING sum(d.delta) != 0
    ON CONFLICT (scope_kind, scope_id, facet_kind, facet_key, value_key) DO UPDATE SET product_count = excluded.product_count, sample_product_id = excluded.sample_product_id;
  RETURN NEW;
END
$trigger_function$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION scalius_compat."inventory_locations_archive_keeps_channels_fn"()
RETURNS trigger
LANGUAGE plpgsql
AS $trigger_function$
BEGIN
  IF coalesce((OLD.status = 'active' AND NEW.status <> 'active'), false) THEN
    UPDATE sales_channels SET updated_at = updated_at WHERE id IN (SELECT channel_id FROM sales_channel_locations WHERE location_id = NEW.id);
  END IF;
  IF NOT coalesce((OLD."status" = 'active' AND NEW."status" <> 'active' AND EXISTS (
  SELECT 1 FROM "sales_channel_locations" AS only_link
  WHERE only_link."location_id" = NEW."id"
    AND NOT EXISTS (
      SELECT 1 FROM "sales_channel_locations" AS other_link
      INNER JOIN "inventory_locations" AS other_location ON other_location."id" = other_link."location_id"
      WHERE other_link."channel_id" = only_link."channel_id"
        AND other_link."location_id" <> NEW."id"
        AND other_location."status" = 'active'
    )
)), false) THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'SALES_CHANNEL_LOCATION_REQUIRED';
  RETURN NEW;
END
$trigger_function$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION scalius_compat."inventory_locations_link_channels_fn"()
RETURNS trigger
LANGUAGE plpgsql
AS $trigger_function$
BEGIN
  INSERT INTO checkout_fences (scope, revision) VALUES ('hold:channels', 1) ON CONFLICT (scope) DO UPDATE SET revision = checkout_fences.revision;
  INSERT INTO "sales_channel_locations" ("channel_id", "location_id") SELECT "sales_channels"."id", NEW."id" FROM "sales_channels" WHERE "sales_channels"."id" IS NOT NULL ON CONFLICT DO NOTHING;
  RETURN NEW;
END
$trigger_function$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION scalius_compat."inventory_movements_location_required_fn"()
RETURNS trigger
LANGUAGE plpgsql
AS $trigger_function$
BEGIN
  IF coalesce((NEW.stock_delta > 0 AND NEW.location_id IS NOT NULL), false) THEN
    PERFORM 1 FROM inventory_locations WHERE id = NEW.location_id FOR SHARE;
  END IF;
  IF NOT coalesce((NEW."ledger_version" = 2 AND NEW."stock_delta" <> 0 AND (
  NEW."location_id" IS NULL
  OR NOT EXISTS (
    SELECT 1 FROM "inventory_locations" AS l
    WHERE l."id" = NEW."location_id" AND l."status" = 'active'
  )
)), false) THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'INVENTORY_LOCATION_REQUIRED';
  RETURN NEW;
END
$trigger_function$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION scalius_compat."inventory_transfer_lines_insert_draft_only_fn"()
RETURNS trigger
LANGUAGE plpgsql
AS $trigger_function$
BEGIN
  UPDATE inventory_transfers SET updated_at = updated_at WHERE id = NEW.transfer_id;
  IF NOT coalesce((EXISTS (SELECT 1 FROM "inventory_transfers" AS t WHERE t."id" = NEW."transfer_id" AND t."status" <> 'draft')), false) THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'INVENTORY_TRANSFER_LINES_LOCKED';
  RETURN NEW;
END
$trigger_function$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION scalius_compat."localized_slugs_source_taken_insert_fn"()
RETURNS trigger
LANGUAGE plpgsql
AS $trigger_function$
BEGIN
  INSERT INTO checkout_fences (scope, revision) VALUES ('hold:address:' || substr(md5(NEW.slug), 1, 2), 1) ON CONFLICT (scope) DO UPDATE SET revision = checkout_fences.revision;
  IF NOT coalesce(((NEW."resource_type" = 'product' AND EXISTS (SELECT 1 FROM "products" WHERE "products"."slug" = NEW."slug" AND "products"."id" <> NEW."resource_id")) OR (NEW."resource_type" = 'category' AND EXISTS (SELECT 1 FROM "categories" WHERE "categories"."slug" = NEW."slug" AND "categories"."id" <> NEW."resource_id")) OR (NEW."resource_type" = 'brand' AND EXISTS (SELECT 1 FROM "brands" WHERE "brands"."slug" = NEW."slug" AND "brands"."id" <> NEW."resource_id")) OR (NEW."resource_type" = 'page' AND EXISTS (SELECT 1 FROM "pages" WHERE "pages"."content_type" = (SELECT "handle_page"."content_type" FROM "pages" AS "handle_page" WHERE "handle_page"."id" = NEW."resource_id") AND "pages"."slug" = NEW."slug" AND "pages"."id" <> NEW."resource_id"))), false) THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'LOCALIZED_SLUG_TAKEN';
  RETURN NEW;
END
$trigger_function$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION scalius_compat."localized_slugs_source_taken_update_fn"()
RETURNS trigger
LANGUAGE plpgsql
AS $trigger_function$
BEGIN
  IF coalesce((NEW.slug IS DISTINCT FROM OLD.slug OR NEW.resource_id IS DISTINCT FROM OLD.resource_id OR NEW.resource_type IS DISTINCT FROM OLD.resource_type), false) THEN
    INSERT INTO checkout_fences (scope, revision) VALUES ('hold:address:' || substr(md5(NEW.slug), 1, 2), 1) ON CONFLICT (scope) DO UPDATE SET revision = checkout_fences.revision;
  END IF;
  IF NOT coalesce(((NEW."resource_type" = 'product' AND EXISTS (SELECT 1 FROM "products" WHERE "products"."slug" = NEW."slug" AND "products"."id" <> NEW."resource_id")) OR (NEW."resource_type" = 'category' AND EXISTS (SELECT 1 FROM "categories" WHERE "categories"."slug" = NEW."slug" AND "categories"."id" <> NEW."resource_id")) OR (NEW."resource_type" = 'brand' AND EXISTS (SELECT 1 FROM "brands" WHERE "brands"."slug" = NEW."slug" AND "brands"."id" <> NEW."resource_id")) OR (NEW."resource_type" = 'page' AND EXISTS (SELECT 1 FROM "pages" WHERE "pages"."content_type" = (SELECT "handle_page"."content_type" FROM "pages" AS "handle_page" WHERE "handle_page"."id" = NEW."resource_id") AND "pages"."slug" = NEW."slug" AND "pages"."id" <> NEW."resource_id"))), false) THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'LOCALIZED_SLUG_TAKEN';
  RETURN NEW;
END
$trigger_function$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION scalius_compat."market_presences_store_language_insert_fn"()
RETURNS trigger
LANGUAGE plpgsql
AS $trigger_function$
BEGIN
  UPDATE store_languages SET updated_at = updated_at WHERE locale = NEW.locale;
  IF NOT coalesce((NOT EXISTS (SELECT 1 FROM "store_languages" WHERE "store_languages"."locale" = NEW."locale" AND ("store_languages"."published" = 1 OR NEW."value" <> '' OR NEW."kind" <> 'subfolder'))), false) THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'STORE_LANGUAGE_REQUIRED';
  RETURN NEW;
END
$trigger_function$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION scalius_compat."market_presences_store_language_update_fn"()
RETURNS trigger
LANGUAGE plpgsql
AS $trigger_function$
BEGIN
  UPDATE store_languages SET updated_at = updated_at WHERE locale = NEW.locale;
  IF NOT coalesce((NOT EXISTS (SELECT 1 FROM "store_languages" WHERE "store_languages"."locale" = NEW."locale" AND ("store_languages"."published" = 1 OR NEW."value" <> '' OR NEW."kind" <> 'subfolder'))), false) THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'STORE_LANGUAGE_REQUIRED';
  RETURN NEW;
END
$trigger_function$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION scalius_compat."pages_localized_slug_taken_insert_fn"()
RETURNS trigger
LANGUAGE plpgsql
AS $trigger_function$
BEGIN
  INSERT INTO checkout_fences (scope, revision) VALUES ('hold:address:' || substr(md5(NEW.slug), 1, 2), 1) ON CONFLICT (scope) DO UPDATE SET revision = checkout_fences.revision;
  IF NOT coalesce((EXISTS (SELECT 1 FROM "localized_slugs" JOIN "pages" AS "handle_page" ON "handle_page"."id" = "localized_slugs"."resource_id" WHERE "localized_slugs"."resource_type" = 'page' AND "localized_slugs"."slug" = NEW."slug" AND "localized_slugs"."resource_id" <> NEW."id" AND "handle_page"."content_type" = NEW."content_type")), false) THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'LOCALIZED_SLUG_TAKEN';
  RETURN NEW;
END
$trigger_function$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION scalius_compat."pages_localized_slug_taken_update_fn"()
RETURNS trigger
LANGUAGE plpgsql
AS $trigger_function$
BEGIN
  IF coalesce((NEW.slug IS DISTINCT FROM OLD.slug OR NEW.content_type IS DISTINCT FROM OLD.content_type), false) THEN
    INSERT INTO checkout_fences (scope, revision) VALUES ('hold:address:' || substr(md5(NEW.slug), 1, 2), 1) ON CONFLICT (scope) DO UPDATE SET revision = checkout_fences.revision;
  END IF;
  IF NOT coalesce((EXISTS (SELECT 1 FROM "localized_slugs" JOIN "pages" AS "handle_page" ON "handle_page"."id" = "localized_slugs"."resource_id" WHERE "localized_slugs"."resource_type" = 'page' AND "localized_slugs"."slug" = NEW."slug" AND "localized_slugs"."resource_id" <> NEW."id" AND "handle_page"."content_type" = NEW."content_type")), false) THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'LOCALIZED_SLUG_TAKEN';
  RETURN NEW;
END
$trigger_function$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION scalius_compat."payout_reversals_payout_paid_fn"()
RETURNS trigger
LANGUAGE plpgsql
AS $trigger_function$
BEGIN
  UPDATE payouts SET updated_at = updated_at WHERE id = NEW.payout_id;
  IF NOT coalesce((NOT EXISTS (
  SELECT 1 FROM "payouts"
  WHERE "id" = NEW."payout_id" AND "app_id" = NEW."app_id" AND "provider_id" = NEW."provider_id"
    AND "currency" = NEW."currency" AND "status" = 'paid'
)), false) THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'PAYOUT_REVERSAL_NOT_PAID';
  RETURN NEW;
END
$trigger_function$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION scalius_compat."places_parent_guard_insert_fn"()
RETURNS trigger
LANGUAGE plpgsql
AS $trigger_function$
BEGIN
  IF coalesce((NEW.parent_id IS NOT NULL), false) THEN
    UPDATE places SET updated_at = updated_at WHERE id = NEW.parent_id;
  END IF;
  IF NOT coalesce(((NEW."level" = 1 AND NEW."parent_id" IS NOT NULL) OR (NEW."level" > 1 AND NOT EXISTS (SELECT 1 FROM "places" AS "parent_place" WHERE "parent_place"."id" = NEW."parent_id" AND "parent_place"."country_code" = NEW."country_code" AND "parent_place"."level" = NEW."level" - 1))), false) THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'PLACE_PARENT_INVALID';
  RETURN NEW;
END
$trigger_function$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION scalius_compat."places_parent_guard_update_fn"()
RETURNS trigger
LANGUAGE plpgsql
AS $trigger_function$
BEGIN
  IF coalesce((NEW.parent_id IS NOT NULL), false) THEN
    UPDATE places SET updated_at = updated_at WHERE id = NEW.parent_id;
  END IF;
  IF NOT coalesce((NEW."parent_id" IS NOT NULL AND (NEW."parent_id" IS DISTINCT FROM OLD."parent_id" OR NEW."level" IS DISTINCT FROM OLD."level" OR NEW."country_code" IS DISTINCT FROM OLD."country_code") AND ((NEW."level" = 1 AND NEW."parent_id" IS NOT NULL) OR (NEW."level" > 1 AND NOT EXISTS (SELECT 1 FROM "places" AS "parent_place" WHERE "parent_place"."id" = NEW."parent_id" AND "parent_place"."country_code" = NEW."country_code" AND "parent_place"."level" = NEW."level" - 1)))), false) THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'PLACE_PARENT_INVALID';
  RETURN NEW;
END
$trigger_function$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION scalius_compat."product_attribute_values_type_insert_guard_fn"()
RETURNS trigger
LANGUAGE plpgsql
AS $trigger_function$
BEGIN
  UPDATE product_attributes SET updated_at = updated_at WHERE id = NEW.attribute_id;
  IF NOT coalesce(((NEW."value_id" IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM "attribute_values" AS v
    WHERE v."id" = NEW."value_id" AND v."attribute_id" = NEW."attribute_id"
  ))
  OR EXISTS (
    SELECT 1 FROM "product_attributes" AS a
    WHERE a."id" = NEW."attribute_id"
      AND (
        (a."value_type" = 'enum' AND NEW."value_id" IS NULL)
        OR (a."value_type" <> 'enum' AND NEW."value_id" IS NOT NULL)
        OR (a."value_type" = 'number' AND NEW."value_number" IS NULL)
        OR (a."value_type" = 'boolean' AND (NEW."value_number" IS NULL OR NEW."value_number" NOT IN (0, 1)))
        OR (a."value_type" IN ('text', 'enum') AND NEW."value_number" IS NOT NULL)
      )
  )), false) THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'attribute value does not match the attribute type';
  RETURN NEW;
END
$trigger_function$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION scalius_compat."product_attribute_values_type_update_guard_fn"()
RETURNS trigger
LANGUAGE plpgsql
AS $trigger_function$
BEGIN
  IF coalesce((NEW.attribute_id IS DISTINCT FROM OLD.attribute_id OR NEW.value_id IS DISTINCT FROM OLD.value_id), false) THEN
    UPDATE product_attributes SET updated_at = updated_at WHERE id = NEW.attribute_id;
  END IF;
  IF NOT coalesce(((NEW."value_id" IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM "attribute_values" AS v
    WHERE v."id" = NEW."value_id" AND v."attribute_id" = NEW."attribute_id"
  ))
  OR EXISTS (
    SELECT 1 FROM "product_attributes" AS a
    WHERE a."id" = NEW."attribute_id"
      AND (
        (a."value_type" = 'enum' AND NEW."value_id" IS NULL)
        OR (a."value_type" <> 'enum' AND NEW."value_id" IS NOT NULL)
        OR (a."value_type" = 'number' AND NEW."value_number" IS NULL)
        OR (a."value_type" = 'boolean' AND (NEW."value_number" IS NULL OR NEW."value_number" NOT IN (0, 1)))
        OR (a."value_type" IN ('text', 'enum') AND NEW."value_number" IS NOT NULL)
      )
  )), false) THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'attribute value does not match the attribute type';
  RETURN NEW;
END
$trigger_function$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION scalius_compat."product_media_insert_ready_guard_fn"()
RETURNS trigger
LANGUAGE plpgsql
AS $trigger_function$
BEGIN
  UPDATE media SET updated_at = updated_at WHERE id = NEW.media_id;
  IF NOT coalesce((NOT EXISTS (
	SELECT 1 FROM "media"
	WHERE "id" = NEW."media_id" AND "status" = 'ready'
)), false) THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'INVALID_PRODUCT_MEDIA_ASSET';
  RETURN NEW;
END
$trigger_function$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION scalius_compat."product_variants_level_seed_fn"()
RETURNS trigger
LANGUAGE plpgsql
AS $trigger_function$
BEGIN
  IF coalesce((NEW.stock > 0), false) THEN
    PERFORM 1 FROM inventory_locations WHERE is_default = 1 FOR SHARE;
  END IF;
  IF NOT coalesce((NEW."stock" > 0), false) THEN
    RETURN NEW;
  END IF;
  INSERT INTO "inventory_levels" ("variant_id", "location_id", "on_hand", "updated_at")
  SELECT NEW."id", l."id", NEW."stock", unixepoch()
  FROM "inventory_locations" AS l
  WHERE l."is_default" = 1 AND l."status" = 'active';
  RETURN NEW;
END
$trigger_function$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION scalius_compat."products_localized_slug_taken_insert_fn"()
RETURNS trigger
LANGUAGE plpgsql
AS $trigger_function$
BEGIN
  INSERT INTO checkout_fences (scope, revision) VALUES ('hold:address:' || substr(md5(NEW.slug), 1, 2), 1) ON CONFLICT (scope) DO UPDATE SET revision = checkout_fences.revision;
  IF NOT coalesce((EXISTS (SELECT 1 FROM "localized_slugs" WHERE "localized_slugs"."resource_type" = 'product' AND "localized_slugs"."slug" = NEW."slug" AND "localized_slugs"."resource_id" <> NEW."id")), false) THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'LOCALIZED_SLUG_TAKEN';
  RETURN NEW;
END
$trigger_function$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION scalius_compat."products_localized_slug_taken_update_fn"()
RETURNS trigger
LANGUAGE plpgsql
AS $trigger_function$
BEGIN
  IF coalesce((NEW.slug IS DISTINCT FROM OLD.slug), false) THEN
    INSERT INTO checkout_fences (scope, revision) VALUES ('hold:address:' || substr(md5(NEW.slug), 1, 2), 1) ON CONFLICT (scope) DO UPDATE SET revision = checkout_fences.revision;
  END IF;
  IF NOT coalesce((EXISTS (SELECT 1 FROM "localized_slugs" WHERE "localized_slugs"."resource_type" = 'product' AND "localized_slugs"."slug" = NEW."slug" AND "localized_slugs"."resource_id" <> NEW."id")), false) THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'LOCALIZED_SLUG_TAKEN';
  RETURN NEW;
END
$trigger_function$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION scalius_compat."promotion_codes_method_insert_guard_fn"()
RETURNS trigger
LANGUAGE plpgsql
AS $trigger_function$
BEGIN
  UPDATE promotions SET updated_at = updated_at WHERE id = NEW.promotion_id;
  IF NOT coalesce((NOT EXISTS (
	SELECT 1 FROM promotions
	WHERE id = NEW.promotion_id AND method = 'code'
)), false) THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'PROMOTION_CODE_METHOD_MISMATCH';
  RETURN NEW;
END
$trigger_function$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION scalius_compat."promotion_codes_method_update_guard_fn"()
RETURNS trigger
LANGUAGE plpgsql
AS $trigger_function$
BEGIN
  UPDATE promotions SET updated_at = updated_at WHERE id = NEW.promotion_id;
  IF NOT coalesce((NOT EXISTS (
	SELECT 1 FROM promotions
	WHERE id = NEW.promotion_id AND method = 'code'
)), false) THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'PROMOTION_CODE_METHOD_MISMATCH';
  RETURN NEW;
END
$trigger_function$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION scalius_compat."promotion_redemptions_allocation_guard_fn"()
RETURNS trigger
LANGUAGE plpgsql
AS $trigger_function$
BEGIN
  INSERT INTO promotion_usage (promotion_id, currency_code, uses, discount_minor) VALUES (NEW.promotion_id, '*', 0, 0)
    ON CONFLICT (promotion_id, currency_code) DO UPDATE SET uses = promotion_usage.uses;
  IF NOT coalesce((NOT EXISTS (
	SELECT 1 FROM order_discount_allocations
	WHERE order_id = NEW.order_id AND promotion_id = NEW.promotion_id
)
OR EXISTS (
	SELECT 1 FROM order_discount_allocations
	WHERE order_id = NEW.order_id
		AND promotion_id = NEW.promotion_id
		AND (
			promotion_revision <> NEW.promotion_revision
			OR method <> 'code'
			OR promotion_code <> NEW.promotion_code
			OR currency_code <> NEW.currency_code
		)
)
OR (
	SELECT coalesce(sum(discount_amount_minor), 0)
	FROM order_discount_allocations
	WHERE order_id = NEW.order_id AND promotion_id = NEW.promotion_id
) <> NEW.discount_amount_minor), false) THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'PROMOTION_REDEMPTION_ALLOCATION_MISMATCH';
  RETURN NEW;
END
$trigger_function$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION scalius_compat."purchase_order_lines_insert_draft_only_fn"()
RETURNS trigger
LANGUAGE plpgsql
AS $trigger_function$
BEGIN
  UPDATE purchase_orders SET updated_at = updated_at WHERE id = NEW.purchase_order_id;
  IF NOT coalesce((EXISTS (SELECT 1 FROM "purchase_orders" AS po WHERE po."id" = NEW."purchase_order_id" AND po."status" <> 'draft')), false) THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'PURCHASE_ORDER_LINES_LOCKED';
  RETURN NEW;
END
$trigger_function$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION scalius_compat."sales_channel_locations_active_required_fn"()
RETURNS trigger
LANGUAGE plpgsql
AS $trigger_function$
BEGIN
  UPDATE sales_channels SET updated_at = updated_at WHERE id = OLD.channel_id;
  IF NOT coalesce((EXISTS (SELECT 1 FROM "sales_channels" AS kept_channel WHERE kept_channel."id" = OLD."channel_id")
  AND EXISTS (SELECT 1 FROM "inventory_locations" AS unlinked WHERE unlinked."id" = OLD."location_id" AND unlinked."status" = 'active')
  AND NOT EXISTS (
    SELECT 1 FROM "sales_channel_locations" AS kept
    INNER JOIN "inventory_locations" AS kept_location ON kept_location."id" = kept."location_id"
    WHERE kept."channel_id" = OLD."channel_id" AND kept_location."status" = 'active'
  )), false) THEN
    RETURN OLD;
  END IF;
  RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'SALES_CHANNEL_LOCATION_REQUIRED';
  RETURN OLD;
END
$trigger_function$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION scalius_compat."sales_channels_link_locations_fn"()
RETURNS trigger
LANGUAGE plpgsql
AS $trigger_function$
BEGIN
  INSERT INTO checkout_fences (scope, revision) VALUES ('hold:channels', 1) ON CONFLICT (scope) DO UPDATE SET revision = checkout_fences.revision;
  INSERT INTO "sales_channel_locations" ("channel_id", "location_id") SELECT NEW."id", "inventory_locations"."id" FROM "inventory_locations" WHERE "inventory_locations"."id" IS NOT NULL ON CONFLICT DO NOTHING;
  RETURN NEW;
END
$trigger_function$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION scalius_compat."tax_regions_country_required_fn"()
RETURNS trigger
LANGUAGE plpgsql
AS $trigger_function$
BEGIN
  IF coalesce((NEW.admin_area <> '' OR NEW.postal_prefix <> '' OR NEW.place_id IS NOT NULL), false) THEN
    UPDATE tax_regions SET updated_at = updated_at WHERE country_code = NEW.country_code AND admin_area = '' AND postal_prefix = '' AND place_id IS NULL;
  END IF;
  IF NOT coalesce(((NEW."admin_area" <> '' OR NEW."postal_prefix" <> '' OR NEW."place_id" IS NOT NULL) AND NOT EXISTS (SELECT 1 FROM "tax_regions" AS "country_region" WHERE "country_region"."country_code" = NEW."country_code" AND "country_region"."admin_area" = '' AND "country_region"."postal_prefix" = '' AND "country_region"."place_id" IS NULL)), false) THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'TAX_REGION_COUNTRY_REQUIRED';
  RETURN NEW;
END
$trigger_function$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION scalius_compat."demand_installation_grant_0_fn"()
RETURNS trigger
LANGUAGE plpgsql
AS $trigger_function$
BEGIN
  INSERT INTO checkout_fences (scope, revision) VALUES ('hold:events', 1) ON CONFLICT (scope) DO UPDATE SET revision = checkout_fences.revision;
  INSERT INTO event_demand (filter) SELECT filter FROM (SELECT CAST(topic.value AS TEXT) AS filter
  FROM webhook_subscriptions AS subscription, json_each(subscription.topics) AS topic
  WHERE subscription.status = 'active'
  UNION SELECT registration.name AS filter FROM plugin_registrations AS registration
  JOIN plugin_installations AS installation ON installation.plugin_id = registration.plugin_id
  WHERE registration.kind = 'event' AND installation.grant_json IS NOT NULL) AS active_filters WHERE 1 = 1 ON CONFLICT (filter) DO NOTHING;
  RETURN NULL;
END
$trigger_function$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION scalius_compat."demand_installation_grant_1_fn"()
RETURNS trigger
LANGUAGE plpgsql
AS $trigger_function$
BEGIN
  INSERT INTO checkout_fences (scope, revision) VALUES ('hold:events', 1) ON CONFLICT (scope) DO UPDATE SET revision = checkout_fences.revision;
  DELETE FROM event_demand WHERE filter NOT IN (SELECT CAST(topic.value AS TEXT) AS filter
  FROM webhook_subscriptions AS subscription, json_each(subscription.topics) AS topic
  WHERE subscription.status = 'active'
  UNION SELECT registration.name AS filter FROM plugin_registrations AS registration
  JOIN plugin_installations AS installation ON installation.plugin_id = registration.plugin_id
  WHERE registration.kind = 'event' AND installation.grant_json IS NOT NULL);
  RETURN NULL;
END
$trigger_function$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION scalius_compat."demand_plugin_delete_0_fn"()
RETURNS trigger
LANGUAGE plpgsql
AS $trigger_function$
BEGIN
  INSERT INTO checkout_fences (scope, revision) VALUES ('hold:events', 1) ON CONFLICT (scope) DO UPDATE SET revision = checkout_fences.revision;
  INSERT INTO event_demand (filter) SELECT filter FROM (SELECT CAST(topic.value AS TEXT) AS filter
  FROM webhook_subscriptions AS subscription, json_each(subscription.topics) AS topic
  WHERE subscription.status = 'active'
  UNION SELECT registration.name AS filter FROM plugin_registrations AS registration
  JOIN plugin_installations AS installation ON installation.plugin_id = registration.plugin_id
  WHERE registration.kind = 'event' AND installation.grant_json IS NOT NULL) AS active_filters WHERE 1 = 1 ON CONFLICT (filter) DO NOTHING;
  RETURN NULL;
END
$trigger_function$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION scalius_compat."demand_plugin_delete_1_fn"()
RETURNS trigger
LANGUAGE plpgsql
AS $trigger_function$
BEGIN
  INSERT INTO checkout_fences (scope, revision) VALUES ('hold:events', 1) ON CONFLICT (scope) DO UPDATE SET revision = checkout_fences.revision;
  DELETE FROM event_demand WHERE filter NOT IN (SELECT CAST(topic.value AS TEXT) AS filter
  FROM webhook_subscriptions AS subscription, json_each(subscription.topics) AS topic
  WHERE subscription.status = 'active'
  UNION SELECT registration.name AS filter FROM plugin_registrations AS registration
  JOIN plugin_installations AS installation ON installation.plugin_id = registration.plugin_id
  WHERE registration.kind = 'event' AND installation.grant_json IS NOT NULL);
  RETURN NULL;
END
$trigger_function$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION scalius_compat."demand_plugin_insert_0_fn"()
RETURNS trigger
LANGUAGE plpgsql
AS $trigger_function$
BEGIN
  INSERT INTO checkout_fences (scope, revision) VALUES ('hold:events', 1) ON CONFLICT (scope) DO UPDATE SET revision = checkout_fences.revision;
  INSERT INTO event_demand (filter) SELECT filter FROM (SELECT CAST(topic.value AS TEXT) AS filter
  FROM webhook_subscriptions AS subscription, json_each(subscription.topics) AS topic
  WHERE subscription.status = 'active'
  UNION SELECT registration.name AS filter FROM plugin_registrations AS registration
  JOIN plugin_installations AS installation ON installation.plugin_id = registration.plugin_id
  WHERE registration.kind = 'event' AND installation.grant_json IS NOT NULL) AS active_filters WHERE 1 = 1 ON CONFLICT (filter) DO NOTHING;
  RETURN NULL;
END
$trigger_function$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION scalius_compat."demand_plugin_insert_1_fn"()
RETURNS trigger
LANGUAGE plpgsql
AS $trigger_function$
BEGIN
  INSERT INTO checkout_fences (scope, revision) VALUES ('hold:events', 1) ON CONFLICT (scope) DO UPDATE SET revision = checkout_fences.revision;
  DELETE FROM event_demand WHERE filter NOT IN (SELECT CAST(topic.value AS TEXT) AS filter
  FROM webhook_subscriptions AS subscription, json_each(subscription.topics) AS topic
  WHERE subscription.status = 'active'
  UNION SELECT registration.name AS filter FROM plugin_registrations AS registration
  JOIN plugin_installations AS installation ON installation.plugin_id = registration.plugin_id
  WHERE registration.kind = 'event' AND installation.grant_json IS NOT NULL);
  RETURN NULL;
END
$trigger_function$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION scalius_compat."demand_plugin_update_0_fn"()
RETURNS trigger
LANGUAGE plpgsql
AS $trigger_function$
BEGIN
  INSERT INTO checkout_fences (scope, revision) VALUES ('hold:events', 1) ON CONFLICT (scope) DO UPDATE SET revision = checkout_fences.revision;
  INSERT INTO event_demand (filter) SELECT filter FROM (SELECT CAST(topic.value AS TEXT) AS filter
  FROM webhook_subscriptions AS subscription, json_each(subscription.topics) AS topic
  WHERE subscription.status = 'active'
  UNION SELECT registration.name AS filter FROM plugin_registrations AS registration
  JOIN plugin_installations AS installation ON installation.plugin_id = registration.plugin_id
  WHERE registration.kind = 'event' AND installation.grant_json IS NOT NULL) AS active_filters WHERE 1 = 1 ON CONFLICT (filter) DO NOTHING;
  RETURN NULL;
END
$trigger_function$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION scalius_compat."demand_plugin_update_1_fn"()
RETURNS trigger
LANGUAGE plpgsql
AS $trigger_function$
BEGIN
  INSERT INTO checkout_fences (scope, revision) VALUES ('hold:events', 1) ON CONFLICT (scope) DO UPDATE SET revision = checkout_fences.revision;
  DELETE FROM event_demand WHERE filter NOT IN (SELECT CAST(topic.value AS TEXT) AS filter
  FROM webhook_subscriptions AS subscription, json_each(subscription.topics) AS topic
  WHERE subscription.status = 'active'
  UNION SELECT registration.name AS filter FROM plugin_registrations AS registration
  JOIN plugin_installations AS installation ON installation.plugin_id = registration.plugin_id
  WHERE registration.kind = 'event' AND installation.grant_json IS NOT NULL);
  RETURN NULL;
END
$trigger_function$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION scalius_compat."demand_webhook_delete_0_fn"()
RETURNS trigger
LANGUAGE plpgsql
AS $trigger_function$
BEGIN
  INSERT INTO checkout_fences (scope, revision) VALUES ('hold:events', 1) ON CONFLICT (scope) DO UPDATE SET revision = checkout_fences.revision;
  INSERT INTO event_demand (filter) SELECT filter FROM (SELECT CAST(topic.value AS TEXT) AS filter
  FROM webhook_subscriptions AS subscription, json_each(subscription.topics) AS topic
  WHERE subscription.status = 'active'
  UNION SELECT registration.name AS filter FROM plugin_registrations AS registration
  JOIN plugin_installations AS installation ON installation.plugin_id = registration.plugin_id
  WHERE registration.kind = 'event' AND installation.grant_json IS NOT NULL) AS active_filters WHERE 1 = 1 ON CONFLICT (filter) DO NOTHING;
  RETURN NULL;
END
$trigger_function$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION scalius_compat."demand_webhook_delete_1_fn"()
RETURNS trigger
LANGUAGE plpgsql
AS $trigger_function$
BEGIN
  INSERT INTO checkout_fences (scope, revision) VALUES ('hold:events', 1) ON CONFLICT (scope) DO UPDATE SET revision = checkout_fences.revision;
  DELETE FROM event_demand WHERE filter NOT IN (SELECT CAST(topic.value AS TEXT) AS filter
  FROM webhook_subscriptions AS subscription, json_each(subscription.topics) AS topic
  WHERE subscription.status = 'active'
  UNION SELECT registration.name AS filter FROM plugin_registrations AS registration
  JOIN plugin_installations AS installation ON installation.plugin_id = registration.plugin_id
  WHERE registration.kind = 'event' AND installation.grant_json IS NOT NULL);
  RETURN NULL;
END
$trigger_function$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION scalius_compat."demand_webhook_insert_0_fn"()
RETURNS trigger
LANGUAGE plpgsql
AS $trigger_function$
BEGIN
  INSERT INTO checkout_fences (scope, revision) VALUES ('hold:events', 1) ON CONFLICT (scope) DO UPDATE SET revision = checkout_fences.revision;
  INSERT INTO event_demand (filter) SELECT filter FROM (SELECT CAST(topic.value AS TEXT) AS filter
  FROM webhook_subscriptions AS subscription, json_each(subscription.topics) AS topic
  WHERE subscription.status = 'active'
  UNION SELECT registration.name AS filter FROM plugin_registrations AS registration
  JOIN plugin_installations AS installation ON installation.plugin_id = registration.plugin_id
  WHERE registration.kind = 'event' AND installation.grant_json IS NOT NULL) AS active_filters WHERE 1 = 1 ON CONFLICT (filter) DO NOTHING;
  RETURN NULL;
END
$trigger_function$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION scalius_compat."demand_webhook_insert_1_fn"()
RETURNS trigger
LANGUAGE plpgsql
AS $trigger_function$
BEGIN
  INSERT INTO checkout_fences (scope, revision) VALUES ('hold:events', 1) ON CONFLICT (scope) DO UPDATE SET revision = checkout_fences.revision;
  DELETE FROM event_demand WHERE filter NOT IN (SELECT CAST(topic.value AS TEXT) AS filter
  FROM webhook_subscriptions AS subscription, json_each(subscription.topics) AS topic
  WHERE subscription.status = 'active'
  UNION SELECT registration.name AS filter FROM plugin_registrations AS registration
  JOIN plugin_installations AS installation ON installation.plugin_id = registration.plugin_id
  WHERE registration.kind = 'event' AND installation.grant_json IS NOT NULL);
  RETURN NULL;
END
$trigger_function$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION scalius_compat."demand_webhook_update_0_fn"()
RETURNS trigger
LANGUAGE plpgsql
AS $trigger_function$
BEGIN
  INSERT INTO checkout_fences (scope, revision) VALUES ('hold:events', 1) ON CONFLICT (scope) DO UPDATE SET revision = checkout_fences.revision;
  INSERT INTO event_demand (filter) SELECT filter FROM (SELECT CAST(topic.value AS TEXT) AS filter
  FROM webhook_subscriptions AS subscription, json_each(subscription.topics) AS topic
  WHERE subscription.status = 'active'
  UNION SELECT registration.name AS filter FROM plugin_registrations AS registration
  JOIN plugin_installations AS installation ON installation.plugin_id = registration.plugin_id
  WHERE registration.kind = 'event' AND installation.grant_json IS NOT NULL) AS active_filters WHERE 1 = 1 ON CONFLICT (filter) DO NOTHING;
  RETURN NULL;
END
$trigger_function$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION scalius_compat."demand_webhook_update_1_fn"()
RETURNS trigger
LANGUAGE plpgsql
AS $trigger_function$
BEGIN
  INSERT INTO checkout_fences (scope, revision) VALUES ('hold:events', 1) ON CONFLICT (scope) DO UPDATE SET revision = checkout_fences.revision;
  DELETE FROM event_demand WHERE filter NOT IN (SELECT CAST(topic.value AS TEXT) AS filter
  FROM webhook_subscriptions AS subscription, json_each(subscription.topics) AS topic
  WHERE subscription.status = 'active'
  UNION SELECT registration.name AS filter FROM plugin_registrations AS registration
  JOIN plugin_installations AS installation ON installation.plugin_id = registration.plugin_id
  WHERE registration.kind = 'event' AND installation.grant_json IS NOT NULL);
  RETURN NULL;
END
$trigger_function$;
--> statement-breakpoint
INSERT INTO scalius_schema_migrations (version, name, source_sha256) VALUES (302, '0302_triggers_hold_first', 'a352445ce161d4188decfec68caa0fe7ca65336b7d73e08a62afe170a5a12fbc');
