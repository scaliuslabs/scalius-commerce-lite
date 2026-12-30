-- See ../0312_page_uploads.sql.
ALTER TABLE "buyer_uploads" ADD COLUMN "customer_id" text COLLATE "C";
--> statement-breakpoint
ALTER TABLE "buyer_uploads" ADD COLUMN "expires_at" bigint;
--> statement-breakpoint
ALTER TABLE "buyer_uploads" ADD COLUMN "stored_at" bigint;
--> statement-breakpoint
UPDATE "buyer_uploads" SET "expires_at" = "created_at" + 259200, "stored_at" = "created_at";
--> statement-breakpoint
ALTER TABLE "buyer_uploads" ALTER COLUMN "expires_at" SET NOT NULL;
--> statement-breakpoint
ALTER TABLE "buyer_uploads" DROP CONSTRAINT "buyer_uploads_target_check";
--> statement-breakpoint
ALTER TABLE "buyer_uploads" ADD CONSTRAINT "buyer_uploads_target_check" CHECK("buyer_uploads"."target" IN ('line', 'attribute', 'admin', 'page'));
--> statement-breakpoint
ALTER TABLE "buyer_uploads" DROP CONSTRAINT "buyer_uploads_target_product";
--> statement-breakpoint
ALTER TABLE "buyer_uploads" ADD CONSTRAINT "buyer_uploads_target_product" CHECK(("buyer_uploads"."target" = 'line' AND "buyer_uploads"."product_id" IS NOT NULL) OR ("buyer_uploads"."target" IN ('attribute', 'admin', 'page') AND "buyer_uploads"."product_id" IS NULL));
--> statement-breakpoint
ALTER TABLE "buyer_uploads" DROP CONSTRAINT "buyer_uploads_attach_shape";
--> statement-breakpoint
ALTER TABLE "buyer_uploads" ADD CONSTRAINT "buyer_uploads_attach_shape" CHECK(("buyer_uploads"."attached_at" IS NULL AND "buyer_uploads"."order_item_id" IS NULL AND ("buyer_uploads"."order_id" IS NULL OR "buyer_uploads"."target" = 'page')) OR ("buyer_uploads"."attached_at" IS NOT NULL AND "buyer_uploads"."stored_at" IS NOT NULL AND "buyer_uploads"."order_id" IS NOT NULL AND "buyer_uploads"."target" IN ('line', 'attribute') AND ("buyer_uploads"."target" = 'line') = ("buyer_uploads"."order_item_id" IS NOT NULL)));
--> statement-breakpoint
ALTER TABLE "buyer_uploads" ADD CONSTRAINT "buyer_uploads_page_person" CHECK(("buyer_uploads"."target" = 'page' AND ("buyer_uploads"."customer_id" IS NOT NULL OR "buyer_uploads"."order_id" IS NOT NULL)) OR ("buyer_uploads"."target" <> 'page' AND "buyer_uploads"."customer_id" IS NULL));
--> statement-breakpoint
DROP INDEX "buyer_uploads_orphan_idx";
--> statement-breakpoint
DROP INDEX "buyer_uploads_uploader_idx";
--> statement-breakpoint
CREATE INDEX "buyer_uploads_orphan_idx" ON "buyer_uploads" ("expires_at") WHERE "buyer_uploads"."attached_at" IS NULL;
--> statement-breakpoint
CREATE INDEX "buyer_uploads_uploader_idx" ON "buyer_uploads" ("uploader_key","expires_at","size_bytes") WHERE "buyer_uploads"."attached_at" IS NULL;
--> statement-breakpoint
CREATE INDEX "buyer_uploads_page_idx" ON "buyer_uploads" ("app_id","expires_at","size_bytes","customer_id") WHERE "buyer_uploads"."target" = 'page';
--> statement-breakpoint
CREATE INDEX "buyer_uploads_customer_idx" ON "buyer_uploads" ("customer_id") WHERE "buyer_uploads"."customer_id" IS NOT NULL;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION scalius_compat."buyer_uploads_identity_guard_fn"()
RETURNS trigger
LANGUAGE plpgsql
AS $trigger_function$
BEGIN
  IF NOT coalesce((NEW."id" IS DISTINCT FROM OLD."id"
  OR NEW."app_id" IS DISTINCT FROM OLD."app_id"
  OR NEW."field_key" IS DISTINCT FROM OLD."field_key"
  OR NEW."target" IS DISTINCT FROM OLD."target"
  OR NEW."product_id" IS DISTINCT FROM OLD."product_id"
  OR NEW."r2_key" IS DISTINCT FROM OLD."r2_key"
  OR NEW."media_type" IS DISTINCT FROM OLD."media_type"
  OR NEW."size_bytes" IS DISTINCT FROM OLD."size_bytes"
  OR NEW."filename" IS DISTINCT FROM OLD."filename"
  OR NEW."sha256" IS DISTINCT FROM OLD."sha256"
  OR NEW."uploader_key" IS DISTINCT FROM OLD."uploader_key"
  OR NEW."created_at" IS DISTINCT FROM OLD."created_at"
  OR NEW."customer_id" IS DISTINCT FROM OLD."customer_id"
  OR (OLD."stored_at" IS NOT NULL AND (NEW."stored_at" IS DISTINCT FROM OLD."stored_at" OR NEW."expires_at" > OLD."expires_at"))
  OR (OLD."target" = 'page' AND NEW."order_id" IS DISTINCT FROM OLD."order_id")
  OR (OLD."order_id" IS NOT NULL AND (
    NEW."order_id" IS DISTINCT FROM OLD."order_id"
    OR NEW."order_item_id" IS DISTINCT FROM OLD."order_item_id"
    OR NEW."attached_at" IS DISTINCT FROM OLD."attached_at"
  ))
  OR (OLD."order_id" IS NULL AND NEW."order_id" IS NOT NULL AND (
    NOT EXISTS (SELECT 1 FROM "orders" WHERE "orders"."id" = NEW."order_id")
    OR (NEW."order_item_id" IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM "order_items" WHERE "order_items"."id" = NEW."order_item_id" AND "order_items"."order_id" = NEW."order_id"
    ))
  ))), false) THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'buyer_upload_immutable';
  RETURN NEW;
END
$trigger_function$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION scalius_compat."buyer_uploads_erased_owner_blocked_fn"()
RETURNS trigger
LANGUAGE plpgsql
AS $trigger_function$
BEGIN
  IF coalesce((NEW.target = 'page'), false) THEN
    UPDATE customers SET updated_at = updated_at WHERE id = NEW.customer_id OR id IN (SELECT customer_id FROM orders WHERE id = NEW.order_id UNION SELECT account_owner_customer_id FROM orders WHERE id = NEW.order_id);
  END IF;
  IF NOT coalesce((NEW."target" = 'page' AND (
  (NEW."customer_id" IS NOT NULL AND NOT EXISTS (SELECT 1 FROM "customers" WHERE "customers"."id" = NEW."customer_id"))
  OR EXISTS (SELECT 1 FROM "customers" WHERE "customers"."erased_at" IS NOT NULL AND ("customers"."id" = NEW."customer_id" OR "customers"."id" IN (
    SELECT "orders"."customer_id" FROM "orders" WHERE "orders"."id" = NEW."order_id"
    UNION SELECT "orders"."account_owner_customer_id" FROM "orders" WHERE "orders"."id" = NEW."order_id"
  )))
)), false) THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'CUSTOMER_ERASED';
  RETURN NEW;
END
$trigger_function$;
CREATE TRIGGER "buyer_uploads_erased_owner_blocked"
BEFORE INSERT ON "buyer_uploads"
FOR EACH ROW EXECUTE FUNCTION scalius_compat."buyer_uploads_erased_owner_blocked_fn"();
--> statement-breakpoint
CREATE OR REPLACE FUNCTION scalius_compat."buyer_uploads_ended_blocked_fn"()
RETURNS trigger
LANGUAGE plpgsql
AS $trigger_function$
BEGIN
  IF NOT coalesce((OLD."attached_at" IS NULL AND NEW."attached_at" IS NOT NULL AND (OLD."stored_at" IS NULL OR OLD."expires_at" <= unixepoch())), false) THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'BUYER_UPLOAD_UNAVAILABLE';
  RETURN NEW;
END
$trigger_function$;
CREATE TRIGGER "buyer_uploads_ended_blocked"
BEFORE UPDATE OF "attached_at" ON "buyer_uploads"
FOR EACH ROW EXECUTE FUNCTION scalius_compat."buyer_uploads_ended_blocked_fn"();
--> statement-breakpoint
INSERT INTO scalius_schema_migrations (version, name, source_sha256) VALUES (312, '0312_page_uploads', '6f5a26cb7f88aaafb6560c0e45861f4b97a2d79d46a9d44c35eebeb3dee84071');
