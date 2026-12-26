-- What an app's records add up to, kept with every write: each record says what it adds (`totals_json`), and three triggers
-- move `object_totals` by the difference, whoever writes the record; a row no record is behind goes. A deleted type takes
-- both along by its cascade, so its records then move nothing. `object_types.build_json` says what the maintenance drain still
-- fills; a public type's filtered reads leave such an index out, so its trigger sees the column.
-- `object_types.slots_json` names each index column by the index it holds; the types there are hold theirs in the declared places.
-- rewrites object_types: one row a type, at most 100 a store
CREATE TABLE "object_totals" (
	"type_id" text COLLATE "C" NOT NULL,
	"total" text COLLATE "C" NOT NULL,
	"key" text COLLATE "C" NOT NULL,
	"by_json" text COLLATE "C" NOT NULL,
	"n" bigint NOT NULL,
	"s1" bigint NOT NULL,
	"s2" bigint NOT NULL,
	"s3" bigint NOT NULL,
	"s4" bigint NOT NULL,
	PRIMARY KEY("type_id", "total", "key"),
	FOREIGN KEY ("type_id") REFERENCES "object_types"("id") ON UPDATE no action ON DELETE cascade DEFERRABLE INITIALLY DEFERRED,
	CONSTRAINT "object_totals_s1_exact" CHECK("object_totals"."s1" BETWEEN -9000000000000000000 AND 9000000000000000000),
	CONSTRAINT "object_totals_s2_exact" CHECK("object_totals"."s2" BETWEEN -9000000000000000000 AND 9000000000000000000),
	CONSTRAINT "object_totals_s3_exact" CHECK("object_totals"."s3" BETWEEN -9000000000000000000 AND 9000000000000000000),
	CONSTRAINT "object_totals_s4_exact" CHECK("object_totals"."s4" BETWEEN -9000000000000000000 AND 9000000000000000000)
);
--> statement-breakpoint
ALTER TABLE "object_records" ADD "totals_json" text COLLATE "C";
--> statement-breakpoint
ALTER TABLE "object_types" ADD "totals_json" text COLLATE "C";
--> statement-breakpoint
ALTER TABLE "object_types" ADD "build_json" text COLLATE "C";
--> statement-breakpoint
ALTER TABLE "object_types" ADD "slots_json" text COLLATE "C" DEFAULT '{}' NOT NULL;
--> statement-breakpoint
CREATE INDEX "object_types_building" ON "object_types" ("id") WHERE "object_types"."build_json" IS NOT NULL;
--> statement-breakpoint
UPDATE "object_types" SET "slots_json" = '{' || (SELECT string_agg(held.slot, ',' ORDER BY held.place) FROM (SELECT 0 + entry.at AS place, '"k' || entry.at || '":"' || CASE WHEN jsonb_typeof(entry.value) = 'array' THEN (SELECT string_agg(part.value, '+' ORDER BY part.at) FROM jsonb_array_elements_text(entry.value) WITH ORDINALITY AS part(value, at)) ELSE entry.value #>> '{}' END || '"' AS slot FROM jsonb_array_elements("object_types"."indexes_json"::jsonb) WITH ORDINALITY AS entry(value, at) UNION ALL SELECT 10 + entry.at AS place, '"u' || entry.at || '":"' || CASE WHEN jsonb_typeof(entry.value) = 'array' THEN (SELECT string_agg(part.value, '+' ORDER BY part.at) FROM jsonb_array_elements_text(entry.value) WITH ORDINALITY AS part(value, at)) ELSE entry.value #>> '{}' END || '"' AS slot FROM jsonb_array_elements("object_types"."unique_json"::jsonb) WITH ORDINALITY AS entry(value, at)) AS held) || '}'
WHERE "indexes_json" <> '[]' OR "unique_json" <> '[]';
--> statement-breakpoint
CREATE OR REPLACE FUNCTION scalius_compat."object_records_totals_insert_fn"()
RETURNS trigger
LANGUAGE plpgsql
AS $trigger_function$
BEGIN
  IF NOT coalesce((NEW."totals_json" IS NOT NULL), false) THEN
    RETURN NEW;
  END IF;
  INSERT INTO "object_totals" ("type_id", "total", "key", "by_json", "n", "s1", "s2", "s3", "s4")
  SELECT NEW."type_id", amounts.total, amounts.key, amounts.by_json, amounts.n, amounts.s1, amounts.s2, amounts.s3, amounts.s4 FROM (
    SELECT json_extract(entry.value, '$.t') AS total, json_extract(entry.value, '$.k') AS key, json_extract(entry.value, '$.by') AS by_json, 1 AS n, CAST(json_extract(entry.value, '$.s1') AS bigint) AS s1, CAST(json_extract(entry.value, '$.s2') AS bigint) AS s2, CAST(json_extract(entry.value, '$.s3') AS bigint) AS s3, CAST(json_extract(entry.value, '$.s4') AS bigint) AS s4
    FROM json_each(NEW."totals_json") AS entry
  ) AS amounts WHERE 1 = 1
  ON CONFLICT ("type_id", "total", "key") DO UPDATE SET "n" = "object_totals"."n" + excluded."n", "s1" = "object_totals"."s1" + excluded."s1", "s2" = "object_totals"."s2" + excluded."s2", "s3" = "object_totals"."s3" + excluded."s3", "s4" = "object_totals"."s4" + excluded."s4";
  RETURN NEW;
END
$trigger_function$;
CREATE TRIGGER "object_records_totals_insert"
AFTER INSERT ON "object_records"
FOR EACH ROW EXECUTE FUNCTION scalius_compat."object_records_totals_insert_fn"();
--> statement-breakpoint
CREATE OR REPLACE FUNCTION scalius_compat."object_records_totals_update_fn"()
RETURNS trigger
LANGUAGE plpgsql
AS $trigger_function$
BEGIN
  IF NOT coalesce((OLD."totals_json" IS DISTINCT FROM NEW."totals_json"), false) THEN
    RETURN NEW;
  END IF;
  INSERT INTO "object_totals" ("type_id", "total", "key", "by_json", "n", "s1", "s2", "s3", "s4")
  SELECT NEW."type_id", amounts.total, amounts.key, min(amounts.by_json), sum(amounts.n), sum(amounts.s1), sum(amounts.s2), sum(amounts.s3), sum(amounts.s4) FROM (
    SELECT json_extract(entry.value, '$.t') AS total, json_extract(entry.value, '$.k') AS key, json_extract(entry.value, '$.by') AS by_json, -1 AS n, -CAST(json_extract(entry.value, '$.s1') AS bigint) AS s1, -CAST(json_extract(entry.value, '$.s2') AS bigint) AS s2, -CAST(json_extract(entry.value, '$.s3') AS bigint) AS s3, -CAST(json_extract(entry.value, '$.s4') AS bigint) AS s4
    FROM json_each(coalesce(OLD."totals_json", '[]')) AS entry
    UNION ALL SELECT json_extract(entry.value, '$.t') AS total, json_extract(entry.value, '$.k') AS key, json_extract(entry.value, '$.by') AS by_json, 1 AS n, CAST(json_extract(entry.value, '$.s1') AS bigint) AS s1, CAST(json_extract(entry.value, '$.s2') AS bigint) AS s2, CAST(json_extract(entry.value, '$.s3') AS bigint) AS s3, CAST(json_extract(entry.value, '$.s4') AS bigint) AS s4
    FROM json_each(coalesce(NEW."totals_json", '[]')) AS entry
  ) AS amounts
  GROUP BY amounts.total, amounts.key
  HAVING sum(amounts.n) <> 0 OR sum(amounts.s1) <> 0 OR sum(amounts.s2) <> 0 OR sum(amounts.s3) <> 0 OR sum(amounts.s4) <> 0
  ON CONFLICT ("type_id", "total", "key") DO UPDATE SET "n" = "object_totals"."n" + excluded."n", "s1" = "object_totals"."s1" + excluded."s1", "s2" = "object_totals"."s2" + excluded."s2", "s3" = "object_totals"."s3" + excluded."s3", "s4" = "object_totals"."s4" + excluded."s4";
  RETURN NEW;
END
$trigger_function$;
CREATE TRIGGER "object_records_totals_update"
AFTER UPDATE OF "totals_json" ON "object_records"
FOR EACH ROW EXECUTE FUNCTION scalius_compat."object_records_totals_update_fn"();
--> statement-breakpoint
CREATE OR REPLACE FUNCTION scalius_compat."object_records_totals_delete_fn"()
RETURNS trigger
LANGUAGE plpgsql
AS $trigger_function$
BEGIN
  IF NOT coalesce((OLD."totals_json" IS NOT NULL AND EXISTS (SELECT 1 FROM "object_types" WHERE "id" = OLD."type_id")), false) THEN
    RETURN OLD;
  END IF;
  INSERT INTO "object_totals" ("type_id", "total", "key", "by_json", "n", "s1", "s2", "s3", "s4")
  SELECT OLD."type_id", amounts.total, amounts.key, amounts.by_json, amounts.n, amounts.s1, amounts.s2, amounts.s3, amounts.s4 FROM (
    SELECT json_extract(entry.value, '$.t') AS total, json_extract(entry.value, '$.k') AS key, json_extract(entry.value, '$.by') AS by_json, -1 AS n, -CAST(json_extract(entry.value, '$.s1') AS bigint) AS s1, -CAST(json_extract(entry.value, '$.s2') AS bigint) AS s2, -CAST(json_extract(entry.value, '$.s3') AS bigint) AS s3, -CAST(json_extract(entry.value, '$.s4') AS bigint) AS s4
    FROM json_each(OLD."totals_json") AS entry
  ) AS amounts WHERE 1 = 1
  ON CONFLICT ("type_id", "total", "key") DO UPDATE SET "n" = "object_totals"."n" + excluded."n", "s1" = "object_totals"."s1" + excluded."s1", "s2" = "object_totals"."s2" + excluded."s2", "s3" = "object_totals"."s3" + excluded."s3", "s4" = "object_totals"."s4" + excluded."s4";
  RETURN OLD;
END
$trigger_function$;
CREATE TRIGGER "object_records_totals_delete"
AFTER DELETE ON "object_records"
FOR EACH ROW EXECUTE FUNCTION scalius_compat."object_records_totals_delete_fn"();
--> statement-breakpoint
CREATE OR REPLACE FUNCTION scalius_compat."object_totals_empty_fn"()
RETURNS trigger
LANGUAGE plpgsql
AS $trigger_function$
BEGIN
  IF NOT coalesce((NEW."n" = 0), false) THEN
    RETURN NEW;
  END IF;
  DELETE FROM "object_totals" WHERE "type_id" = NEW."type_id" AND "total" = NEW."total" AND "key" = NEW."key";
  RETURN NEW;
END
$trigger_function$;
CREATE TRIGGER "object_totals_empty"
AFTER UPDATE OF "n" ON "object_totals"
FOR EACH ROW EXECUTE FUNCTION scalius_compat."object_totals_empty_fn"();
--> statement-breakpoint
DROP TRIGGER "cdep_object_types_upd" ON "object_types";
--> statement-breakpoint
CREATE OR REPLACE FUNCTION scalius_compat."cdep_object_types_upd_fn"()
RETURNS trigger
LANGUAGE plpgsql
AS $trigger_function$
BEGIN
  PERFORM scalius_compat."cache_dep_bump"(ARRAY(SELECT key_list.value AS dep FROM unnest(ARRAY['obj:' || NEW."id", 'obj:' || NEW."id" || ':type', 't:object_types']::text[]) AS key_list(value)));
  RETURN NULL;
END
$trigger_function$;
CREATE CONSTRAINT TRIGGER "cdep_object_types_upd"
AFTER UPDATE ON "object_types"
DEFERRABLE INITIALLY DEFERRED
FOR EACH ROW
WHEN ((OLD."id" IS DISTINCT FROM NEW."id" OR OLD."namespace" IS DISTINCT FROM NEW."namespace" OR OLD."type" IS DISTINCT FROM NEW."type" OR OLD."name" IS DISTINCT FROM NEW."name" OR OLD."description" IS DISTINCT FROM NEW."description" OR OLD."fields_json" IS DISTINCT FROM NEW."fields_json" OR OLD."indexes_json" IS DISTINCT FROM NEW."indexes_json" OR OLD."display_field" IS DISTINCT FROM NEW."display_field" OR OLD."storefront" IS DISTINCT FROM NEW."storefront" OR OLD."handle" IS DISTINCT FROM NEW."handle" OR OLD."slots_json" IS DISTINCT FROM NEW."slots_json" OR OLD."build_json" IS DISTINCT FROM NEW."build_json") AND NEW."storefront" = 1)
EXECUTE FUNCTION scalius_compat."cdep_object_types_upd_fn"();
--> statement-breakpoint
INSERT INTO scalius_schema_migrations (version, name, source_sha256) VALUES (288, '0288_app_totals', '87f854b8396b152d83c04bee37565b2c5f43738329c1222f9afae93fd0cb26e8');
