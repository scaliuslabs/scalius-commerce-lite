-- See ../0278_all_money_back_all_units_off.sql.
-- rewrites order_refunds: only price reductions, bounded by the refunds that name items
-- rewrites order_refund_lines: only lines of gift cards and of price reductions, bounded by the refunds that name items
-- rewrites orders: only orders with refunded items whose fulfilment status is wrong, bounded by the refunds that name items
-- rewrites order_returns: only returns of orders with refunded items, bounded by the refunds that name items
ALTER TABLE "order_refund_lines" DISABLE TRIGGER "order_refund_lines_update_blocked";
--> statement-breakpoint
UPDATE "order_refund_lines" SET "back_quantity" = "quantity"
WHERE "back_quantity" <> "quantity" AND "order_item_id" IN (SELECT "id" FROM "order_items" WHERE "fulfillment_type" = 'gift_card');
--> statement-breakpoint
UPDATE "order_refunds" SET "price_reduction" = 0
WHERE "price_reduction" = 1 AND (
  NOT EXISTS (SELECT 1 FROM "order_refund_lines" AS line WHERE line."refund_id" = "order_refunds"."id" AND line."quantity" > line."back_quantity")
  OR "amount_minor" > (
    SELECT sum((item."line_subtotal_minor" - item."discount_amount_minor" + CASE WHEN sold."prices_include_tax" = 1 THEN 0 ELSE item."tax_amount_minor" END) * line."quantity" / item."quantity") - min(CASE WHEN sold."currency_code" IN ('CHF', 'CAD') THEN 5 WHEN sold."currency_code" IN ('DKK') THEN 50 WHEN sold."currency_code" IN ('SEK', 'NOK', 'BDT', 'PKR', 'AFN', 'IDR', 'MMK', 'LAK', 'TWD', 'MNT', 'KPW', 'IRR', 'YER', 'LBP', 'SYP', 'UZS', 'AMD', 'CZK', 'HUF', 'RSD', 'ALL', 'COP', 'GYD', 'CRC', 'SLL', 'TZS', 'SOS', 'MGA', 'MUR') THEN 100 WHEN sold."currency_code" IN ('IQD') THEN 1000 ELSE 1 END) FROM "order_refund_lines" AS line
    INNER JOIN "order_items" AS item ON item."id" = line."order_item_id"
    INNER JOIN "orders" AS sold ON sold."id" = line."order_id"
    WHERE line."refund_id" = "order_refunds"."id"
  )
);
--> statement-breakpoint
UPDATE "order_refund_lines" SET "lowered_minor" = 0
WHERE "lowered_minor" <> 0 AND "refund_id" IN (SELECT "id" FROM "order_refunds" WHERE "price_reduction" = 0);
--> statement-breakpoint
UPDATE "order_refund_lines" SET "lowered_minor" = share."amount"
FROM (
  SELECT cheaper."id" AS "id", greatest(cheaper."given" - CAST(sum(cheaper."back") OVER (PARTITION BY cheaper."refund_id") AS bigint), 0) * cheaper."cost"
    / greatest(CAST(sum(cheaper."cost") OVER (PARTITION BY cheaper."refund_id") AS bigint), 1) AS "amount"
  FROM (
    SELECT line."id", line."refund_id", refund."amount_minor" AS "given", (item."line_subtotal_minor" - item."discount_amount_minor" + CASE WHEN sold."prices_include_tax" = 1 THEN 0 ELSE item."tax_amount_minor" END) * line."back_quantity" / item."quantity" AS "back",
      (item."line_subtotal_minor" - item."discount_amount_minor" + CASE WHEN sold."prices_include_tax" = 1 THEN 0 ELSE item."tax_amount_minor" END) * line."quantity" / item."quantity" - (item."line_subtotal_minor" - item."discount_amount_minor" + CASE WHEN sold."prices_include_tax" = 1 THEN 0 ELSE item."tax_amount_minor" END) * line."back_quantity" / item."quantity" AS "cost"
    FROM "order_refund_lines" AS line
    INNER JOIN "order_refunds" AS refund ON refund."id" = line."refund_id"
    INNER JOIN "order_items" AS item ON item."id" = line."order_item_id"
    INNER JOIN "orders" AS sold ON sold."id" = line."order_id"
    WHERE refund."price_reduction" = 1
  ) AS cheaper
) AS share
WHERE share."id" = "order_refund_lines"."id";
--> statement-breakpoint
ALTER TABLE "order_refund_lines" ENABLE TRIGGER "order_refund_lines_update_blocked";
--> statement-breakpoint
CREATE OR REPLACE FUNCTION scalius_compat."order_fulfillment_lines_bounds_insert_fn"()
RETURNS trigger
LANGUAGE plpgsql
AS $trigger_function$
BEGIN
  IF NOT coalesce((NOT EXISTS (
  SELECT 1 FROM "order_items" AS oi
  WHERE oi."id" = NEW."order_item_id"
    AND oi."fulfilled_quantity" + NEW."quantity" + (
      SELECT coalesce(sum(w."quantity"), 0) FROM "order_withheld_units" AS w WHERE w."order_item_id" = NEW."order_item_id"
    ) + (
      SELECT coalesce(sum(CASE WHEN r."price_reduction" = 1 AND (SELECT sold."payment_status" FROM "orders" AS sold WHERE sold."id" = oi."order_id") <> 'refunded' THEN l."back_quantity" ELSE l."quantity" END), 0) FROM "order_refund_lines" AS l INNER JOIN "order_refunds" AS r ON r."id" = l."refund_id"
      WHERE l."order_item_id" = NEW."order_item_id" AND r."status" <> 'failed'
    ) - least((
      SELECT coalesce(sum(l."back_quantity"), 0) FROM "order_refund_lines" AS l INNER JOIN "order_refunds" AS r ON r."id" = l."refund_id"
      WHERE l."order_item_id" = NEW."order_item_id" AND r."status" <> 'failed'
    ), (
      SELECT coalesce(sum(b."received_quantity"), 0) FROM "order_return_lines" AS b INNER JOIN "order_returns" AS ret ON ret."id" = b."return_id"
      WHERE b."order_item_id" = NEW."order_item_id" AND ret."status" NOT IN ('cancelled', 'rejected')
    )) <= oi."quantity"
)), false) THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION USING ERRCODE = '23514', MESSAGE = 'fulfilment exceeds the unfulfilled line quantity';
  RETURN NEW;
END
$trigger_function$;
--> statement-breakpoint
UPDATE "orders" SET "fulfillment_status" = now."badge"
FROM (
  SELECT line."order_id" AS "order_id", CASE
    WHEN sum(CASE WHEN line."units" > 0 THEN line."units" ELSE 0 END) = 0 THEN CASE WHEN sum(line."sent") > 0 THEN 'complete' ELSE 'refunded' END
    WHEN sum(line."sent") = 0 THEN 'pending' ELSE 'partial' END AS "badge"
  FROM (
    SELECT oi."order_id" AS "order_id", oi."fulfilled_quantity" AS "sent", oi."quantity" - oi."fulfilled_quantity" - ((
      SELECT coalesce(sum(w."quantity"), 0) FROM "order_withheld_units" AS w WHERE w."order_item_id" = oi."id"
    ) + (
      SELECT coalesce(sum(CASE WHEN r."price_reduction" = 1 AND sold."payment_status" <> 'refunded' THEN l."back_quantity" ELSE l."quantity" END), 0) FROM "order_refund_lines" AS l INNER JOIN "order_refunds" AS r ON r."id" = l."refund_id"
      WHERE l."order_item_id" = oi."id" AND r."status" <> 'failed'
    ) - least((
      SELECT coalesce(sum(l."back_quantity"), 0) FROM "order_refund_lines" AS l INNER JOIN "order_refunds" AS r ON r."id" = l."refund_id"
      WHERE l."order_item_id" = oi."id" AND r."status" <> 'failed'
    ), (
      SELECT coalesce(sum(b."received_quantity"), 0) FROM "order_return_lines" AS b INNER JOIN "order_returns" AS ret ON ret."id" = b."return_id"
      WHERE b."order_item_id" = oi."id" AND ret."status" NOT IN ('cancelled', 'rejected')
    ))) AS "units"
    FROM "order_items" AS oi INNER JOIN "orders" AS sold ON sold."id" = oi."order_id"
    WHERE oi."order_id" IN (SELECT "order_id" FROM "order_refund_lines")
  ) AS line GROUP BY line."order_id"
) AS now
WHERE now."order_id" = "orders"."id" AND "orders"."fulfillment_status" <> now."badge"
  AND (now."badge" = 'complete' OR "orders"."status" IN ('pending', 'processing', 'confirmed'));
--> statement-breakpoint
UPDATE "order_returns" SET "owes_refund" = 1
WHERE "owes_refund" = 0 AND "order_id" IN (
  SELECT owed."order_id" FROM (
    SELECT named."order_id" AS "order_id", sum((item."line_subtotal_minor" - item."discount_amount_minor" + CASE WHEN sold."prices_include_tax" = 1 THEN 0 ELSE item."tax_amount_minor" END) * (least(named."back" - least(named."back", named."for_back"), greatest(item."quantity" - named."off" - item."fulfilled_quantity" + named."back", 0))) / item."quantity") AS "worth"
    FROM (
      SELECT b."order_id" AS "order_id", b."order_item_id" AS "item", sum(b."received_quantity") AS "back", (
        SELECT coalesce(sum(l."back_quantity"), 0) FROM "order_refund_lines" AS l INNER JOIN "order_refunds" AS r ON r."id" = l."refund_id"
        WHERE l."order_item_id" = b."order_item_id" AND r."status" <> 'failed'
      ) AS "for_back", (
        SELECT coalesce(sum(CASE WHEN r."price_reduction" = 1 THEN l."back_quantity" ELSE l."quantity" END), 0) FROM "order_refund_lines" AS l INNER JOIN "order_refunds" AS r ON r."id" = l."refund_id"
        WHERE l."order_item_id" = b."order_item_id" AND r."status" <> 'failed'
      ) AS "off"
      FROM "order_return_lines" AS b INNER JOIN "order_returns" AS ret ON ret."id" = b."return_id"
      WHERE ret."status" NOT IN ('cancelled', 'rejected') AND b."order_id" IN (SELECT "order_id" FROM "order_refund_lines")
      GROUP BY b."order_id", b."order_item_id"
    ) AS named
    INNER JOIN "order_items" AS item ON item."id" = named."item"
    INNER JOIN "orders" AS sold ON sold."id" = named."order_id"
    WHERE sold."paid_amount_minor" > 0
    GROUP BY named."order_id"
  ) AS owed WHERE owed."worth" > (
    SELECT coalesce(sum(plain."amount_minor"), 0) FROM "order_refunds" AS plain
    WHERE plain."order_id" = owed."order_id" AND plain."goodwill" = 0 AND plain."status" <> 'failed'
      AND NOT EXISTS (SELECT 1 FROM "order_refund_lines" AS l WHERE l."refund_id" = plain."id")
  )
);
--> statement-breakpoint
INSERT INTO scalius_schema_migrations (version, name, source_sha256) VALUES (278, '0278_all_money_back_all_units_off', '46ffa896a35114929032e4be5cbfda164ea9bc334f808ffa6482a54ddcfd4b44');
