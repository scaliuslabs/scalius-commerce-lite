ALTER TABLE "tax_rates" ADD "rate_bps_hundredths" bigint DEFAULT 0 NOT NULL;
--> statement-breakpoint
DROP TRIGGER IF EXISTS "cdep_tax_rates_upd" ON "tax_rates";
--> statement-breakpoint
CREATE OR REPLACE FUNCTION scalius_compat."cdep_tax_rates_upd_fn"()
RETURNS trigger
LANGUAGE plpgsql
AS $trigger_function$
BEGIN
  PERFORM scalius_compat."cache_dep_bump"(ARRAY(SELECT key_list.value AS dep FROM unnest(ARRAY['tax', 't:tax_rates']::text[]) AS key_list(value)));
  RETURN NULL;
END
$trigger_function$;
CREATE CONSTRAINT TRIGGER "cdep_tax_rates_upd"
AFTER UPDATE ON "tax_rates"
DEFERRABLE INITIALLY DEFERRED
FOR EACH ROW
WHEN ((OLD."id" IS DISTINCT FROM NEW."id" OR OLD."tax_class_id" IS DISTINCT FROM NEW."tax_class_id" OR OLD."tax_region_id" IS DISTINCT FROM NEW."tax_region_id" OR OLD."name" IS DISTINCT FROM NEW."name" OR OLD."rate_bps" IS DISTINCT FROM NEW."rate_bps" OR OLD."rate_bps_hundredths" IS DISTINCT FROM NEW."rate_bps_hundredths" OR OLD."priority" IS DISTINCT FROM NEW."priority" OR OLD."is_compound" IS DISTINCT FROM NEW."is_compound" OR OLD."combinable" IS DISTINCT FROM NEW."combinable" OR OLD."is_active" IS DISTINCT FROM NEW."is_active" OR OLD."created_at" IS DISTINCT FROM NEW."created_at"))
EXECUTE FUNCTION scalius_compat."cdep_tax_rates_upd_fn"();
--> statement-breakpoint
INSERT INTO scalius_schema_migrations (version, name, source_sha256) VALUES (246, '0246_tax_rate_decimals', '51b69c8425d06d46cebf8cb9bf73acabc86db37276774078e499f18779aa1932');
