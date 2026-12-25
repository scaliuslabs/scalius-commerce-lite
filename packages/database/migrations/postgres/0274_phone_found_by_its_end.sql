-- A caller reads out the last digits of a phone: the order and customer searches
-- seek its last four through these indexes and compare the rest on those few rows.
-- rewrites customers: one entry of the new index per customer; no customer row changes
CREATE INDEX "customers_phone_end_idx" ON "customers" (substr("phone", length("phone") - 3));
--> statement-breakpoint
-- rewrites orders: one entry of the new index per order; no order row changes
CREATE INDEX "orders_phone_end_idx" ON "orders" (substr("customer_phone", length("customer_phone") - 3));
--> statement-breakpoint
INSERT INTO scalius_schema_migrations (version, name, source_sha256) VALUES (274, '0274_phone_found_by_its_end', '8e5d14e515c9099647d915663281c6174c9829664517b5342e1264c5204978fc');
