-- See ../0315_photo_ground.sql.
ALTER TABLE "media" ADD COLUMN "ground" text COLLATE "C";
--> statement-breakpoint
ALTER TABLE "media" ADD CONSTRAINT "media_ground_valid" CHECK ("ground" IS NULL OR ("kind" = 'image' AND "ground" IN ('white', 'clear', 'scene')));
--> statement-breakpoint
CREATE INDEX "media_pending_ground_idx" ON "media" ("kind","status","created_at","id") WHERE "media"."variant_width" IS NOT NULL AND "media"."ground" IS NULL;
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
WHEN ((OLD."id" IS DISTINCT FROM NEW."id" OR OLD."filename" IS DISTINCT FROM NEW."filename" OR OLD."kind" IS DISTINCT FROM NEW."kind" OR OLD."object_key" IS DISTINCT FROM NEW."object_key" OR OLD."size" IS DISTINCT FROM NEW."size" OR OLD."mime_type" IS DISTINCT FROM NEW."mime_type" OR OLD."alt_text" IS DISTINCT FROM NEW."alt_text" OR OLD."caption" IS DISTINCT FROM NEW."caption" OR OLD."width" IS DISTINCT FROM NEW."width" OR OLD."height" IS DISTINCT FROM NEW."height" OR OLD."variant_width" IS DISTINCT FROM NEW."variant_width" OR OLD."ground" IS DISTINCT FROM NEW."ground" OR OLD."duration_ms" IS DISTINCT FROM NEW."duration_ms" OR OLD."poster_media_id" IS DISTINCT FROM NEW."poster_media_id" OR OLD."status" IS DISTINCT FROM NEW."status" OR OLD."created_at" IS DISTINCT FROM NEW."created_at" OR OLD."trashed_at" IS DISTINCT FROM NEW."trashed_at" OR OLD."deleted_at" IS DISTINCT FROM NEW."deleted_at"))
EXECUTE FUNCTION scalius_compat."cdep_media_upd_fn"();
--> statement-breakpoint
INSERT INTO scalius_schema_migrations (version, name, source_sha256) VALUES (315, '0315_photo_ground', '6ef9c999bbcf83f418177f9aff6cb7e6fbfd27e40bbf2a94dd1a212b30da0b48');
