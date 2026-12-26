-- See ../0292_order_charges.sql.
CREATE TABLE "order_charges" (
	"order_id" text COLLATE "C" NOT NULL,
	"position" bigint NOT NULL,
	"app_id" text COLLATE "C" NOT NULL,
	"key" text COLLATE "C" NOT NULL,
	"title" text COLLATE "C" NOT NULL,
	"amount_minor" bigint NOT NULL,
	"tax_minor" bigint DEFAULT 0 NOT NULL,
	"taxable" bigint NOT NULL,
	"refund_id" text COLLATE "C",
	PRIMARY KEY("order_id", "position"),
	FOREIGN KEY ("order_id") REFERENCES "orders"("id") ON UPDATE no action ON DELETE cascade DEFERRABLE INITIALLY DEFERRED,
	CONSTRAINT "order_charges_amount_positive" CHECK("order_charges"."amount_minor" > 0),
	CONSTRAINT "order_charges_tax_bounded" CHECK("order_charges"."tax_minor" >= 0),
	CONSTRAINT "order_charges_title_present" CHECK(length(trim("order_charges"."title")) BETWEEN 1 AND 80)
);
--> statement-breakpoint
CREATE UNIQUE INDEX "order_charges_key_unique" ON "order_charges" ("order_id","app_id","key");
--> statement-breakpoint
ALTER TABLE "analytics_order_facts" ADD "charge_sum" bigint DEFAULT 0 NOT NULL;
--> statement-breakpoint
ALTER TABLE "analytics_order_facts" ADD "charge_tax_sum" bigint DEFAULT 0 NOT NULL;
--> statement-breakpoint
ALTER TABLE "analytics_sales_buckets" ADD "charges" bigint DEFAULT 0 NOT NULL;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION scalius_compat."analytics_charges_insert_fn"()
RETURNS trigger
LANGUAGE plpgsql
AS $trigger_function$
BEGIN
  UPDATE analytics_order_facts SET charge_sum = charge_sum + NEW.amount_minor, charge_tax_sum = charge_tax_sum + NEW.tax_minor WHERE order_id = NEW.order_id;
  RETURN NEW;
END
$trigger_function$;
CREATE TRIGGER "analytics_charges_insert"
AFTER INSERT ON "order_charges"
FOR EACH ROW EXECUTE FUNCTION scalius_compat."analytics_charges_insert_fn"();
--> statement-breakpoint
CREATE OR REPLACE FUNCTION scalius_compat."analytics_charges_update_fn"()
RETURNS trigger
LANGUAGE plpgsql
AS $trigger_function$
BEGIN
  IF NOT coalesce((OLD.amount_minor IS DISTINCT FROM NEW.amount_minor OR OLD.tax_minor IS DISTINCT FROM NEW.tax_minor), false) THEN
    RETURN NEW;
  END IF;
  UPDATE analytics_order_facts SET charge_sum = charge_sum - OLD.amount_minor + NEW.amount_minor, charge_tax_sum = charge_tax_sum - OLD.tax_minor + NEW.tax_minor WHERE order_id = NEW.order_id;
  RETURN NEW;
END
$trigger_function$;
CREATE TRIGGER "analytics_charges_update"
AFTER UPDATE OF "amount_minor", "tax_minor" ON "order_charges"
FOR EACH ROW EXECUTE FUNCTION scalius_compat."analytics_charges_update_fn"();
--> statement-breakpoint
CREATE OR REPLACE FUNCTION scalius_compat."analytics_charges_delete_fn"()
RETURNS trigger
LANGUAGE plpgsql
AS $trigger_function$
BEGIN
  UPDATE analytics_order_facts SET charge_sum = charge_sum - OLD.amount_minor, charge_tax_sum = charge_tax_sum - OLD.tax_minor WHERE order_id = OLD.order_id;
  RETURN OLD;
END
$trigger_function$;
CREATE TRIGGER "analytics_charges_delete"
AFTER DELETE ON "order_charges"
FOR EACH ROW EXECUTE FUNCTION scalius_compat."analytics_charges_delete_fn"();
--> statement-breakpoint
INSERT INTO scalius_schema_migrations (version, name, source_sha256) VALUES (292, '0292_order_charges', '3e1a909af09a00c2dd1ff947d50d231f4416e35b08755f30fff2cae04b420c3d');
