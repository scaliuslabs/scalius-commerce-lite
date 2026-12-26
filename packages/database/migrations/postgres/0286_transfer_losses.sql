-- See ../0286_transfer_losses.sql. PostgreSQL alters the constraint in place.
ALTER TABLE "inventory_transfer_movements" ADD COLUMN "unit_cost_minor" bigint;
--> statement-breakpoint
ALTER TABLE "inventory_transfer_movements" DROP CONSTRAINT "inventory_transfer_movements_kind_check";
--> statement-breakpoint
ALTER TABLE "inventory_transfer_movements" ADD CONSTRAINT "inventory_transfer_movements_kind_check" CHECK("inventory_transfer_movements"."kind" IN ('ship', 'receive', 'return', 'lose'));
--> statement-breakpoint
ALTER TABLE "inventory_transfer_movements" ADD CONSTRAINT "inventory_transfer_movements_cost_of_a_loss" CHECK("inventory_transfer_movements"."unit_cost_minor" IS NULL OR ("inventory_transfer_movements"."unit_cost_minor" >= 0 AND "inventory_transfer_movements"."kind" = 'lose'));
--> statement-breakpoint
CREATE OR REPLACE FUNCTION scalius_compat."inventory_movements_ledger_v2_insert_semantics_fn"()
RETURNS trigger
LANGUAGE plpgsql
AS $trigger_function$
BEGIN
  IF NOT coalesce((NEW."ledger_version" = 2 AND NOT (
    (NEW."type" = 'reserved'
        AND NEW."pool" IN ('regular', 'backorder')
        AND NEW."quantity" > 0
        AND NEW."stock_delta" = 0
        AND NEW."reserved_stock_delta" = NEW."quantity"
        AND NEW."preorder_stock_delta" = 0)
    OR (NEW."type" = 'preorder_reserved'
        AND NEW."pool" = 'preorder'
        AND NEW."quantity" > 0
        AND NEW."stock_delta" = 0
        AND NEW."reserved_stock_delta" = NEW."quantity"
        AND NEW."preorder_stock_delta" = -NEW."quantity")
    OR (NEW."type" = 'released'
        AND NEW."quantity" < 0
        AND NEW."stock_delta" = 0
        AND NEW."reserved_stock_delta" = NEW."quantity"
        AND (
            (NEW."pool" = 'preorder' AND NEW."preorder_stock_delta" = -NEW."quantity")
            OR (NEW."pool" IN ('regular', 'backorder') AND NEW."preorder_stock_delta" = 0)
        ))
    OR (NEW."type" = 'deducted'
        AND NEW."pool" IN ('regular', 'backorder')
        AND NEW."quantity" > 0
        AND NEW."stock_delta" = (CASE WHEN NEW."pool" = 'regular' THEN -NEW."quantity" ELSE 0 END)
        AND NEW."reserved_stock_delta" = -NEW."quantity"
        AND NEW."preorder_stock_delta" = 0)
    OR (NEW."type" = 'preorder_deducted'
        AND NEW."pool" = 'preorder'
        AND NEW."quantity" > 0
        AND NEW."stock_delta" = 0
        AND NEW."reserved_stock_delta" = -NEW."quantity"
        AND NEW."preorder_stock_delta" = 0)
    OR (NEW."type" = 'restored'
        AND NEW."quantity" > 0
        AND NEW."reserved_stock_delta" = 0
        AND NEW."stock_delta" = (CASE WHEN NEW."pool" = 'regular' THEN NEW."quantity" ELSE 0 END)
        AND NEW."preorder_stock_delta" = (CASE WHEN NEW."pool" = 'preorder' THEN NEW."quantity" ELSE 0 END))
    OR (NEW."type" = 'adjusted'
        AND NEW."reserved_stock_delta" = 0
        AND (
            (NEW."pool" = 'regular' AND NEW."stock_delta" = NEW."quantity" AND NEW."preorder_stock_delta" = 0)
            OR (NEW."pool" = 'preorder' AND NEW."stock_delta" = 0 AND NEW."preorder_stock_delta" = NEW."quantity")
        ))
    OR (NEW."type" IN ('received', 'transfer_in')
        AND NEW."pool" = 'regular'
        AND NEW."quantity" > 0
        AND NEW."stock_delta" = NEW."quantity"
        AND NEW."reserved_stock_delta" = 0
        AND NEW."preorder_stock_delta" = 0)
    OR (NEW."type" = 'transfer_out'
        AND NEW."pool" = 'regular'
        AND NEW."quantity" < 0
        AND NEW."stock_delta" = NEW."quantity"
        AND NEW."reserved_stock_delta" = 0
        AND NEW."preorder_stock_delta" = 0)
    OR (NEW."type" = 'transfer_lost'
        AND NEW."pool" = 'regular'
        AND NEW."quantity" < 0
        AND NEW."stock_delta" = 0
        AND NEW."reserved_stock_delta" = 0
        AND NEW."preorder_stock_delta" = 0)
)), false) THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'invalid inventory ledger v2 operation semantics';
  RETURN NEW;
END
$trigger_function$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION scalius_compat."inventory_movements_ledger_v2_update_semantics_fn"()
RETURNS trigger
LANGUAGE plpgsql
AS $trigger_function$
BEGIN
  IF NOT coalesce((NEW."ledger_version" = 2 AND (OLD."ledger_version" IS DISTINCT FROM NEW."ledger_version" OR OLD."type" IS DISTINCT FROM NEW."type" OR OLD."pool" IS DISTINCT FROM NEW."pool" OR OLD."quantity" IS DISTINCT FROM NEW."quantity" OR OLD."stock_delta" IS DISTINCT FROM NEW."stock_delta" OR OLD."reserved_stock_delta" IS DISTINCT FROM NEW."reserved_stock_delta" OR OLD."preorder_stock_delta" IS DISTINCT FROM NEW."preorder_stock_delta") AND NOT (
    (NEW."type" = 'reserved'
        AND NEW."pool" IN ('regular', 'backorder')
        AND NEW."quantity" > 0
        AND NEW."stock_delta" = 0
        AND NEW."reserved_stock_delta" = NEW."quantity"
        AND NEW."preorder_stock_delta" = 0)
    OR (NEW."type" = 'preorder_reserved'
        AND NEW."pool" = 'preorder'
        AND NEW."quantity" > 0
        AND NEW."stock_delta" = 0
        AND NEW."reserved_stock_delta" = NEW."quantity"
        AND NEW."preorder_stock_delta" = -NEW."quantity")
    OR (NEW."type" = 'released'
        AND NEW."quantity" < 0
        AND NEW."stock_delta" = 0
        AND NEW."reserved_stock_delta" = NEW."quantity"
        AND (
            (NEW."pool" = 'preorder' AND NEW."preorder_stock_delta" = -NEW."quantity")
            OR (NEW."pool" IN ('regular', 'backorder') AND NEW."preorder_stock_delta" = 0)
        ))
    OR (NEW."type" = 'deducted'
        AND NEW."pool" IN ('regular', 'backorder')
        AND NEW."quantity" > 0
        AND NEW."stock_delta" = (CASE WHEN NEW."pool" = 'regular' THEN -NEW."quantity" ELSE 0 END)
        AND NEW."reserved_stock_delta" = -NEW."quantity"
        AND NEW."preorder_stock_delta" = 0)
    OR (NEW."type" = 'preorder_deducted'
        AND NEW."pool" = 'preorder'
        AND NEW."quantity" > 0
        AND NEW."stock_delta" = 0
        AND NEW."reserved_stock_delta" = -NEW."quantity"
        AND NEW."preorder_stock_delta" = 0)
    OR (NEW."type" = 'restored'
        AND NEW."quantity" > 0
        AND NEW."reserved_stock_delta" = 0
        AND NEW."stock_delta" = (CASE WHEN NEW."pool" = 'regular' THEN NEW."quantity" ELSE 0 END)
        AND NEW."preorder_stock_delta" = (CASE WHEN NEW."pool" = 'preorder' THEN NEW."quantity" ELSE 0 END))
    OR (NEW."type" = 'adjusted'
        AND NEW."reserved_stock_delta" = 0
        AND (
            (NEW."pool" = 'regular' AND NEW."stock_delta" = NEW."quantity" AND NEW."preorder_stock_delta" = 0)
            OR (NEW."pool" = 'preorder' AND NEW."stock_delta" = 0 AND NEW."preorder_stock_delta" = NEW."quantity")
        ))
    OR (NEW."type" IN ('received', 'transfer_in')
        AND NEW."pool" = 'regular'
        AND NEW."quantity" > 0
        AND NEW."stock_delta" = NEW."quantity"
        AND NEW."reserved_stock_delta" = 0
        AND NEW."preorder_stock_delta" = 0)
    OR (NEW."type" = 'transfer_out'
        AND NEW."pool" = 'regular'
        AND NEW."quantity" < 0
        AND NEW."stock_delta" = NEW."quantity"
        AND NEW."reserved_stock_delta" = 0
        AND NEW."preorder_stock_delta" = 0)
    OR (NEW."type" = 'transfer_lost'
        AND NEW."pool" = 'regular'
        AND NEW."quantity" < 0
        AND NEW."stock_delta" = 0
        AND NEW."reserved_stock_delta" = 0
        AND NEW."preorder_stock_delta" = 0)
)), false) THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'invalid inventory ledger v2 operation semantics';
  RETURN NEW;
END
$trigger_function$;
--> statement-breakpoint
INSERT INTO scalius_schema_migrations (version, name, source_sha256) VALUES (286, '0286_transfer_losses', '7dc353e4739bb3b6b0f0eb46d420be1ead078d85746a793dc52198a5738a03b0');
