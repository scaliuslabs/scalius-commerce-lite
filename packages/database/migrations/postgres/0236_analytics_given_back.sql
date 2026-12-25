DELETE FROM "analytics_sealed_days"
WHERE "day" IN (
  SELECT (CAST("created_at" / 86400 AS bigint) - CASE WHEN "created_at" < 0 AND "created_at" <> CAST("created_at" / 86400 AS bigint) * 86400 THEN 1 ELSE 0 END) * 86400
  FROM "analytics_order_facts"
  WHERE ("refund_sum" > 0 OR "dispute_sum" > 0) AND "reversed" = 0
);
--> statement-breakpoint
INSERT INTO scalius_schema_migrations (version, name, source_sha256) VALUES (236, '0236_analytics_given_back', '169f3ef14702ca210289cd035fa074e74d3748840f37d7c4a0e500a59b5aa784');
