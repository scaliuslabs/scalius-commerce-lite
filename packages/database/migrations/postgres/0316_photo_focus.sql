-- See ../0316_photo_focus.sql.
ALTER TABLE "media" ADD COLUMN "focus_x" bigint;
--> statement-breakpoint
ALTER TABLE "media" ADD COLUMN "focus_y" bigint;
--> statement-breakpoint
ALTER TABLE "media" ADD COLUMN "focus_set" bigint DEFAULT 0 NOT NULL;
--> statement-breakpoint
ALTER TABLE "media" ADD CONSTRAINT "media_focus_valid" CHECK (("focus_x" IS NULL AND "focus_y" IS NULL AND "focus_set" = 0) OR ("kind" = 'image' AND "focus_x" IS NOT NULL AND "focus_y" IS NOT NULL AND "focus_x" BETWEEN 0 AND 100 AND "focus_y" BETWEEN 0 AND 100 AND "focus_set" IN (0, 1)));
--> statement-breakpoint
DROP INDEX "media_pending_ground_idx";
--> statement-breakpoint
CREATE INDEX "media_pending_measure_idx" ON "media" ("kind","status","created_at","id") WHERE "media"."variant_width" IS NOT NULL AND ("media"."ground" IS NULL OR "media"."focus_x" IS NULL);
--> statement-breakpoint
DROP TRIGGER IF EXISTS "cdep_media_upd" ON "media";
--> statement-breakpoint
CREATE OR REPLACE FUNCTION scalius_compat."cdep_media_upd_fn"()
RETURNS trigger
LANGUAGE plpgsql
AS $trigger_function$
BEGIN
  PERFORM scalius_compat."cache_dep_bump"(ARRAY(SELECT key_list.value AS dep FROM unnest(ARRAY['m:' || NEW."id", 't:media']::text[]) AS key_list(value)));
  RETURN NULL;
END
$trigger_function$;
CREATE CONSTRAINT TRIGGER "cdep_media_upd"
AFTER UPDATE ON "media"
DEFERRABLE INITIALLY DEFERRED
FOR EACH ROW
WHEN ((OLD."id" IS DISTINCT FROM NEW."id" OR OLD."filename" IS DISTINCT FROM NEW."filename" OR OLD."kind" IS DISTINCT FROM NEW."kind" OR OLD."object_key" IS DISTINCT FROM NEW."object_key" OR OLD."size" IS DISTINCT FROM NEW."size" OR OLD."mime_type" IS DISTINCT FROM NEW."mime_type" OR OLD."alt_text" IS DISTINCT FROM NEW."alt_text" OR OLD."caption" IS DISTINCT FROM NEW."caption" OR OLD."width" IS DISTINCT FROM NEW."width" OR OLD."height" IS DISTINCT FROM NEW."height" OR OLD."variant_width" IS DISTINCT FROM NEW."variant_width" OR OLD."ground" IS DISTINCT FROM NEW."ground" OR OLD."focus_x" IS DISTINCT FROM NEW."focus_x" OR OLD."focus_y" IS DISTINCT FROM NEW."focus_y" OR OLD."duration_ms" IS DISTINCT FROM NEW."duration_ms" OR OLD."poster_media_id" IS DISTINCT FROM NEW."poster_media_id" OR OLD."status" IS DISTINCT FROM NEW."status" OR OLD."created_at" IS DISTINCT FROM NEW."created_at" OR OLD."trashed_at" IS DISTINCT FROM NEW."trashed_at" OR OLD."deleted_at" IS DISTINCT FROM NEW."deleted_at"))
EXECUTE FUNCTION scalius_compat."cdep_media_upd_fn"();
--> statement-breakpoint
INSERT INTO scalius_schema_migrations (version, name, source_sha256) VALUES (316, '0316_photo_focus', 'ed55a0dd1b99eed1c106ce6aea7c254b3faad7343b4bd3a7ef9f6118293299b4');
