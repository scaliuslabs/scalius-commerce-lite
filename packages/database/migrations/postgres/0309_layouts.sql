-- See ../0309_layouts.sql.
ALTER TABLE "categories" ADD COLUMN "product_layout" text COLLATE "C" CONSTRAINT "categories_product_layout_shape" CHECK ("product_layout" IS NULL OR (length("product_layout") BETWEEN 1 AND 40 AND "product_layout" = lower("product_layout") AND "product_layout" !~ '[^A-Za-z0-9_-]' AND position('_' in "product_layout") = 0));
--> statement-breakpoint
ALTER TABLE "pages" ADD COLUMN "layout" text COLLATE "C" CONSTRAINT "pages_layout_shape" CHECK ("layout" IS NULL OR (length("layout") BETWEEN 1 AND 40 AND "layout" = lower("layout") AND "layout" !~ '[^A-Za-z0-9_-]' AND position('_' in "layout") = 0));
--> statement-breakpoint
CREATE INDEX "products_page_template_idx" ON "products" ("page_template") WHERE "products"."page_template" IS NOT NULL;
--> statement-breakpoint
DROP TRIGGER IF EXISTS "cdep_pages_upd" ON "pages";
--> statement-breakpoint
CREATE OR REPLACE FUNCTION scalius_compat."cdep_pages_upd_fn"()
RETURNS trigger
LANGUAGE plpgsql
AS $trigger_function$
BEGIN
  PERFORM scalius_compat."cache_dep_bump"(ARRAY(SELECT key_list.value AS dep FROM unnest(ARRAY['pg:' || NEW."id", 'pg:*', 't:pages']::text[]) AS key_list(value)));
  RETURN NULL;
END
$trigger_function$;
CREATE CONSTRAINT TRIGGER "cdep_pages_upd"
AFTER UPDATE ON "pages"
DEFERRABLE INITIALLY DEFERRED
FOR EACH ROW
WHEN ((OLD."id" IS DISTINCT FROM NEW."id" OR OLD."content_type" IS DISTINCT FROM NEW."content_type" OR OLD."title" IS DISTINCT FROM NEW."title" OR OLD."slug" IS DISTINCT FROM NEW."slug" OR OLD."content" IS DISTINCT FROM NEW."content" OR OLD."excerpt" IS DISTINCT FROM NEW."excerpt" OR OLD."author" IS DISTINCT FROM NEW."author" OR OLD."tags" IS DISTINCT FROM NEW."tags" OR OLD."meta_title" IS DISTINCT FROM NEW."meta_title" OR OLD."meta_description" IS DISTINCT FROM NEW."meta_description" OR OLD."canonical_path" IS DISTINCT FROM NEW."canonical_path" OR OLD."no_index" IS DISTINCT FROM NEW."no_index" OR OLD."exclude_from_sitemap" IS DISTINCT FROM NEW."exclude_from_sitemap" OR OLD."is_published" IS DISTINCT FROM NEW."is_published" OR OLD."hide_header" IS DISTINCT FROM NEW."hide_header" OR OLD."hide_footer" IS DISTINCT FROM NEW."hide_footer" OR OLD."hide_title" IS DISTINCT FROM NEW."hide_title" OR OLD."featured_image" IS DISTINCT FROM NEW."featured_image" OR OLD."published_at" IS DISTINCT FROM NEW."published_at" OR OLD."sort_order" IS DISTINCT FROM NEW."sort_order" OR OLD."created_at" IS DISTINCT FROM NEW."created_at" OR OLD."deleted_at" IS DISTINCT FROM NEW."deleted_at" OR OLD."layout" IS DISTINCT FROM NEW."layout"))
EXECUTE FUNCTION scalius_compat."cdep_pages_upd_fn"();
--> statement-breakpoint
CREATE OR REPLACE FUNCTION scalius_compat."cdep_categories_product_layout_fn"()
RETURNS trigger
LANGUAGE plpgsql
AS $trigger_function$
BEGIN
  PERFORM scalius_compat."cache_dep_bump"(ARRAY(SELECT key_list.value AS dep FROM unnest(ARRAY['cl:' || NEW."id", 't:categories']::text[]) AS key_list(value)));
  RETURN NULL;
END
$trigger_function$;
CREATE CONSTRAINT TRIGGER "cdep_categories_product_layout"
AFTER UPDATE ON "categories"
DEFERRABLE INITIALLY DEFERRED
FOR EACH ROW
WHEN ((OLD."product_layout" IS DISTINCT FROM NEW."product_layout" OR OLD."deleted_at" IS DISTINCT FROM NEW."deleted_at"))
EXECUTE FUNCTION scalius_compat."cdep_categories_product_layout_fn"();
--> statement-breakpoint
CREATE OR REPLACE FUNCTION scalius_compat."cdep_categories_product_layout_old_fn"()
RETURNS trigger
LANGUAGE plpgsql
AS $trigger_function$
BEGIN
  PERFORM scalius_compat."cache_dep_bump"(ARRAY(SELECT key_list.value AS dep FROM unnest(ARRAY['cl:' || OLD."id", 't:categories']::text[]) AS key_list(value)));
  RETURN NULL;
END
$trigger_function$;
CREATE CONSTRAINT TRIGGER "cdep_categories_product_layout_old"
AFTER UPDATE ON "categories"
DEFERRABLE INITIALLY DEFERRED
FOR EACH ROW
WHEN ((OLD."product_layout" IS DISTINCT FROM NEW."product_layout" OR OLD."deleted_at" IS DISTINCT FROM NEW."deleted_at") AND (OLD."id" IS DISTINCT FROM NEW."id"))
EXECUTE FUNCTION scalius_compat."cdep_categories_product_layout_old_fn"();
--> statement-breakpoint
INSERT INTO scalius_schema_migrations (version, name, source_sha256) VALUES (309, '0309_layouts', '956a35f05c9cb2817fb49861672a8dc622580828db350cf47a445c3f33eaf2cb');
