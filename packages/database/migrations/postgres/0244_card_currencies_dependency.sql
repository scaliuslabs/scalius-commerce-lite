-- Whether a live gift card can pay here also depends on the currencies the
-- markets sell in. The key gc now advances when a market gets, changes or
-- loses a currency of its own (generated from packages/shared/src/cache-deps.ts),
-- so a page that offers the gift card field no longer depends on every market:
-- a rename or a draft market's country leaves it valid. Triggers only.
CREATE OR REPLACE FUNCTION scalius_compat."cdep_markets_card_currency_ins_fn"()
RETURNS trigger
LANGUAGE plpgsql
AS $trigger_function$
BEGIN
  IF NOT coalesce((EXISTS (SELECT 1 WHERE NEW.currency_code IS NOT NULL)), false) THEN
    RETURN NULL;
  END IF;
  PERFORM scalius_compat."cache_dep_bump"(ARRAY(SELECT key_list.value AS dep FROM unnest(ARRAY['gc', 't:markets']::text[]) AS key_list(value)));
  RETURN NULL;
END
$trigger_function$;
CREATE CONSTRAINT TRIGGER "cdep_markets_card_currency_ins"
AFTER INSERT ON "markets"
DEFERRABLE INITIALLY DEFERRED
FOR EACH ROW
EXECUTE FUNCTION scalius_compat."cdep_markets_card_currency_ins_fn"();
--> statement-breakpoint
CREATE OR REPLACE FUNCTION scalius_compat."cdep_markets_card_currency_del_fn"()
RETURNS trigger
LANGUAGE plpgsql
AS $trigger_function$
BEGIN
  IF NOT coalesce((EXISTS (SELECT 1 WHERE OLD.currency_code IS NOT NULL)), false) THEN
    RETURN NULL;
  END IF;
  PERFORM scalius_compat."cache_dep_bump"(ARRAY(SELECT key_list.value AS dep FROM unnest(ARRAY['gc', 't:markets']::text[]) AS key_list(value)));
  RETURN NULL;
END
$trigger_function$;
CREATE CONSTRAINT TRIGGER "cdep_markets_card_currency_del"
AFTER DELETE ON "markets"
DEFERRABLE INITIALLY DEFERRED
FOR EACH ROW
EXECUTE FUNCTION scalius_compat."cdep_markets_card_currency_del_fn"();
--> statement-breakpoint
CREATE OR REPLACE FUNCTION scalius_compat."cdep_markets_card_currency_upd_fn"()
RETURNS trigger
LANGUAGE plpgsql
AS $trigger_function$
BEGIN
  PERFORM scalius_compat."cache_dep_bump"(ARRAY(SELECT key_list.value AS dep FROM unnest(ARRAY['gc', 't:markets']::text[]) AS key_list(value)));
  RETURN NULL;
END
$trigger_function$;
CREATE CONSTRAINT TRIGGER "cdep_markets_card_currency_upd"
AFTER UPDATE ON "markets"
DEFERRABLE INITIALLY DEFERRED
FOR EACH ROW
WHEN ((OLD."currency_code" IS DISTINCT FROM NEW."currency_code"))
EXECUTE FUNCTION scalius_compat."cdep_markets_card_currency_upd_fn"();
--> statement-breakpoint
INSERT INTO scalius_schema_migrations (version, name, source_sha256) VALUES (244, '0244_card_currencies_dependency', '25fb69779b569f6a7ea13a55a4bbd41158154a01e591d06b0f43a71e802eedc7');
