-- What the buyer's link said (a campaign's tags): a small JSON object the checkout writes once with the order. No row
-- for an order when nothing is known or the buyer did not allow it, so a shop without any pays nothing for it, and the
-- orders table (near D1's 100 columns) keeps its width. It goes with its order, and with an erasure.
CREATE TABLE `order_visits` (
	`order_id` text PRIMARY KEY NOT NULL,
	`visit` text NOT NULL,
	FOREIGN KEY (`order_id`) REFERENCES `orders`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
INSERT INTO scalius_schema_migrations (version, name, source_sha256) VALUES (301, '0301_order_visits', 'ab1d95c4fb2be516afd2f885e219c49c08ef4633f2297571e454c77460da6653');
