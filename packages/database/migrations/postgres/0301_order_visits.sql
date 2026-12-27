-- See ../0301_order_visits.sql.
CREATE TABLE "order_visits" (
	"order_id" text COLLATE "C" PRIMARY KEY NOT NULL,
	"visit" text COLLATE "C" NOT NULL,
	FOREIGN KEY ("order_id") REFERENCES "orders"("id") ON UPDATE no action ON DELETE cascade DEFERRABLE INITIALLY DEFERRED
);
--> statement-breakpoint
INSERT INTO scalius_schema_migrations (version, name, source_sha256) VALUES (301, '0301_order_visits', 'ab1d95c4fb2be516afd2f885e219c49c08ef4633f2297571e454c77460da6653');
