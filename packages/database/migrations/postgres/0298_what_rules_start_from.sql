-- See ../0298_what_rules_start_from.sql.
CREATE TABLE "sellable_changes" (
	"variant_id" text COLLATE "C" PRIMARY KEY NOT NULL,
	"product_id" text COLLATE "C" NOT NULL,
	"before_units" bigint NOT NULL,
	"units" bigint,
	"sellable" bigint,
	"state" text COLLATE "C" DEFAULT 'waiting' NOT NULL
);
--> statement-breakpoint
CREATE TABLE "order_tag_links" (
	"order_id" text COLLATE "C" NOT NULL,
	"tag" text COLLATE "C" NOT NULL,
	"created_at" bigint DEFAULT (cast(strftime('%s','now') as bigint)) NOT NULL,
	PRIMARY KEY("order_id", "tag"),
	FOREIGN KEY ("order_id") REFERENCES "orders"("id") ON UPDATE no action ON DELETE cascade DEFERRABLE INITIALLY DEFERRED,
	CONSTRAINT "order_tag_links_tag_shape" CHECK(length("order_tag_links"."tag") BETWEEN 1 AND 40 AND "order_tag_links"."tag" = trim("order_tag_links"."tag") AND "order_tag_links"."tag" = lower("order_tag_links"."tag") AND position('  ' in "order_tag_links"."tag") = 0 AND position(',' in "order_tag_links"."tag") = 0)
);
--> statement-breakpoint
CREATE INDEX "order_tag_links_tag_idx" ON "order_tag_links" ("tag","order_id");
--> statement-breakpoint
CREATE OR REPLACE FUNCTION scalius_compat."product_variants_sellable_moved_fn"()
RETURNS trigger
LANGUAGE plpgsql
AS $trigger_function$
BEGIN
  IF NOT coalesce((((CASE WHEN OLD."deleted_at" IS NOT NULL THEN 0 WHEN OLD."track_inventory" = 0 THEN -1 WHEN OLD."stock" > OLD."reserved_stock" THEN OLD."stock" - OLD."reserved_stock" ELSE 0 END) <> (CASE WHEN NEW."deleted_at" IS NOT NULL THEN 0 WHEN NEW."track_inventory" = 0 THEN -1 WHEN NEW."stock" > NEW."reserved_stock" THEN NEW."stock" - NEW."reserved_stock" ELSE 0 END) OR OLD."fulfillment_kind" <> NEW."fulfillment_kind")
  AND EXISTS (SELECT 1 FROM event_demand WHERE filter IN ('*', 'variant.*', 'variant.sellable_changed'))), false) THEN
    RETURN NEW;
  END IF;
  INSERT INTO "sellable_changes" ("variant_id", "product_id", "before_units") VALUES (NEW."id", NEW."product_id", CASE WHEN 'digital' IN (OLD."fulfillment_kind", NEW."fulfillment_kind") THEN -2 ELSE (CASE WHEN OLD."deleted_at" IS NOT NULL THEN 0 WHEN OLD."track_inventory" = 0 THEN -1 WHEN OLD."stock" > OLD."reserved_stock" THEN OLD."stock" - OLD."reserved_stock" ELSE 0 END) END)
  ON CONFLICT ("variant_id") DO UPDATE SET "product_id" = excluded."product_id";
  RETURN NEW;
END
$trigger_function$;
CREATE TRIGGER "product_variants_sellable_moved"
AFTER UPDATE OF "stock", "reserved_stock", "track_inventory", "fulfillment_kind", "deleted_at" ON "product_variants"
FOR EACH ROW EXECUTE FUNCTION scalius_compat."product_variants_sellable_moved_fn"();
--> statement-breakpoint
CREATE OR REPLACE FUNCTION scalius_compat."products_sellable_moved_fn"()
RETURNS trigger
LANGUAGE plpgsql
AS $trigger_function$
BEGIN
  IF NOT coalesce(((OLD."is_active" IS DISTINCT FROM NEW."is_active" OR (OLD."deleted_at" IS NULL) <> (NEW."deleted_at" IS NULL) OR OLD."is_gift_card" IS DISTINCT FROM NEW."is_gift_card")
  AND EXISTS (SELECT 1 FROM event_demand WHERE filter IN ('*', 'variant.*', 'variant.sellable_changed'))), false) THEN
    RETURN NEW;
  END IF;
  INSERT INTO "sellable_changes" ("variant_id", "product_id", "before_units")
  SELECT "id", "product_id", -2 FROM "product_variants" WHERE "product_id" = NEW."id" AND "deleted_at" IS NULL
  ON CONFLICT ("variant_id") DO UPDATE SET "before_units" = -2;
  RETURN NEW;
END
$trigger_function$;
CREATE TRIGGER "products_sellable_moved"
AFTER UPDATE OF "is_active", "deleted_at", "is_gift_card" ON "products"
FOR EACH ROW EXECUTE FUNCTION scalius_compat."products_sellable_moved_fn"();
--> statement-breakpoint
CREATE OR REPLACE FUNCTION scalius_compat."inventory_levels_sellable_added_fn"()
RETURNS trigger
LANGUAGE plpgsql
AS $trigger_function$
BEGIN
  IF NOT coalesce((NEW."on_hand" <> 0
  AND (CASE WHEN EXISTS (SELECT 1 FROM event_demand WHERE filter IN ('*', 'variant.*', 'variant.sellable_changed')) THEN EXISTS (SELECT 1 FROM sales_channels AS unlinked_channel WHERE NOT EXISTS (SELECT 1 FROM sales_channel_locations AS unlinked_link WHERE unlinked_link.channel_id = unlinked_channel.id AND unlinked_link.location_id = NEW.location_id)) ELSE false END)), false) THEN
    RETURN NEW;
  END IF;
  INSERT INTO "sellable_changes" ("variant_id", "product_id", "before_units")
  SELECT "id", "product_id", -2 FROM "product_variants" WHERE "id" = NEW."variant_id"
  ON CONFLICT ("variant_id") DO UPDATE SET "before_units" = -2;
  RETURN NEW;
END
$trigger_function$;
CREATE TRIGGER "inventory_levels_sellable_added"
AFTER INSERT ON "inventory_levels"
FOR EACH ROW EXECUTE FUNCTION scalius_compat."inventory_levels_sellable_added_fn"();
--> statement-breakpoint
CREATE OR REPLACE FUNCTION scalius_compat."inventory_levels_sellable_moved_fn"()
RETURNS trigger
LANGUAGE plpgsql
AS $trigger_function$
BEGIN
  IF NOT coalesce((OLD."on_hand" <> NEW."on_hand"
  AND (CASE WHEN EXISTS (SELECT 1 FROM event_demand WHERE filter IN ('*', 'variant.*', 'variant.sellable_changed')) THEN EXISTS (SELECT 1 FROM sales_channels AS unlinked_channel WHERE NOT EXISTS (SELECT 1 FROM sales_channel_locations AS unlinked_link WHERE unlinked_link.channel_id = unlinked_channel.id AND unlinked_link.location_id = NEW.location_id)) ELSE false END)), false) THEN
    RETURN NEW;
  END IF;
  INSERT INTO "sellable_changes" ("variant_id", "product_id", "before_units")
  SELECT "id", "product_id", -2 FROM "product_variants" WHERE "id" = NEW."variant_id"
  ON CONFLICT ("variant_id") DO UPDATE SET "before_units" = -2;
  RETURN NEW;
END
$trigger_function$;
CREATE TRIGGER "inventory_levels_sellable_moved"
AFTER UPDATE OF "on_hand" ON "inventory_levels"
FOR EACH ROW EXECUTE FUNCTION scalius_compat."inventory_levels_sellable_moved_fn"();
--> statement-breakpoint
CREATE OR REPLACE FUNCTION scalius_compat."evt_orders_delivered_fn"()
RETURNS trigger
LANGUAGE plpgsql
AS $trigger_function$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM event_demand WHERE filter IN ('*', 'order.*', 'order.delivered')) THEN
    RETURN NULL;
  END IF;
  INSERT INTO "event_outbox" ("id", "topic", "resource_type", "resource_id", "data") VALUES ('evt_' || floor(extract(epoch FROM clock_timestamp()) * 1000)::bigint::text || substr(md5(random()::text || clock_timestamp()::text), 1, 12), 'order.delivered', 'order', NEW."id", jsonb_build_object('orderId', NEW."id", 'previousStatus', OLD."status")::text);
  RETURN NULL;
END
$trigger_function$;
CREATE TRIGGER "evt_orders_delivered"
AFTER UPDATE ON "orders"
FOR EACH ROW
WHEN ((NEW."status" = 'delivered' AND OLD."status" <> 'delivered'))
EXECUTE FUNCTION scalius_compat."evt_orders_delivered_fn"();
--> statement-breakpoint
CREATE OR REPLACE FUNCTION scalius_compat."evt_orders_delivered_insert_fn"()
RETURNS trigger
LANGUAGE plpgsql
AS $trigger_function$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM event_demand WHERE filter IN ('*', 'order.*', 'order.delivered')) THEN
    RETURN NULL;
  END IF;
  INSERT INTO "event_outbox" ("id", "topic", "resource_type", "resource_id", "data") VALUES ('evt_' || floor(extract(epoch FROM clock_timestamp()) * 1000)::bigint::text || substr(md5(random()::text || clock_timestamp()::text), 1, 12), 'order.delivered', 'order', NEW."id", jsonb_build_object('orderId', NEW."id", 'previousStatus', NULL)::text);
  RETURN NULL;
END
$trigger_function$;
CREATE TRIGGER "evt_orders_delivered_insert"
AFTER INSERT ON "orders"
FOR EACH ROW
WHEN (NEW."status" = 'delivered')
EXECUTE FUNCTION scalius_compat."evt_orders_delivered_insert_fn"();
--> statement-breakpoint
CREATE OR REPLACE FUNCTION scalius_compat."evt_order_tag_links_added_fn"()
RETURNS trigger
LANGUAGE plpgsql
AS $trigger_function$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM event_demand WHERE filter IN ('*', 'order.*', 'order.tags_changed')) THEN
    RETURN NULL;
  END IF;
  INSERT INTO "event_outbox" ("id", "topic", "resource_type", "resource_id", "data") VALUES ('evt_' || floor(extract(epoch FROM clock_timestamp()) * 1000)::bigint::text || substr(md5(random()::text || clock_timestamp()::text), 1, 12), 'order.tags_changed', 'order', NEW."order_id", jsonb_build_object('orderId', NEW."order_id", 'added', jsonb_build_array(NEW."tag"), 'removed', jsonb_build_array())::text);
  RETURN NULL;
END
$trigger_function$;
CREATE TRIGGER "evt_order_tag_links_added"
AFTER INSERT ON "order_tag_links"
FOR EACH ROW
EXECUTE FUNCTION scalius_compat."evt_order_tag_links_added_fn"();
--> statement-breakpoint
CREATE OR REPLACE FUNCTION scalius_compat."evt_order_tag_links_removed_fn"()
RETURNS trigger
LANGUAGE plpgsql
AS $trigger_function$
BEGIN
  IF NOT coalesce(((SELECT "customer_name" FROM "orders" WHERE "id" = OLD."order_id") <> '[erased]'), false) THEN
    RETURN NULL;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM event_demand WHERE filter IN ('*', 'order.*', 'order.tags_changed')) THEN
    RETURN NULL;
  END IF;
  INSERT INTO "event_outbox" ("id", "topic", "resource_type", "resource_id", "data") VALUES ('evt_' || floor(extract(epoch FROM clock_timestamp()) * 1000)::bigint::text || substr(md5(random()::text || clock_timestamp()::text), 1, 12), 'order.tags_changed', 'order', OLD."order_id", jsonb_build_object('orderId', OLD."order_id", 'added', jsonb_build_array(), 'removed', jsonb_build_array(OLD."tag"))::text);
  RETURN NULL;
END
$trigger_function$;
CREATE TRIGGER "evt_order_tag_links_removed"
AFTER DELETE ON "order_tag_links"
FOR EACH ROW
EXECUTE FUNCTION scalius_compat."evt_order_tag_links_removed_fn"();
--> statement-breakpoint
CREATE OR REPLACE FUNCTION scalius_compat."evt_customer_tag_links_added_fn"()
RETURNS trigger
LANGUAGE plpgsql
AS $trigger_function$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM event_demand WHERE filter IN ('*', 'customer.*', 'customer.tags_changed')) THEN
    RETURN NULL;
  END IF;
  INSERT INTO "event_outbox" ("id", "topic", "resource_type", "resource_id", "data") VALUES ('evt_' || floor(extract(epoch FROM clock_timestamp()) * 1000)::bigint::text || substr(md5(random()::text || clock_timestamp()::text), 1, 12), 'customer.tags_changed', 'customer', NEW."customer_id", jsonb_build_object('customerId', NEW."customer_id", 'added', jsonb_build_array(NEW."tag"), 'removed', jsonb_build_array())::text);
  RETURN NULL;
END
$trigger_function$;
CREATE TRIGGER "evt_customer_tag_links_added"
AFTER INSERT ON "customer_tag_links"
FOR EACH ROW
EXECUTE FUNCTION scalius_compat."evt_customer_tag_links_added_fn"();
--> statement-breakpoint
CREATE OR REPLACE FUNCTION scalius_compat."evt_customer_tag_links_removed_fn"()
RETURNS trigger
LANGUAGE plpgsql
AS $trigger_function$
BEGIN
  IF NOT coalesce((((SELECT "id" FROM "customers" WHERE "id" = OLD."customer_id") IS NOT NULL AND (SELECT "erased_at" FROM "customers" WHERE "id" = OLD."customer_id") IS NULL)), false) THEN
    RETURN NULL;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM event_demand WHERE filter IN ('*', 'customer.*', 'customer.tags_changed')) THEN
    RETURN NULL;
  END IF;
  INSERT INTO "event_outbox" ("id", "topic", "resource_type", "resource_id", "data") VALUES ('evt_' || floor(extract(epoch FROM clock_timestamp()) * 1000)::bigint::text || substr(md5(random()::text || clock_timestamp()::text), 1, 12), 'customer.tags_changed', 'customer', OLD."customer_id", jsonb_build_object('customerId', OLD."customer_id", 'added', jsonb_build_array(), 'removed', jsonb_build_array(OLD."tag"))::text);
  RETURN NULL;
END
$trigger_function$;
CREATE TRIGGER "evt_customer_tag_links_removed"
AFTER DELETE ON "customer_tag_links"
FOR EACH ROW
EXECUTE FUNCTION scalius_compat."evt_customer_tag_links_removed_fn"();
--> statement-breakpoint
CREATE OR REPLACE FUNCTION scalius_compat."evt_sellable_changes_told_fn"()
RETURNS trigger
LANGUAGE plpgsql
AS $trigger_function$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM event_demand WHERE filter IN ('*', 'variant.*', 'variant.sellable_changed')) THEN
    RETURN NULL;
  END IF;
  INSERT INTO "event_outbox" ("id", "topic", "resource_type", "resource_id", "data") VALUES ('evt_' || floor(extract(epoch FROM clock_timestamp()) * 1000)::bigint::text || substr(md5(random()::text || clock_timestamp()::text), 1, 12), 'variant.sellable_changed', 'variant', NEW."variant_id", jsonb_build_object('variantId', NEW."variant_id", 'productId', NEW."product_id", 'sellable', NEW."sellable")::text);
  RETURN NULL;
END
$trigger_function$;
CREATE TRIGGER "evt_sellable_changes_told"
AFTER UPDATE ON "sellable_changes"
FOR EACH ROW
WHEN ((NEW."state" = 'told' AND OLD."state" <> 'told'))
EXECUTE FUNCTION scalius_compat."evt_sellable_changes_told_fn"();
--> statement-breakpoint
INSERT INTO scalius_schema_migrations (version, name, source_sha256) VALUES (298, '0298_what_rules_start_from', '6ea592275684359fe0f7e9eddd0379834b77a6b837f64a3db6138bd28fdb40e9');
