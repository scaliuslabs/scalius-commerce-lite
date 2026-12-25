ALTER TABLE "analytics_order_facts" ADD "given_sum" bigint DEFAULT 0 NOT NULL;
--> statement-breakpoint
CREATE TABLE "migration_event_demand_hold" ("filter" text PRIMARY KEY NOT NULL);
--> statement-breakpoint
INSERT INTO "migration_event_demand_hold" ("filter") SELECT "filter" FROM "event_demand";
--> statement-breakpoint
DELETE FROM "event_demand";
--> statement-breakpoint
UPDATE orders SET paid_amount_minor = total_amount_minor, balance_due_minor = 0
WHERE payment_status = 'paid' AND status IN ('delivered', 'completed') AND paid_amount_minor < total_amount_minor AND NOT EXISTS (SELECT 1 FROM order_payments p WHERE p.order_id = orders.id AND p.payment_type = 'refund')
  AND NOT EXISTS (SELECT 1 FROM payment_disputes d WHERE d.order_id = orders.id);
--> statement-breakpoint
UPDATE orders SET balance_due_minor = total_amount_minor - paid_amount_minor
WHERE balance_due_minor = 0 AND paid_amount_minor < total_amount_minor
  AND payment_status NOT IN ('refunded', 'partially_refunded') AND status NOT IN ('returned', 'refunded') AND NOT EXISTS (SELECT 1 FROM order_payments p WHERE p.order_id = orders.id AND p.payment_type = 'refund')
  AND NOT EXISTS (SELECT 1 FROM payment_disputes d WHERE d.order_id = orders.id);
--> statement-breakpoint
INSERT INTO "event_demand" ("filter") SELECT "filter" FROM "migration_event_demand_hold";
--> statement-breakpoint
DROP TABLE "migration_event_demand_hold";
--> statement-breakpoint
DROP TRIGGER IF EXISTS analytics_orders_insert ON orders;
--> statement-breakpoint
DROP TRIGGER IF EXISTS analytics_orders_update ON orders;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION scalius_compat."analytics_orders_insert_fn"()
RETURNS trigger
LANGUAGE plpgsql
AS $trigger_function$
BEGIN
  insert into analytics_order_facts (order_id, created_at, shop_currency, identity, channel, channel_source, payment_method, city_name, shipping_method_id, shipping_method_kind, requires_shipping, fulfillment_location_id, order_count, placed, cancelled, reversed, delivered, incl, fx_rate, fx_shift, order_shipping, order_discount, order_tax, given_sum)
    select * from (select s.order_id, s.created_at, s.shop_currency, s.identity, s.channel, s.channel_source, s.payment_method, s.city_name, s.shipping_method_id, s.shipping_method_kind, s.requires_shipping, s.fulfillment_location_id, s.order_count, s.placed, s.cancelled, s.reversed, s.delivered, s.incl, s.fx_rate, s.fx_shift, (case when s.fx_shift is null then (s.order_shipping) else cast(round((s.order_shipping) * (cast(s.fx_rate as double precision) * (case s.fx_shift when 4 then 10000.0 when 3 then 1000.0 when 2 then 100.0 when 1 then 10.0 when 0 then 1.0 when -1 then 0.1 when -2 then 0.01 when -3 then 0.001 end)), 0) as bigint) end) as order_shipping, (case when s.fx_shift is null then (s.order_discount) else cast(round((s.order_discount) * (cast(s.fx_rate as double precision) * (case s.fx_shift when 4 then 10000.0 when 3 then 1000.0 when 2 then 100.0 when 1 then 10.0 when 0 then 1.0 when -1 then 0.1 when -2 then 0.01 when -3 then 0.001 end)), 0) as bigint) end) as order_discount, (case when s.fx_shift is null then (s.order_tax) else cast(round((s.order_tax) * (cast(s.fx_rate as double precision) * (case s.fx_shift when 4 then 10000.0 when 3 then 1000.0 when 2 then 100.0 when 1 then 10.0 when 0 then 1.0 when -1 then 0.1 when -2 then 0.01 when -3 then 0.001 end)), 0) as bigint) end) as order_tax, s.given_sum from (select NEW.id as order_id, NEW.created_at as created_at, NEW.shop_currency as shop_currency, (case when NEW.customer_id is not null then 'c:' || NEW.customer_id else 'o:' || NEW.id end) as identity, NEW.channel as channel, NEW.channel_source as channel_source, NEW.payment_method as payment_method, NEW.city_name as city_name, NEW.shipping_method_id as shipping_method_id, NEW.shipping_method_kind as shipping_method_kind, NEW.requires_shipping as requires_shipping, NEW.fulfillment_location_id as fulfillment_location_id, (case when NEW.deleted_at is null and NEW.status not in ('incomplete', 'cancelled') then 1 else 0 end) as order_count, (case when NEW.deleted_at is null and NEW.status <> 'incomplete' then 1 else 0 end) as placed, (case when NEW.deleted_at is null and NEW.status = 'cancelled' then 1 else 0 end) as cancelled, (case when NEW.status in ('returned', 'refunded') then 1 else 0 end) as reversed, (case when NEW.status in ('delivered', 'completed') then 1 else 0 end) as delivered, (case when NEW.prices_include_tax = 1 then 1 else 0 end) as incl, NEW.fx_rate as fx_rate, (case when NEW.currency_code = NEW.shop_currency then null
    when NEW.currency_decimal_places in (0, 1, 2, 3) then (case when upper(trim(NEW.shop_currency)) in ('JPY', 'VND', 'KRW', 'ISK', 'CLP', 'PYG', 'XOF', 'GNF', 'UGX', 'RWF', 'BIF', 'DJF', 'KMF', 'XAF', 'VUV', 'XPF') then 0 when upper(trim(NEW.shop_currency)) in ('KWD', 'BHD', 'OMR', 'JOD', 'IQD', 'TND', 'LYD') then 3 when upper(trim(NEW.shop_currency)) in ('CLF', 'UYW') then 4 else 2 end) - NEW.currency_decimal_places else 0 end) as fx_shift, NEW.shipping_amount_minor as order_shipping, NEW.discount_amount_minor as order_discount, NEW.tax_amount_minor as order_tax, (case when (NEW.total_amount_minor - NEW.balance_due_minor - NEW.paid_amount_minor + NEW.disputed_minor) > 0 then (NEW.total_amount_minor - NEW.balance_due_minor - NEW.paid_amount_minor + NEW.disputed_minor) else 0 end) as given_sum) as s) as o where 1 = 1
    on conflict (order_id) do update set created_at = excluded.created_at, shop_currency = excluded.shop_currency, identity = excluded.identity, channel = excluded.channel, channel_source = excluded.channel_source, payment_method = excluded.payment_method, city_name = excluded.city_name, shipping_method_id = excluded.shipping_method_id, shipping_method_kind = excluded.shipping_method_kind, requires_shipping = excluded.requires_shipping, fulfillment_location_id = excluded.fulfillment_location_id, order_count = excluded.order_count, placed = excluded.placed, cancelled = excluded.cancelled, reversed = excluded.reversed, delivered = excluded.delivered, incl = excluded.incl, fx_rate = excluded.fx_rate, fx_shift = excluded.fx_shift, order_shipping = excluded.order_shipping, order_discount = excluded.order_discount, order_tax = excluded.order_tax, given_sum = excluded.given_sum;
  RETURN NEW;
END
$trigger_function$;
CREATE TRIGGER "analytics_orders_insert"
AFTER INSERT ON "orders"
FOR EACH ROW EXECUTE FUNCTION scalius_compat."analytics_orders_insert_fn"();
--> statement-breakpoint
CREATE OR REPLACE FUNCTION scalius_compat."analytics_orders_update_fn"()
RETURNS trigger
LANGUAGE plpgsql
AS $trigger_function$
BEGIN
  IF NOT coalesce((OLD.created_at IS DISTINCT FROM NEW.created_at OR OLD.deleted_at IS DISTINCT FROM NEW.deleted_at OR OLD.status IS DISTINCT FROM NEW.status OR OLD.shop_currency IS DISTINCT FROM NEW.shop_currency OR OLD.currency_code IS DISTINCT FROM NEW.currency_code OR OLD.currency_decimal_places IS DISTINCT FROM NEW.currency_decimal_places OR OLD.fx_rate IS DISTINCT FROM NEW.fx_rate OR OLD.prices_include_tax IS DISTINCT FROM NEW.prices_include_tax OR OLD.shipping_amount_minor IS DISTINCT FROM NEW.shipping_amount_minor OR OLD.discount_amount_minor IS DISTINCT FROM NEW.discount_amount_minor OR OLD.tax_amount_minor IS DISTINCT FROM NEW.tax_amount_minor OR OLD.customer_id IS DISTINCT FROM NEW.customer_id OR OLD.channel IS DISTINCT FROM NEW.channel OR OLD.channel_source IS DISTINCT FROM NEW.channel_source OR OLD.payment_method IS DISTINCT FROM NEW.payment_method OR OLD.city_name IS DISTINCT FROM NEW.city_name OR OLD.shipping_method_id IS DISTINCT FROM NEW.shipping_method_id OR OLD.shipping_method_kind IS DISTINCT FROM NEW.shipping_method_kind OR OLD.requires_shipping IS DISTINCT FROM NEW.requires_shipping OR OLD.fulfillment_location_id IS DISTINCT FROM NEW.fulfillment_location_id OR OLD.area IS DISTINCT FROM NEW.area OR OLD.zone IS DISTINCT FROM NEW.zone OR OLD.city IS DISTINCT FROM NEW.city OR OLD.shipping_country_code IS DISTINCT FROM NEW.shipping_country_code OR OLD.shipping_admin_area IS DISTINCT FROM NEW.shipping_admin_area OR OLD.shipping_postal_code IS DISTINCT FROM NEW.shipping_postal_code), false) THEN
    RETURN NEW;
  END IF;
  insert into analytics_order_facts (order_id, created_at, shop_currency, identity, channel, channel_source, payment_method, city_name, shipping_method_id, shipping_method_kind, requires_shipping, fulfillment_location_id, order_count, placed, cancelled, reversed, delivered, incl, fx_rate, fx_shift, order_shipping, order_discount, order_tax, given_sum)
    select * from (select s.order_id, s.created_at, s.shop_currency, s.identity, s.channel, s.channel_source, s.payment_method, s.city_name, s.shipping_method_id, s.shipping_method_kind, s.requires_shipping, s.fulfillment_location_id, s.order_count, s.placed, s.cancelled, s.reversed, s.delivered, s.incl, s.fx_rate, s.fx_shift, (case when s.fx_shift is null then (s.order_shipping) else cast(round((s.order_shipping) * (cast(s.fx_rate as double precision) * (case s.fx_shift when 4 then 10000.0 when 3 then 1000.0 when 2 then 100.0 when 1 then 10.0 when 0 then 1.0 when -1 then 0.1 when -2 then 0.01 when -3 then 0.001 end)), 0) as bigint) end) as order_shipping, (case when s.fx_shift is null then (s.order_discount) else cast(round((s.order_discount) * (cast(s.fx_rate as double precision) * (case s.fx_shift when 4 then 10000.0 when 3 then 1000.0 when 2 then 100.0 when 1 then 10.0 when 0 then 1.0 when -1 then 0.1 when -2 then 0.01 when -3 then 0.001 end)), 0) as bigint) end) as order_discount, (case when s.fx_shift is null then (s.order_tax) else cast(round((s.order_tax) * (cast(s.fx_rate as double precision) * (case s.fx_shift when 4 then 10000.0 when 3 then 1000.0 when 2 then 100.0 when 1 then 10.0 when 0 then 1.0 when -1 then 0.1 when -2 then 0.01 when -3 then 0.001 end)), 0) as bigint) end) as order_tax, s.given_sum from (select NEW.id as order_id, NEW.created_at as created_at, NEW.shop_currency as shop_currency, (case when NEW.customer_id is not null then 'c:' || NEW.customer_id else 'o:' || NEW.id end) as identity, NEW.channel as channel, NEW.channel_source as channel_source, NEW.payment_method as payment_method, NEW.city_name as city_name, NEW.shipping_method_id as shipping_method_id, NEW.shipping_method_kind as shipping_method_kind, NEW.requires_shipping as requires_shipping, NEW.fulfillment_location_id as fulfillment_location_id, (case when NEW.deleted_at is null and NEW.status not in ('incomplete', 'cancelled') then 1 else 0 end) as order_count, (case when NEW.deleted_at is null and NEW.status <> 'incomplete' then 1 else 0 end) as placed, (case when NEW.deleted_at is null and NEW.status = 'cancelled' then 1 else 0 end) as cancelled, (case when NEW.status in ('returned', 'refunded') then 1 else 0 end) as reversed, (case when NEW.status in ('delivered', 'completed') then 1 else 0 end) as delivered, (case when NEW.prices_include_tax = 1 then 1 else 0 end) as incl, NEW.fx_rate as fx_rate, (case when NEW.currency_code = NEW.shop_currency then null
    when NEW.currency_decimal_places in (0, 1, 2, 3) then (case when upper(trim(NEW.shop_currency)) in ('JPY', 'VND', 'KRW', 'ISK', 'CLP', 'PYG', 'XOF', 'GNF', 'UGX', 'RWF', 'BIF', 'DJF', 'KMF', 'XAF', 'VUV', 'XPF') then 0 when upper(trim(NEW.shop_currency)) in ('KWD', 'BHD', 'OMR', 'JOD', 'IQD', 'TND', 'LYD') then 3 when upper(trim(NEW.shop_currency)) in ('CLF', 'UYW') then 4 else 2 end) - NEW.currency_decimal_places else 0 end) as fx_shift, NEW.shipping_amount_minor as order_shipping, NEW.discount_amount_minor as order_discount, NEW.tax_amount_minor as order_tax, (case when (NEW.total_amount_minor - NEW.balance_due_minor - NEW.paid_amount_minor + NEW.disputed_minor) > 0 then (NEW.total_amount_minor - NEW.balance_due_minor - NEW.paid_amount_minor + NEW.disputed_minor) else 0 end) as given_sum) as s) as o where 1 = 1
    on conflict (order_id) do update set created_at = excluded.created_at, shop_currency = excluded.shop_currency, identity = excluded.identity, channel = excluded.channel, channel_source = excluded.channel_source, payment_method = excluded.payment_method, city_name = excluded.city_name, shipping_method_id = excluded.shipping_method_id, shipping_method_kind = excluded.shipping_method_kind, requires_shipping = excluded.requires_shipping, fulfillment_location_id = excluded.fulfillment_location_id, order_count = excluded.order_count, placed = excluded.placed, cancelled = excluded.cancelled, reversed = excluded.reversed, delivered = excluded.delivered, incl = excluded.incl, fx_rate = excluded.fx_rate, fx_shift = excluded.fx_shift, order_shipping = excluded.order_shipping, order_discount = excluded.order_discount, order_tax = excluded.order_tax, given_sum = excluded.given_sum;
  RETURN NEW;
END
$trigger_function$;
CREATE TRIGGER "analytics_orders_update"
AFTER UPDATE OF "created_at", "deleted_at", "status", "shop_currency", "currency_code", "currency_decimal_places", "fx_rate", "prices_include_tax", "shipping_amount_minor", "discount_amount_minor", "tax_amount_minor", "customer_id", "channel", "channel_source", "payment_method", "city_name", "shipping_method_id", "shipping_method_kind", "requires_shipping", "fulfillment_location_id", "area", "zone", "city", "shipping_country_code", "shipping_admin_area", "shipping_postal_code" ON "orders"
FOR EACH ROW EXECUTE FUNCTION scalius_compat."analytics_orders_update_fn"();
--> statement-breakpoint
CREATE OR REPLACE FUNCTION scalius_compat."analytics_orders_money_fn"()
RETURNS trigger
LANGUAGE plpgsql
AS $trigger_function$
BEGIN
  IF NOT coalesce(((case when (OLD.total_amount_minor - OLD.balance_due_minor - OLD.paid_amount_minor + OLD.disputed_minor) > 0 then (OLD.total_amount_minor - OLD.balance_due_minor - OLD.paid_amount_minor + OLD.disputed_minor) else 0 end) <> (case when (NEW.total_amount_minor - NEW.balance_due_minor - NEW.paid_amount_minor + NEW.disputed_minor) > 0 then (NEW.total_amount_minor - NEW.balance_due_minor - NEW.paid_amount_minor + NEW.disputed_minor) else 0 end)), false) THEN
    RETURN NEW;
  END IF;
  UPDATE analytics_order_facts SET given_sum = (case when (NEW.total_amount_minor - NEW.balance_due_minor - NEW.paid_amount_minor + NEW.disputed_minor) > 0 then (NEW.total_amount_minor - NEW.balance_due_minor - NEW.paid_amount_minor + NEW.disputed_minor) else 0 end) WHERE order_id = NEW.id;
  RETURN NEW;
END
$trigger_function$;
CREATE TRIGGER "analytics_orders_money"
AFTER UPDATE OF "total_amount_minor", "balance_due_minor", "paid_amount_minor", "disputed_minor" ON "orders"
FOR EACH ROW EXECUTE FUNCTION scalius_compat."analytics_orders_money_fn"();
--> statement-breakpoint
DELETE FROM analytics_sealed_days WHERE day IN (
  SELECT b.bucket_start FROM analytics_sales_buckets b
  WHERE b.grain_seconds = 86400 AND ((b.dimension_kind = 'delivery' AND b.key1 = 'unknown') OR (b.dimension_kind = 'total' AND (b.returns <> 0 OR b.refunded <> 0)))
);
--> statement-breakpoint
UPDATE analytics_order_facts SET given_sum = (SELECT (case when (o.total_amount_minor - o.balance_due_minor - o.paid_amount_minor + o.disputed_minor) > 0 then (o.total_amount_minor - o.balance_due_minor - o.paid_amount_minor + o.disputed_minor) else 0 end) FROM orders o WHERE o.id = analytics_order_facts.order_id)
WHERE order_id IN (SELECT o.id FROM orders o WHERE (case when (o.total_amount_minor - o.balance_due_minor - o.paid_amount_minor + o.disputed_minor) > 0 then (o.total_amount_minor - o.balance_due_minor - o.paid_amount_minor + o.disputed_minor) else 0 end) > 0);
--> statement-breakpoint
INSERT INTO scalius_schema_migrations (version, name, source_sha256) VALUES (239, '0239_analytics_delivery_place', '0d81e2bce2e8f9badbd2341ee43d20f2d82ccbcaa26d3e657680ad6f87389191');
