-- See ../0231_content_slug_per_type.sql: a slug is unique per content type,
-- and a localized page handle is checked against its own type's source slugs.
DROP INDEX "pages_slug_idx";
--> statement-breakpoint
CREATE UNIQUE INDEX "pages_content_type_slug_idx" ON "pages" ("content_type","slug");
--> statement-breakpoint
DROP TRIGGER IF EXISTS "localized_slugs_source_taken_insert" ON "localized_slugs";
--> statement-breakpoint
CREATE OR REPLACE FUNCTION scalius_compat."localized_slugs_source_taken_insert_fn"()
RETURNS trigger
LANGUAGE plpgsql
AS $trigger_function$
BEGIN
  IF NOT coalesce(((NEW."resource_type" = 'product' AND EXISTS (SELECT 1 FROM "products" WHERE "products"."slug" = NEW."slug" AND "products"."id" <> NEW."resource_id")) OR (NEW."resource_type" = 'category' AND EXISTS (SELECT 1 FROM "categories" WHERE "categories"."slug" = NEW."slug" AND "categories"."id" <> NEW."resource_id")) OR (NEW."resource_type" = 'brand' AND EXISTS (SELECT 1 FROM "brands" WHERE "brands"."slug" = NEW."slug" AND "brands"."id" <> NEW."resource_id")) OR (NEW."resource_type" = 'page' AND EXISTS (SELECT 1 FROM "pages" WHERE "pages"."content_type" = (SELECT "handle_page"."content_type" FROM "pages" AS "handle_page" WHERE "handle_page"."id" = NEW."resource_id") AND "pages"."slug" = NEW."slug" AND "pages"."id" <> NEW."resource_id"))), false) THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'LOCALIZED_SLUG_TAKEN';
  RETURN NEW;
END
$trigger_function$;
CREATE TRIGGER "localized_slugs_source_taken_insert"
BEFORE INSERT ON "localized_slugs"
FOR EACH ROW EXECUTE FUNCTION scalius_compat."localized_slugs_source_taken_insert_fn"();
--> statement-breakpoint
DROP TRIGGER IF EXISTS "localized_slugs_source_taken_update" ON "localized_slugs";
--> statement-breakpoint
CREATE OR REPLACE FUNCTION scalius_compat."localized_slugs_source_taken_update_fn"()
RETURNS trigger
LANGUAGE plpgsql
AS $trigger_function$
BEGIN
  IF NOT coalesce(((NEW."resource_type" = 'product' AND EXISTS (SELECT 1 FROM "products" WHERE "products"."slug" = NEW."slug" AND "products"."id" <> NEW."resource_id")) OR (NEW."resource_type" = 'category' AND EXISTS (SELECT 1 FROM "categories" WHERE "categories"."slug" = NEW."slug" AND "categories"."id" <> NEW."resource_id")) OR (NEW."resource_type" = 'brand' AND EXISTS (SELECT 1 FROM "brands" WHERE "brands"."slug" = NEW."slug" AND "brands"."id" <> NEW."resource_id")) OR (NEW."resource_type" = 'page' AND EXISTS (SELECT 1 FROM "pages" WHERE "pages"."content_type" = (SELECT "handle_page"."content_type" FROM "pages" AS "handle_page" WHERE "handle_page"."id" = NEW."resource_id") AND "pages"."slug" = NEW."slug" AND "pages"."id" <> NEW."resource_id"))), false) THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'LOCALIZED_SLUG_TAKEN';
  RETURN NEW;
END
$trigger_function$;
CREATE TRIGGER "localized_slugs_source_taken_update"
BEFORE UPDATE OF "resource_type", "resource_id", "slug" ON "localized_slugs"
FOR EACH ROW EXECUTE FUNCTION scalius_compat."localized_slugs_source_taken_update_fn"();
--> statement-breakpoint
DROP TRIGGER IF EXISTS "pages_localized_slug_taken_insert" ON "pages";
--> statement-breakpoint
CREATE OR REPLACE FUNCTION scalius_compat."pages_localized_slug_taken_insert_fn"()
RETURNS trigger
LANGUAGE plpgsql
AS $trigger_function$
BEGIN
  IF NOT coalesce((EXISTS (SELECT 1 FROM "localized_slugs" JOIN "pages" AS "handle_page" ON "handle_page"."id" = "localized_slugs"."resource_id" WHERE "localized_slugs"."resource_type" = 'page' AND "localized_slugs"."slug" = NEW."slug" AND "localized_slugs"."resource_id" <> NEW."id" AND "handle_page"."content_type" = NEW."content_type")), false) THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'LOCALIZED_SLUG_TAKEN';
  RETURN NEW;
END
$trigger_function$;
CREATE TRIGGER "pages_localized_slug_taken_insert"
BEFORE INSERT ON "pages"
FOR EACH ROW EXECUTE FUNCTION scalius_compat."pages_localized_slug_taken_insert_fn"();
--> statement-breakpoint
DROP TRIGGER IF EXISTS "pages_localized_slug_taken_update" ON "pages";
--> statement-breakpoint
CREATE OR REPLACE FUNCTION scalius_compat."pages_localized_slug_taken_update_fn"()
RETURNS trigger
LANGUAGE plpgsql
AS $trigger_function$
BEGIN
  IF NOT coalesce((EXISTS (SELECT 1 FROM "localized_slugs" JOIN "pages" AS "handle_page" ON "handle_page"."id" = "localized_slugs"."resource_id" WHERE "localized_slugs"."resource_type" = 'page' AND "localized_slugs"."slug" = NEW."slug" AND "localized_slugs"."resource_id" <> NEW."id" AND "handle_page"."content_type" = NEW."content_type")), false) THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'LOCALIZED_SLUG_TAKEN';
  RETURN NEW;
END
$trigger_function$;
CREATE TRIGGER "pages_localized_slug_taken_update"
BEFORE UPDATE OF "slug", "content_type" ON "pages"
FOR EACH ROW EXECUTE FUNCTION scalius_compat."pages_localized_slug_taken_update_fn"();
--> statement-breakpoint
INSERT INTO scalius_schema_migrations (version, name, source_sha256) VALUES (231, '0231_content_slug_per_type', 'b89be376252308a9f743f3529a2ba60bbedd21fedef0e3384fa3191435bc7be3');
