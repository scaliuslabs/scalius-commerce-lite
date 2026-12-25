-- See ../0261_refund_not_forgiven.sql.
ALTER TABLE "order_payments" ADD COLUMN "not_forgiven_minor" bigint DEFAULT 0 NOT NULL;
--> statement-breakpoint
UPDATE "order_payments" SET "not_forgiven_minor" = "amount_minor"
WHERE "payment_type" = 'refund' AND "status" IN ('pending', 'refunded')
	AND EXISTS (SELECT 1 FROM "orders" WHERE "orders"."id" = "order_payments"."order_id" AND "orders"."balance_due_minor" > 0)
	AND NOT EXISTS (
		SELECT 1 FROM "order_refunds" AS "why" WHERE "why"."id" = ("order_payments"."metadata"::jsonb ->> 'refundGroupId')
		AND ("why"."goodwill" = 1 OR EXISTS (SELECT 1 FROM "order_refund_lines" AS "line" WHERE "line"."refund_id" = "why"."id"))
	);
--> statement-breakpoint
UPDATE "orders" SET "balance_due_minor" = "orders"."balance_due_minor" - "let_off"."minor"
FROM (
	SELECT "back"."order_id" AS "order_id", sum("back"."amount_minor")::bigint AS "minor" FROM "order_payments" AS "back"
	LEFT JOIN "order_payments" AS "source" ON "source"."id" = ("back"."metadata"::jsonb ->> 'sourcePaymentId')
	WHERE "back"."payment_type" = 'refund' AND "back"."status" = 'refunded' AND "back"."not_forgiven_minor" = 0
		AND coalesce(("source"."metadata"::jsonb #>> '{latePayment,counts}'), '') <> 'no'
	GROUP BY "back"."order_id"
) AS "let_off"
WHERE "let_off"."order_id" = "orders"."id" AND "orders"."balance_due_minor" > 0;
--> statement-breakpoint
INSERT INTO scalius_schema_migrations (version, name, source_sha256) VALUES (261, '0261_refund_not_forgiven', '6926d12c805a6275e8d2c8a1eb6c99fc96cd53d3c9178c8ab5ba01f3205ffb04');
