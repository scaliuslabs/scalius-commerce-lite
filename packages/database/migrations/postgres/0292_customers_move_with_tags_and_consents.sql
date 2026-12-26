-- See ../0292_customers_move_with_tags_and_consents.sql.
CREATE OR REPLACE FUNCTION scalius_compat."customer_tag_links_added_moves_customer_fn"()
RETURNS trigger
LANGUAGE plpgsql
AS $trigger_function$
BEGIN
  UPDATE "customers" SET "updated_at" = unixepoch() WHERE "id" = NEW."customer_id" AND "updated_at" < unixepoch();
  RETURN NEW;
END
$trigger_function$;
CREATE TRIGGER "customer_tag_links_added_moves_customer"
AFTER INSERT ON "customer_tag_links"
FOR EACH ROW EXECUTE FUNCTION scalius_compat."customer_tag_links_added_moves_customer_fn"();
--> statement-breakpoint
CREATE OR REPLACE FUNCTION scalius_compat."customer_tag_links_gone_moves_customer_fn"()
RETURNS trigger
LANGUAGE plpgsql
AS $trigger_function$
BEGIN
  UPDATE "customers" SET "updated_at" = unixepoch() WHERE "id" = OLD."customer_id" AND "updated_at" < unixepoch();
  RETURN OLD;
END
$trigger_function$;
CREATE TRIGGER "customer_tag_links_gone_moves_customer"
AFTER DELETE ON "customer_tag_links"
FOR EACH ROW EXECUTE FUNCTION scalius_compat."customer_tag_links_gone_moves_customer_fn"();
--> statement-breakpoint
CREATE OR REPLACE FUNCTION scalius_compat."customer_marketing_consents_added_moves_customer_fn"()
RETURNS trigger
LANGUAGE plpgsql
AS $trigger_function$
BEGIN
  UPDATE "customers" SET "updated_at" = unixepoch() WHERE "id" = NEW."customer_id" AND "updated_at" < unixepoch();
  RETURN NEW;
END
$trigger_function$;
CREATE TRIGGER "customer_marketing_consents_added_moves_customer"
AFTER INSERT ON "customer_marketing_consents"
FOR EACH ROW EXECUTE FUNCTION scalius_compat."customer_marketing_consents_added_moves_customer_fn"();
--> statement-breakpoint
CREATE OR REPLACE FUNCTION scalius_compat."customer_marketing_consents_changed_moves_customer_fn"()
RETURNS trigger
LANGUAGE plpgsql
AS $trigger_function$
BEGIN
  IF NOT coalesce((NEW."customer_id" IS DISTINCT FROM OLD."customer_id" OR NEW."state" IS DISTINCT FROM OLD."state" OR NEW."contact" IS DISTINCT FROM OLD."contact"), false) THEN
    RETURN NEW;
  END IF;
  UPDATE "customers" SET "updated_at" = unixepoch() WHERE "id" IN (NEW."customer_id", OLD."customer_id") AND "updated_at" < unixepoch();
  RETURN NEW;
END
$trigger_function$;
CREATE TRIGGER "customer_marketing_consents_changed_moves_customer"
AFTER UPDATE OF "customer_id", "state", "contact" ON "customer_marketing_consents"
FOR EACH ROW EXECUTE FUNCTION scalius_compat."customer_marketing_consents_changed_moves_customer_fn"();
--> statement-breakpoint
CREATE OR REPLACE FUNCTION scalius_compat."customer_marketing_consents_gone_moves_customer_fn"()
RETURNS trigger
LANGUAGE plpgsql
AS $trigger_function$
BEGIN
  UPDATE "customers" SET "updated_at" = unixepoch() WHERE "id" = OLD."customer_id" AND "updated_at" < unixepoch();
  RETURN OLD;
END
$trigger_function$;
CREATE TRIGGER "customer_marketing_consents_gone_moves_customer"
AFTER DELETE ON "customer_marketing_consents"
FOR EACH ROW EXECUTE FUNCTION scalius_compat."customer_marketing_consents_gone_moves_customer_fn"();
--> statement-breakpoint
INSERT INTO scalius_schema_migrations (version, name, source_sha256) VALUES (292, '0292_customers_move_with_tags_and_consents', 'd46085b9c4f9ab2d0675e92365565ce20d9daf6dc40c586442208f946a78a7dc');
