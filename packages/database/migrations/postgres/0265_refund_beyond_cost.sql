-- See ../0265_refund_beyond_cost.sql.
UPDATE "order_payments" SET "not_forgiven_minor" = "part"."minor"
FROM (
	SELECT "id", CASE WHEN "offered" < "over" - "before" THEN "offered" ELSE "over" - "before" END AS "minor"
	FROM (
		SELECT "id", "offered", "over", "offered_so_far" - "offered" AS "before" FROM (
			SELECT "id", "offered", "over", sum("offered") OVER (PARTITION BY "order_id" ORDER BY "created_at", "id") AS "offered_so_far" FROM (
				SELECT "id", "order_id", "created_at", "over",
					CASE WHEN "given_so_far" <= "named" OR "by_then" <= 0 THEN 0 WHEN "given_so_far" - "named" < "amount" AND "given_so_far" - "named" < "by_then" THEN "given_so_far" - "named"
						WHEN "amount" < "by_then" THEN "amount" ELSE "by_then" END AS "offered"
				FROM (
					SELECT "back"."id" AS "id", "back"."order_id" AS "order_id", "back"."created_at" AS "created_at", "back"."amount_minor" AS "amount", "paid"."over" AS "over",
						CASE WHEN "gift"."goodwill" = 1 OR EXISTS (SELECT 1 FROM "order_refund_lines" AS "any_line" WHERE "any_line"."refund_id" = "gift"."id") THEN "paid"."over" - coalesce((
							SELECT sum("since"."amount_minor") FROM "order_payments" AS "since" WHERE "since"."order_id" = "back"."order_id" AND "since"."payment_type" <> 'refund'
								AND "since"."status" IN ('succeeded', 'refunded') AND "since"."created_at" > "back"."created_at" AND coalesce("since"."metadata"::jsonb #>> '{latePayment,counts}', '') <> 'no'
						), 0) ELSE "paid"."over" END AS "by_then",
						sum("back"."amount_minor") OVER (PARTITION BY "try"."refund_group_id" ORDER BY "back"."created_at", "back"."id") AS "given_so_far",
						coalesce((
							SELECT sum(("item"."line_subtotal_minor" - "item"."discount_amount_minor" + CASE WHEN "paid"."incl" = 1 THEN 0 ELSE "item"."tax_amount_minor" END) * ("line"."before" + "line"."quantity") / "item"."quantity"
								- ("item"."line_subtotal_minor" - "item"."discount_amount_minor" + CASE WHEN "paid"."incl" = 1 THEN 0 ELSE "item"."tax_amount_minor" END) * "line"."before" / "item"."quantity")
							FROM (
								SELECT "named"."order_item_id" AS "order_item_id", "named"."quantity" AS "quantity", coalesce((
									SELECT CAST(sum("earlier_line"."quantity") AS bigint) FROM "order_refund_lines" AS "earlier_line"
									INNER JOIN "order_refunds" AS "earlier" ON "earlier"."id" = "earlier_line"."refund_id"
									WHERE "earlier_line"."order_item_id" = "named"."order_item_id" AND "earlier"."status" <> 'failed'
										AND ("earlier"."created_at" < "why"."created_at" OR ("earlier"."created_at" = "why"."created_at" AND "earlier"."id" < "why"."id"))
								), 0) AS "before"
								FROM "order_refund_lines" AS "named" INNER JOIN "order_refunds" AS "why" ON "why"."id" = "named"."refund_id"
								WHERE "named"."refund_id" = "try"."refund_group_id"
							) AS "line" INNER JOIN "order_items" AS "item" ON "item"."id" = "line"."order_item_id" WHERE "item"."quantity" > 0
						), 0) AS "named"
					FROM (
						SELECT "o"."id" AS "order_id", "o"."prices_include_tax" AS "incl", (
							SELECT coalesce(sum("in"."amount_minor"), 0) FROM "order_payments" AS "in"
							WHERE "in"."order_id" = "o"."id" AND "in"."payment_type" <> 'refund' AND "in"."status" IN ('succeeded', 'refunded')
								AND coalesce("in"."metadata"::jsonb #>> '{latePayment,counts}', '') <> 'no'
						) - "o"."total_amount_minor" - "o"."disputed_minor" AS "over"
						FROM "orders" AS "o" WHERE "o"."balance_due_minor" = 0 AND "o"."status" <> 'cancelled'
							AND "o"."id" IN (SELECT "order_id" FROM "refund_attempts")
					) AS "paid"
					INNER JOIN "order_payments" AS "back" ON "back"."order_id" = "paid"."order_id" AND "back"."payment_type" = 'refund' AND "back"."status" IN ('pending', 'refunded')
						AND "back"."created_at" < (SELECT "applied_at" FROM "scalius_schema_migrations" WHERE "version" = 261)
					INNER JOIN "refund_attempts" AS "try" ON "try"."refund_payment_id" = "back"."id"
					LEFT JOIN "order_refunds" AS "gift" ON "gift"."id" = "try"."refund_group_id"
					LEFT JOIN "order_payments" AS "source" ON "source"."id" = "try"."source_payment_id"
					WHERE "paid"."over" > 0 AND coalesce("source"."metadata"::jsonb #>> '{latePayment,counts}', '') <> 'no'
				) AS "refund"
			) AS "gave"
		) AS "running"
	) AS "share" WHERE "offered" > 0 AND "before" < "over"
) AS "part"
WHERE "part"."id" = "order_payments"."id";
--> statement-breakpoint
UPDATE "order_returns" SET "owes_refund" = 1
WHERE "owes_refund" = 0 AND "status" IN ('receiving', 'completed') AND "order_id" IN (
	SELECT "o"."id" FROM "orders" AS "o" WHERE "o"."paid_amount_minor" > "o"."disputed_minor"
	AND "o"."id" IN (SELECT "order_id" FROM "order_payments" WHERE "not_forgiven_minor" > 0)
);
--> statement-breakpoint
INSERT INTO scalius_schema_migrations (version, name, source_sha256) VALUES (265, '0265_refund_beyond_cost', 'd6866554ef94b1a82b991a36d00a30b33e728ac6f2e28422b60b5b1a958780d8');
