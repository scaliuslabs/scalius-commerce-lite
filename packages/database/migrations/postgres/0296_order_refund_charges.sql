-- See ../0296_order_refund_charges.sql.
CREATE TABLE "order_refund_charges" (
	"refund_id" text COLLATE "C" NOT NULL,
	"order_id" text COLLATE "C" NOT NULL,
	"position" bigint NOT NULL,
	"amount_minor" bigint NOT NULL,
	PRIMARY KEY("refund_id", "position"),
	FOREIGN KEY ("refund_id") REFERENCES "order_refunds"("id") ON UPDATE no action ON DELETE cascade DEFERRABLE INITIALLY DEFERRED,
	FOREIGN KEY ("order_id") REFERENCES "orders"("id") ON UPDATE no action ON DELETE cascade DEFERRABLE INITIALLY DEFERRED,
	CONSTRAINT "order_refund_charges_amount_positive" CHECK("order_refund_charges"."amount_minor" > 0)
);
--> statement-breakpoint
CREATE INDEX "order_refund_charges_order_idx" ON "order_refund_charges" ("order_id","position");
--> statement-breakpoint
INSERT INTO order_refund_charges (refund_id, order_id, position, amount_minor)
SELECT c.refund_id, c.order_id, c.position, c.amount_minor + CASE WHEN o.prices_include_tax = 1 THEN 0 ELSE c.tax_minor END
FROM order_charges c INNER JOIN order_refunds r ON r.id = c.refund_id INNER JOIN orders o ON o.id = c.order_id;
--> statement-breakpoint
ALTER TABLE "order_charges" DROP COLUMN "refund_id";
--> statement-breakpoint
INSERT INTO scalius_schema_migrations (version, name, source_sha256) VALUES (296, '0296_order_refund_charges', 'da444988213c207c796031f9901f3bee972baefa812daddf32dfbd70fee5044b');
