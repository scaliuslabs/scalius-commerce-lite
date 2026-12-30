-- See ../0313_search_app_answers.sql.
CREATE TABLE "search_rankings" (
	"words" text COLLATE "C" NOT NULL,
	"presence" text COLLATE "C" NOT NULL,
	"plugin_id" text COLLATE "C" NOT NULL,
	"provider" text COLLATE "C" NOT NULL,
	"kept_at" bigint NOT NULL,
	"installation_revision" bigint NOT NULL,
	"fresh_until" bigint NOT NULL,
	"expires_at" bigint NOT NULL,
	"failed_by" text COLLATE "C",
	"has_more" bigint DEFAULT 0 NOT NULL,
	"corrected_query" text COLLATE "C",
	"product_ids" text COLLATE "C",
	PRIMARY KEY("words", "presence", "plugin_id", "provider", "kept_at"),
	FOREIGN KEY ("plugin_id") REFERENCES "plugin_installations"("plugin_id") ON UPDATE no action ON DELETE cascade DEFERRABLE INITIALLY DEFERRED,
	CONSTRAINT "search_rankings_provider_length" CHECK(length("search_rankings"."provider") <= 160),
	CONSTRAINT "search_rankings_presence_length" CHECK(length("search_rankings"."presence") <= 40),
	CONSTRAINT "search_rankings_words_length" CHECK(length("search_rankings"."words") BETWEEN 1 AND 120),
	CONSTRAINT "search_rankings_product_ids_array" CHECK("search_rankings"."product_ids" IS NULL OR (json_valid("search_rankings"."product_ids") AND json_type("search_rankings"."product_ids") = 'array' AND length("search_rankings"."product_ids") <= 131072)),
	CONSTRAINT "search_rankings_corrected_length" CHECK("search_rankings"."corrected_query" IS NULL OR length("search_rankings"."corrected_query") BETWEEN 1 AND 120),
	CONSTRAINT "search_rankings_failed_by_shape" CHECK("search_rankings"."failed_by" IS NULL OR length("search_rankings"."failed_by") IN (0, 4)),
	CONSTRAINT "search_rankings_times" CHECK("search_rankings"."fresh_until" <= "search_rankings"."expires_at")
);
--> statement-breakpoint
CREATE INDEX "search_rankings_plugin_idx" ON "search_rankings" ("plugin_id","kept_at");
--> statement-breakpoint
CREATE INDEX "search_rankings_expires_idx" ON "search_rankings" ("expires_at");
--> statement-breakpoint
ALTER TABLE "plugin_registrations" ADD COLUMN "asks_day" bigint;
--> statement-breakpoint
ALTER TABLE "plugin_registrations" ADD COLUMN "asks" bigint DEFAULT 0 NOT NULL;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION scalius_compat."evt_translations_added_fn"()
RETURNS trigger
LANGUAGE plpgsql
AS $trigger_function$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM event_demand WHERE filter IN ('*', 'product.*', 'product.translation_changed')) THEN
    RETURN NULL;
  END IF;
  INSERT INTO "event_outbox" ("id", "topic", "resource_type", "resource_id", "data") VALUES ('evt_' || floor(extract(epoch FROM clock_timestamp()) * 1000)::bigint::text || substr(md5(random()::text || clock_timestamp()::text), 1, 12), 'product.translation_changed', 'product', NEW."resource_id", jsonb_build_object('productId', NEW."resource_id", 'locale', NEW."locale", 'marketId', NEW."market_id")::text);
  RETURN NULL;
END
$trigger_function$;
CREATE TRIGGER "evt_translations_added"
AFTER INSERT ON "translations"
FOR EACH ROW
WHEN (NEW."resource_type" = 'product')
EXECUTE FUNCTION scalius_compat."evt_translations_added_fn"();
--> statement-breakpoint
CREATE OR REPLACE FUNCTION scalius_compat."evt_translations_changed_fn"()
RETURNS trigger
LANGUAGE plpgsql
AS $trigger_function$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM event_demand WHERE filter IN ('*', 'product.*', 'product.translation_changed')) THEN
    RETURN NULL;
  END IF;
  INSERT INTO "event_outbox" ("id", "topic", "resource_type", "resource_id", "data") VALUES ('evt_' || floor(extract(epoch FROM clock_timestamp()) * 1000)::bigint::text || substr(md5(random()::text || clock_timestamp()::text), 1, 12), 'product.translation_changed', 'product', NEW."resource_id", jsonb_build_object('productId', NEW."resource_id", 'locale', NEW."locale", 'marketId', NEW."market_id")::text);
  RETURN NULL;
END
$trigger_function$;
CREATE TRIGGER "evt_translations_changed"
AFTER UPDATE ON "translations"
FOR EACH ROW
WHEN ((NEW."resource_type" = 'product' AND ((OLD."fields" IS DISTINCT FROM NEW."fields") AND OLD."fields"::jsonb IS DISTINCT FROM NEW."fields"::jsonb)))
EXECUTE FUNCTION scalius_compat."evt_translations_changed_fn"();
--> statement-breakpoint
CREATE OR REPLACE FUNCTION scalius_compat."evt_translations_removed_fn"()
RETURNS trigger
LANGUAGE plpgsql
AS $trigger_function$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM event_demand WHERE filter IN ('*', 'product.*', 'product.translation_changed')) THEN
    RETURN NULL;
  END IF;
  INSERT INTO "event_outbox" ("id", "topic", "resource_type", "resource_id", "data") VALUES ('evt_' || floor(extract(epoch FROM clock_timestamp()) * 1000)::bigint::text || substr(md5(random()::text || clock_timestamp()::text), 1, 12), 'product.translation_changed', 'product', OLD."resource_id", jsonb_build_object('productId', OLD."resource_id", 'locale', OLD."locale", 'marketId', OLD."market_id")::text);
  RETURN NULL;
END
$trigger_function$;
CREATE TRIGGER "evt_translations_removed"
AFTER DELETE ON "translations"
FOR EACH ROW
WHEN (OLD."resource_type" = 'product')
EXECUTE FUNCTION scalius_compat."evt_translations_removed_fn"();
--> statement-breakpoint
INSERT INTO scalius_schema_migrations (version, name, source_sha256) VALUES (313, '0313_search_app_answers', '1712d4b6040966ff786743582b63a9adfa317c48f8ea8c71f54c42c3ba3cef9c');
