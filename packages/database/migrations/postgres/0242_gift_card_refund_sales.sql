DROP TRIGGER IF EXISTS analytics_orders_update ON orders;
--> statement-breakpoint
DROP TRIGGER IF EXISTS analytics_orders_money ON orders;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION scalius_compat."analytics_orders_update_fn"()
RETURNS trigger
LANGUAGE plpgsql
AS $trigger_function$
BEGIN
  IF NOT coalesce((OLD.created_at IS DISTINCT FROM NEW.created_at OR OLD.deleted_at IS DISTINCT FROM NEW.deleted_at OR OLD.status IS DISTINCT FROM NEW.status OR OLD.shop_currency IS DISTINCT FROM NEW.shop_currency OR OLD.currency_code IS DISTINCT FROM NEW.currency_code OR OLD.currency_decimal_places IS DISTINCT FROM NEW.currency_decimal_places OR OLD.fx_rate IS DISTINCT FROM NEW.fx_rate OR OLD.prices_include_tax IS DISTINCT FROM NEW.prices_include_tax OR OLD.shipping_amount_minor IS DISTINCT FROM NEW.shipping_amount_minor OR OLD.discount_amount_minor IS DISTINCT FROM NEW.discount_amount_minor OR OLD.tax_amount_minor IS DISTINCT FROM NEW.tax_amount_minor OR OLD.customer_id IS DISTINCT FROM NEW.customer_id OR OLD.channel IS DISTINCT FROM NEW.channel OR OLD.channel_source IS DISTINCT FROM NEW.channel_source OR OLD.payment_method IS DISTINCT FROM NEW.payment_method OR OLD.city_name IS DISTINCT FROM NEW.city_name OR OLD.shipping_method_id IS DISTINCT FROM NEW.shipping_method_id OR OLD.shipping_method_kind IS DISTINCT FROM NEW.shipping_method_kind OR OLD.requires_shipping IS DISTINCT FROM NEW.requires_shipping OR OLD.fulfillment_location_id IS DISTINCT FROM NEW.fulfillment_location_id OR OLD.area IS DISTINCT FROM NEW.area OR OLD.zone IS DISTINCT FROM NEW.zone OR OLD.city IS DISTINCT FROM NEW.city OR OLD.shipping_country_code IS DISTINCT FROM NEW.shipping_country_code OR OLD.shipping_admin_area IS DISTINCT FROM NEW.shipping_admin_area OR OLD.shipping_postal_code IS DISTINCT FROM NEW.shipping_postal_code), false) THEN
    RETURN NEW;
  END IF;
  insert into analytics_order_facts (order_id, created_at, shop_currency, identity, channel, channel_source, payment_method, city_name, shipping_method_id, shipping_method_kind, requires_shipping, fulfillment_location_id, order_count, placed, cancelled, reversed, delivered, incl, fx_rate, fx_shift, order_shipping, order_discount, order_tax)
    select * from (select s.order_id, s.created_at, s.shop_currency, s.identity, s.channel, s.channel_source, s.payment_method, s.city_name, s.shipping_method_id, s.shipping_method_kind, s.requires_shipping, s.fulfillment_location_id, s.order_count, s.placed, s.cancelled, s.reversed, s.delivered, s.incl, s.fx_rate, s.fx_shift, (case when s.fx_shift is null then s.order_shipping else cast(round(s.order_shipping * s.fxm, 0) as bigint) end) as order_shipping, (case when s.fx_shift is null then s.order_discount else cast(round(s.order_discount * s.fxm, 0) as bigint) end) as order_discount, (case when s.fx_shift is null then s.order_tax else cast(round(s.order_tax * s.fxm, 0) as bigint) end) as order_tax from (select i.*, (cast(i.fx_rate as double precision) * (case i.fx_shift when 4 then 10000.0 when 3 then 1000.0 when 2 then 100.0 when 1 then 10.0 when 0 then 1.0 when -1 then 0.1 when -2 then 0.01 when -3 then 0.001 end)) as fxm from (select NEW.id as order_id, NEW.created_at as created_at, NEW.shop_currency as shop_currency, (case when NEW.customer_id is not null then 'c:' || NEW.customer_id else 'o:' || NEW.id end) as identity, NEW.channel as channel, NEW.channel_source as channel_source, NEW.payment_method as payment_method, NEW.city_name as city_name, NEW.shipping_method_id as shipping_method_id, NEW.shipping_method_kind as shipping_method_kind, NEW.requires_shipping as requires_shipping, NEW.fulfillment_location_id as fulfillment_location_id, (case when NEW.deleted_at is null and NEW.status not in ('incomplete', 'cancelled') then 1 else 0 end) as order_count, (case when NEW.deleted_at is null and NEW.status <> 'incomplete' then 1 else 0 end) as placed, (case when NEW.deleted_at is null and NEW.status = 'cancelled' then 1 else 0 end) as cancelled, (case when NEW.status in ('returned', 'refunded') then 1 else 0 end) as reversed, (case when NEW.status in ('delivered', 'completed') then 1 else 0 end) as delivered, (case when NEW.prices_include_tax = 1 then 1 else 0 end) as incl, NEW.fx_rate as fx_rate, (case when NEW.currency_code = NEW.shop_currency then null
    when NEW.currency_decimal_places in (0, 1, 2, 3) then (case when upper(trim(NEW.shop_currency)) in ('JPY', 'VND', 'KRW', 'ISK', 'CLP', 'PYG', 'XOF', 'GNF', 'UGX', 'RWF', 'BIF', 'DJF', 'KMF', 'XAF', 'VUV', 'XPF') then 0 when upper(trim(NEW.shop_currency)) in ('KWD', 'BHD', 'OMR', 'JOD', 'IQD', 'TND', 'LYD') then 3 when upper(trim(NEW.shop_currency)) in ('CLF', 'UYW') then 4 else 2 end) - NEW.currency_decimal_places else 0 end) as fx_shift, NEW.shipping_amount_minor as order_shipping, NEW.discount_amount_minor as order_discount, NEW.tax_amount_minor as order_tax) as i) as s) as o where 1 = 1
    on conflict (order_id) do update set created_at = excluded.created_at, shop_currency = excluded.shop_currency, identity = excluded.identity, channel = excluded.channel, channel_source = excluded.channel_source, payment_method = excluded.payment_method, city_name = excluded.city_name, shipping_method_id = excluded.shipping_method_id, shipping_method_kind = excluded.shipping_method_kind, requires_shipping = excluded.requires_shipping, fulfillment_location_id = excluded.fulfillment_location_id, order_count = excluded.order_count, placed = excluded.placed, cancelled = excluded.cancelled, reversed = excluded.reversed, delivered = excluded.delivered, incl = excluded.incl, fx_rate = excluded.fx_rate, fx_shift = excluded.fx_shift, order_shipping = excluded.order_shipping, order_discount = excluded.order_discount, order_tax = excluded.order_tax;
  RETURN NEW;
END
$trigger_function$;
CREATE TRIGGER "analytics_orders_update"
AFTER UPDATE ON "orders"
FOR EACH ROW EXECUTE FUNCTION scalius_compat."analytics_orders_update_fn"();
--> statement-breakpoint
CREATE OR REPLACE FUNCTION scalius_compat."analytics_orders_money_fn"()
RETURNS trigger
LANGUAGE plpgsql
AS $trigger_function$
BEGIN
  IF NOT coalesce((max(OLD.total_amount_minor - OLD.balance_due_minor - OLD.paid_amount_minor + OLD.disputed_minor, 0) <> max(NEW.total_amount_minor - NEW.balance_due_minor - NEW.paid_amount_minor + NEW.disputed_minor, 0)), false) THEN
    RETURN NEW;
  END IF;
  UPDATE analytics_order_facts SET given_sum = max(max(NEW.total_amount_minor - NEW.balance_due_minor - NEW.paid_amount_minor + NEW.disputed_minor, 0) - coalesce((
    select cast(sum(min(r.amount_minor, g.paid)) as bigint) from (
      select rl.refund_id, cast(sum(rl.quantity * (i.line_subtotal_minor - i.discount_amount_minor) / i.quantity) as bigint) as paid
      from order_refund_lines rl join order_items i on i.id = rl.order_item_id
      where rl.order_id = NEW.id and i.fulfillment_type = 'gift_card' group by rl.refund_id
    ) g join order_refunds r on r.id = g.refund_id where r.status in ('refunded', 'partial')), 0), 0) WHERE order_id = NEW.id;
  RETURN NEW;
END
$trigger_function$;
CREATE TRIGGER "analytics_orders_money"
AFTER UPDATE OF "total_amount_minor", "balance_due_minor", "paid_amount_minor", "disputed_minor" ON "orders"
FOR EACH ROW EXECUTE FUNCTION scalius_compat."analytics_orders_money_fn"();
--> statement-breakpoint
CREATE OR REPLACE FUNCTION scalius_compat."analytics_refunds_settled_fn"()
RETURNS trigger
LANGUAGE plpgsql
AS $trigger_function$
BEGIN
  IF NOT coalesce((OLD.status <> NEW.status AND EXISTS (SELECT 1 FROM order_refund_lines rl JOIN order_items i ON i.id = rl.order_item_id WHERE rl.refund_id = NEW.id AND i.fulfillment_type = 'gift_card')), false) THEN
    RETURN NEW;
  END IF;
  UPDATE analytics_order_facts SET given_sum = (select max(max(o.total_amount_minor - o.balance_due_minor - o.paid_amount_minor + o.disputed_minor, 0) - coalesce((
    select cast(sum(min(r.amount_minor, g.paid)) as bigint) from (
      select rl.refund_id, cast(sum(rl.quantity * (i.line_subtotal_minor - i.discount_amount_minor) / i.quantity) as bigint) as paid
      from order_refund_lines rl join order_items i on i.id = rl.order_item_id
      where rl.order_id = o.id and i.fulfillment_type = 'gift_card' group by rl.refund_id
    ) g join order_refunds r on r.id = g.refund_id where r.status in ('refunded', 'partial')), 0), 0) from orders o where o.id = NEW.order_id) WHERE order_id = NEW.order_id;
  RETURN NEW;
END
$trigger_function$;
CREATE TRIGGER "analytics_refunds_settled"
AFTER UPDATE OF "status" ON "order_refunds"
FOR EACH ROW EXECUTE FUNCTION scalius_compat."analytics_refunds_settled_fn"();
--> statement-breakpoint
UPDATE analytics_order_facts SET given_sum = (SELECT max(max(o.total_amount_minor - o.balance_due_minor - o.paid_amount_minor + o.disputed_minor, 0) - coalesce((
    select cast(sum(min(r.amount_minor, g.paid)) as bigint) from (
      select rl.refund_id, cast(sum(rl.quantity * (i.line_subtotal_minor - i.discount_amount_minor) / i.quantity) as bigint) as paid
      from order_refund_lines rl join order_items i on i.id = rl.order_item_id
      where rl.order_id = o.id and i.fulfillment_type = 'gift_card' group by rl.refund_id
    ) g join order_refunds r on r.id = g.refund_id where r.status in ('refunded', 'partial')), 0), 0) FROM orders o WHERE o.id = analytics_order_facts.order_id)
WHERE order_id IN (SELECT rl.order_id FROM order_refund_lines rl JOIN order_items i ON i.id = rl.order_item_id WHERE i.fulfillment_type = 'gift_card');
--> statement-breakpoint
INSERT INTO scalius_schema_migrations (version, name, source_sha256) VALUES (242, '0242_gift_card_refund_sales', '7965b61052aabb7dad53bfb68e7db6f45bc7c1015e39c324c4b2f4924d6f27d5');
