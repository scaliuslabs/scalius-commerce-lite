-- See ../0309_order_editing.sql.
CREATE TABLE "order_discount_reductions" (
	"id" text COLLATE "C" PRIMARY KEY NOT NULL,
	"order_id" text COLLATE "C" NOT NULL,
	"amendment_id" text COLLATE "C" NOT NULL,
	"source_id" text COLLATE "C" NOT NULL,
	"order_item_id" text COLLATE "C",
	"amount_minor" bigint NOT NULL,
	"created_at" bigint DEFAULT (cast(strftime('%s','now') as bigint)) NOT NULL,
	FOREIGN KEY ("order_id") REFERENCES "orders"("id") ON UPDATE no action ON DELETE restrict DEFERRABLE INITIALLY DEFERRED,
	FOREIGN KEY ("amendment_id") REFERENCES "order_amendments"("id") ON UPDATE no action ON DELETE restrict DEFERRABLE INITIALLY DEFERRED,
	CONSTRAINT "order_discount_reductions_amount_positive" CHECK("order_discount_reductions"."amount_minor" > 0)
);
--> statement-breakpoint
CREATE INDEX "order_discount_reductions_order_idx" ON "order_discount_reductions" ("order_id","source_id");
--> statement-breakpoint
CREATE INDEX "order_discount_reductions_amendment_idx" ON "order_discount_reductions" ("amendment_id");
--> statement-breakpoint
ALTER TABLE "order_discount_allocations" DROP CONSTRAINT "order_discount_allocations_order_item_id_fkey";
--> statement-breakpoint
CREATE OR REPLACE FUNCTION scalius_compat."order_fulfillment_lines_delete_blocked_fn"()
RETURNS trigger
LANGUAGE plpgsql
AS $trigger_function$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM "order_fulfillments" AS called_off WHERE called_off."id" = OLD."fulfillment_id" AND called_off."status" = 'voided') THEN
    RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'fulfilment lines are immutable';
  END IF;
  RETURN OLD;
END
$trigger_function$;
--> statement-breakpoint
ALTER TABLE "order_refunds" ADD COLUMN "replaced_minor" bigint DEFAULT 0 NOT NULL;
--> statement-breakpoint
ALTER TABLE "payment_plans" ADD COLUMN "agreed_deposit_minor" bigint;
--> statement-breakpoint
UPDATE "payment_plans" SET "agreed_deposit_minor" = "deposit_amount_minor" WHERE "balance_due_minor" > 0;
--> statement-breakpoint
INSERT INTO scalius_schema_migrations (version, name, source_sha256) VALUES (309, '0309_order_editing', 'bdfcd248dd4d9ddfc35f994ebeb2f6852c47af52ca39dc24a088939f40bd4ea3');