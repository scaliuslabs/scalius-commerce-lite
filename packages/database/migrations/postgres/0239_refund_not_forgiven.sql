-- See ../0239_refund_not_forgiven.sql.
ALTER TABLE "order_payments" ADD COLUMN "not_forgiven_minor" bigint DEFAULT 0 NOT NULL;
--> statement-breakpoint
UPDATE "order_payments" SET "not_forgiven_minor" = "amount_minor"
WHERE "payment_type" = 'refund' AND "status" IN ('pending', 'refunded') AND EXISTS (
	SELECT 1 FROM "orders" WHERE "orders"."id" = "order_payments"."order_id" AND "orders"."balance_due_minor" > 0
	AND ("order_payments"."status" = 'refunded' OR "orders"."payment_terms_days" IS NOT NULL OR "orders"."paid_amount_minor" > (
		SELECT sum("claimed"."amount_minor") FROM "order_payments" AS "claimed"
		WHERE "claimed"."order_id" = "orders"."id" AND "claimed"."payment_type" = 'refund' AND "claimed"."status" = 'pending'))
);
--> statement-breakpoint
INSERT INTO scalius_schema_migrations (version, name, source_sha256) VALUES (239, '0239_refund_not_forgiven', '6926d12c805a6275e8d2c8a1eb6c99fc96cd53d3c9178c8ab5ba01f3205ffb04');
