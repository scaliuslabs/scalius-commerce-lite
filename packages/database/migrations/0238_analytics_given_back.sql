-- Sales figures follow the money given back (`orderGivenBackText`): an order
-- with both a return and a goodwill refund counts all of it, delivery given
-- back lowers shipping, and Refunded counts cancelled orders too. Measures
-- derive on read from the facts, but a sealed day's bucket rows were summed
-- under the old rule: unseal every day holding such an order, so readers take
-- it from its facts and the sweep reseals it.
-- rewrites analytics_sealed_days: at most one row per sealed day that holds an order with money given back
DELETE FROM `analytics_sealed_days`
WHERE `day` IN (
  SELECT (CAST(`created_at` / 86400 AS INTEGER) - CASE WHEN `created_at` < 0 AND `created_at` <> CAST(`created_at` / 86400 AS INTEGER) * 86400 THEN 1 ELSE 0 END) * 86400
  FROM `analytics_order_facts`
  WHERE (`refund_sum` > 0 OR `dispute_sum` > 0) AND `reversed` = 0
);
--> statement-breakpoint
INSERT INTO scalius_schema_migrations (version, name, source_sha256) VALUES (238, '0238_analytics_given_back', '169f3ef14702ca210289cd035fa074e74d3748840f37d7c4a0e500a59b5aa784');
