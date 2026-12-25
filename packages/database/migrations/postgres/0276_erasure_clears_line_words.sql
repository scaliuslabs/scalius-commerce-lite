-- An erasure may clear the text these two guards freeze: see
-- ../0276_erasure_clears_line_words.sql. The line trigger keeps its name and
-- calls the function replaced below.
CREATE OR REPLACE FUNCTION scalius_compat."order_items_properties_immutable_fn"()
RETURNS trigger
LANGUAGE plpgsql
AS $trigger_function$
BEGIN
  IF NOT coalesce((NEW."properties_price_minor" IS DISTINCT FROM OLD."properties_price_minor"
  OR (NEW."properties" IS DISTINCT FROM OLD."properties"
    AND NOT EXISTS (SELECT 1 FROM "orders" WHERE "id" = OLD."order_id" AND "customer_name" = '[erased]'))), false) THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'order line properties are immutable';
  RETURN NEW;
END
$trigger_function$;
--> statement-breakpoint
DROP TRIGGER "order_return_receipt_lines_update_blocked" ON "order_return_receipt_lines";
--> statement-breakpoint
CREATE OR REPLACE FUNCTION scalius_compat."order_return_receipt_lines_update_blocked_fn"()
RETURNS trigger
LANGUAGE plpgsql
AS $trigger_function$
BEGIN
  IF NEW."notes" IS NULL
    AND (to_jsonb(NEW) - 'notes') = (to_jsonb(OLD) - 'notes') THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'return receipt dispositions are immutable';
  RETURN NEW;
END
$trigger_function$;
--> statement-breakpoint
CREATE TRIGGER "order_return_receipt_lines_update_blocked"
BEFORE UPDATE ON "order_return_receipt_lines"
FOR EACH ROW EXECUTE FUNCTION scalius_compat."order_return_receipt_lines_update_blocked_fn"();
--> statement-breakpoint
CREATE INDEX "notification_outbox_person_idx" ON "notification_outbox" ("subject_id") WHERE "notification_outbox"."subject_type" IN ('customer', 'gift_card');
--> statement-breakpoint
INSERT INTO scalius_schema_migrations (version, name, source_sha256) VALUES (276, '0276_erasure_clears_line_words', 'a3f934568030242fcf0bc5fa08aeeaa590e392df1949b6bc9f03286d567e3676');
