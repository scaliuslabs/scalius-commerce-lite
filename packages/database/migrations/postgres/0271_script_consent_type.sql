-- See ../0271_script_consent_type.sql.
ALTER TABLE "analytics" ADD COLUMN "consent_type" text CONSTRAINT "analytics_consent_type_check" CHECK ("consent_type" IS NULL OR "consent_type" IN ('necessary', 'analytics', 'marketing'));
--> statement-breakpoint
DROP TRIGGER IF EXISTS "cdep_analytics_upd" ON "analytics";
--> statement-breakpoint
CREATE OR REPLACE FUNCTION scalius_compat."cdep_analytics_upd_fn"()
RETURNS trigger
LANGUAGE plpgsql
AS $trigger_function$
BEGIN
  PERFORM scalius_compat."cache_dep_bump"(ARRAY(SELECT key_list.value AS dep FROM unnest(ARRAY['an', 't:analytics']::text[]) AS key_list(value)));
  RETURN NULL;
END
$trigger_function$;
CREATE CONSTRAINT TRIGGER "cdep_analytics_upd"
AFTER UPDATE ON "analytics"
DEFERRABLE INITIALLY DEFERRED
FOR EACH ROW
WHEN ((OLD."id" IS DISTINCT FROM NEW."id" OR OLD."name" IS DISTINCT FROM NEW."name" OR OLD."type" IS DISTINCT FROM NEW."type" OR OLD."is_active" IS DISTINCT FROM NEW."is_active" OR OLD."use_partytown" IS DISTINCT FROM NEW."use_partytown" OR OLD."config" IS DISTINCT FROM NEW."config" OR OLD."location" IS DISTINCT FROM NEW."location" OR OLD."created_at" IS DISTINCT FROM NEW."created_at" OR OLD."deleted_at" IS DISTINCT FROM NEW."deleted_at" OR OLD."consent_type" IS DISTINCT FROM NEW."consent_type"))
EXECUTE FUNCTION scalius_compat."cdep_analytics_upd_fn"();
--> statement-breakpoint
INSERT INTO scalius_schema_migrations (version, name, source_sha256) VALUES (271, '0271_script_consent_type', '0d759853f8d42d2fc60efe26320535d7ae2b82ed545a15d9aca6b8831dbe03d8');
